/**
 * Pure, browser-safe Obsidian projection for Sectioned Paper Deep-Reading (Ticket 05):
 * - Deterministic reading-order planning for non-empty 精读分节 (including appendix & archived)
 * - `00-论文总览.md` (metadata, 带读路线 wikilinks, 全篇鸟瞰, 收尾复盘, 全篇薄弱点, optional PDF)
 * - Numbered non-empty `精读分节` independent notes with 定位锚点 conversion
 * - Re-exports `convertPaperInlineAnchors` and `renderPaperBilingualMarkdown`
 */

import {
	PAPER_OVERVIEW_SECTION_ID,
	PAPER_SYNTHESIS_SECTION_ID,
	type ChatRecord,
	type PaperSectionThread,
	type PaperSessionState,
	type PaperSourceKind,
	type SideChatThread,
} from "./contracts/chat.ts";
import type { DemoKitId } from "./contracts/jobs.ts";
import {
	renderAssociatedAtomicNotesSection,
	type ObsidianAssociatedAtomicNote,
} from "./obsidian-atomic.ts";
import {
	convertPaperInlineAnchors,
	renderPaperBilingualMarkdown,
	type ConvertPaperInlineAnchorsOptions,
	type PaperFigureAssetTarget,
	type PaperParagraphInput,
	type RenderPaperBilingualInput,
	type RenderPaperBilingualResult,
} from "./obsidian-format.ts";
import {
	extractShownFigureKeysFromMessages,
	renderObsidianLearningRecord,
	type ObsidianAssetFile,
	type ObsidianWeakPoint,
} from "./obsidian-record.ts";
import { sanitizeObsidianSegment } from "./obsidian-sync.ts";
import {
	derivePaperDirectoryEntries,
	type PaperDirectoryEntry,
	type PaperSectionStatus,
} from "./paper-outline.ts";
import type { DemoKitPayload } from "./visual-demo-assembler.ts";

export {
	convertPaperInlineAnchors,
	renderPaperBilingualMarkdown,
	type ConvertPaperInlineAnchorsOptions,
	type PaperFigureAssetTarget,
	type PaperParagraphInput,
	type RenderPaperBilingualInput,
	type RenderPaperBilingualResult,
};

export interface PlannedPaperSection {
	id: string;
	title: string;
	depth: number;
	kind: "section" | "archived";
	archived: boolean;
	status: PaperSectionStatus;
	orderIndex: number;
	fileBaseName: string;
	pageStart?: number;
	pageEnd?: number;
	source?: "body" | "appendix";
	parentTitle?: string;
	thread: PaperSectionThread;
}

export interface SectionedPaperPlan {
	paperTitle: string;
	directoryEntries: PaperDirectoryEntry[];
	exportableSections: PlannedPaperSection[];
	overviewThread?: PaperSectionThread;
	synthesisThread?: PaperSectionThread;
}

function stripMdExt(relPath: string): string {
	return relPath.replace(/\.md$/i, "");
}

function sectionStatusLabel(status: PaperSectionStatus, archived: boolean): string {
	if (archived) return "已归档";
	switch (status) {
		case "visited":
			return "已读";
		case "current":
			return "进行中";
		case "upcoming":
			return "未读";
	}
}

function paperSourceKindLabel(kind: PaperSourceKind): string {
	switch (kind) {
		case "mineru-cache":
			return "MinerU 预解析档案";
		case "pdf":
			return "本地 PDF（MinerU 解析）";
		case "mineru-md":
			return "外部 MinerU Markdown";
		case "mineru-dir":
			return "外部 MinerU 解析目录";
	}
}

function formatPageRange(pageStart?: number, pageEnd?: number): string | null {
	if (pageStart === undefined && pageEnd === undefined) return null;
	if (pageStart !== undefined && pageEnd !== undefined && pageStart !== pageEnd) {
		return `pp. ${pageStart}–${pageEnd}`;
	}
	const p = pageStart ?? pageEnd;
	return p !== undefined ? `p. ${p}` : null;
}

/**
 * Plan the deterministic reading-order export of a sectioned `paper` session:
 * - Skips empty leaf/archived sections (0 messages)
 * - Includes non-empty body leaves, on-demand appendix leaves, and non-empty archived sections
 * - Keeps `overview` and `synthesis` reserved for `00-论文总览.md`
 */
export function planSectionedPaperExport(
	paper: PaperSessionState,
	fallbackTitle: string,
): SectionedPaperPlan {
	const paperTitle = paper.artifacts?.title?.trim() || fallbackTitle.trim() || "未命名论文";
	const sections = paper.sections ?? {};
	const entries = derivePaperDirectoryEntries(paper.outline, paper);

	// Include any non-archived non-empty orphan sections absent from outline.
	const seenIds = new Set(entries.map((e) => e.id));
	const extraNonEmpty: PaperDirectoryEntry[] = [];
	for (const [id, thread] of Object.entries(sections)) {
		if (id === PAPER_OVERVIEW_SECTION_ID || id === PAPER_SYNTHESIS_SECTION_ID || thread.archived || seenIds.has(id)) {
			continue;
		}
		if (thread.messages.length === 0) continue;
		seenIds.add(id);
		extraNonEmpty.push({
			id,
			title: thread.title ?? id,
			depth: 1,
			kind: "section",
			clickable: true,
			status: "current",
			pageStart: thread.pageStart,
			pageEnd: thread.pageEnd,
			source: thread.source,
		});
	}

	const synthesisIdx = entries.findIndex((e) => e.id === PAPER_SYNTHESIS_SECTION_ID);
	const mergedEntries =
		synthesisIdx >= 0
			? [...entries.slice(0, synthesisIdx), ...extraNonEmpty, ...entries.slice(synthesisIdx)]
			: [...entries, ...extraNonEmpty];

	const exportableSections: PlannedPaperSection[] = [];
	const usedBaseNames = new Set<string>(["00-论文总览", "原文与双语对照"]);

	let seq = 1;
	for (const entry of mergedEntries) {
		if (entry.kind !== "section" && entry.kind !== "archived") continue;
		const thread = sections[entry.id];
		if (!thread || thread.messages.length === 0) continue;

		const prefix = String(seq).padStart(2, "0");
		const archivedPrefix = entry.kind === "archived" ? "已归档-" : "";
		const rawTitle = sanitizeObsidianSegment(entry.title, entry.id);
		const clippedTitle = rawTitle.slice(0, 64).trimEnd() || entry.id;
		let fileBaseName = `${prefix}-${archivedPrefix}${clippedTitle}`;
		if (usedBaseNames.has(fileBaseName)) {
			const idSuffix = sanitizeObsidianSegment(entry.id, String(seq)).slice(0, 16);
			fileBaseName = `${fileBaseName}-${idSuffix}`;
		}
		usedBaseNames.add(fileBaseName);

		exportableSections.push({
			id: entry.id,
			title: entry.title,
			depth: entry.depth,
			kind: entry.kind,
			archived: entry.kind === "archived",
			status: entry.status,
			orderIndex: seq,
			fileBaseName,
			pageStart: entry.pageStart ?? thread.pageStart,
			pageEnd: entry.pageEnd ?? thread.pageEnd,
			source: entry.source ?? thread.source,
			parentTitle: entry.parentTitle,
			thread,
		});
		seq++;
	}

	return {
		paperTitle,
		directoryEntries: mergedEntries,
		exportableSections,
		overviewThread: sections[PAPER_OVERVIEW_SECTION_ID],
		synthesisThread: sections[PAPER_SYNTHESIS_SECTION_ID],
	};
}

export interface RenderSectionedPaperBundleInput {
	chat: ChatRecord;
	title: string;
	folderPath?: string;
	paperDirRel: string;
	overviewRelPath: string;
	bilingualRelPath?: string | null;
	sectionRelPaths: ReadonlyMap<string, string>;
	paragraphs: readonly PaperParagraphInput[];
	translations: Readonly<Record<string, string>>;
	bilingual: boolean;
	pageCount?: number;
	figures?: readonly PaperFigureAssetTarget[];
	figureFilenameByPath?: ReadonlyMap<string, string>;
	decorativePaths?: ReadonlySet<string>;
	pdfAssetFilename?: string | null;
	pdfDisplayName?: string;
	resolveDemoKits?: (kits: readonly DemoKitId[]) => Partial<Record<DemoKitId, DemoKitPayload>>;
	associatedAtomicNotes?: readonly ObsidianAssociatedAtomicNote[];
	associatedAtomicNotesBySection?: ReadonlyMap<string, readonly ObsidianAssociatedAtomicNote[]>;
	/** Paper local `.canvas` board path (relative to sync root). */
	canvasPath?: string | null;
}

export interface RenderedSectionedPaperNote {
	lhId: string;
	sectionId: string;
	title: string;
	relativePath: string;
	updatedAt: string;
	markdown: string;
	tags: string[];
	weakPoints: ObsidianWeakPoint[];
}

export interface RenderedSectionedPaperBundle {
	overview: {
		lhId: string;
		title: string;
		relativePath: string;
		updatedAt: string;
		markdown: string;
		tags: string[];
		weakPoints: ObsidianWeakPoint[];
	};
	sections: RenderedSectionedPaperNote[];
	bilingual: {
		lhId: string;
		title: string;
		relativePath: string;
		updatedAt: string;
		markdown: string;
		tags: string[];
	} | null;
	assets: ObsidianAssetFile[];
}

function sideChatsForSection(
	allSideChats: readonly SideChatThread[],
	sectionId: string,
	messages: ReadonlyArray<{ id: string }>,
): SideChatThread[] {
	const msgIds = new Set(messages.map((m) => m.id));
	return allSideChats.filter((sc) => {
		if (!sc.messages || sc.messages.length === 0) return false;
		if (sc.anchor.sourceType === "paper") return false;
		if (sc.sectionId) return sc.sectionId === sectionId;
		return msgIds.has(sc.anchor.messageId);
	});
}

/**
 * Render the complete sectioned paper note bundle:
 * - Numbered non-empty `精读分节` notes
 * - `原文与双语对照.md` with `^pN` anchors and paper-anchored `sideChats`
 * - `00-论文总览.md` aggregating metadata, 带读路线 links, 全篇鸟瞰, 收尾复盘, 全篇薄弱点, and optional PDF
 */
export function renderSectionedPaperBundle(
	input: RenderSectionedPaperBundleInput,
): RenderedSectionedPaperBundle {
	const paper = input.chat.paper!;
	const plan = planSectionedPaperExport(paper, input.title);
	const allSideChats = input.chat.sideChats ?? [];
	const overviewNotePath = stripMdExt(input.overviewRelPath);
	const hasBilingualDoc =
		Boolean(input.bilingualRelPath) &&
		(input.paragraphs.length > 0 ||
			allSideChats.some((sc) => sc.anchor.sourceType === "paper" && sc.messages.length > 0) ||
			Boolean(paper.artifacts));
	const bilingualNotePath = hasBilingualDoc && input.bilingualRelPath ? stripMdExt(input.bilingualRelPath) : null;
	const anchorBilingualTarget = input.paragraphs.length > 0 ? bilingualNotePath : null;

	const assetMap = new Map<string, ObsidianAssetFile>();
	const collectAssets = (items: readonly ObsidianAssetFile[]) => {
		for (const a of items) {
			if (!assetMap.has(a.filename)) assetMap.set(a.filename, a);
		}
	};

	const sectionNotePathById = new Map<string, string>();
	for (const sec of plan.exportableSections) {
		const rel = input.sectionRelPaths.get(sec.id) ?? `${input.paperDirRel}/${sec.fileBaseName}.md`;
		sectionNotePathById.set(sec.id, stripMdExt(rel));
	}

	// 1. Render each non-empty section note
	const renderedSections: RenderedSectionedPaperNote[] = [];
	for (let i = 0; i < plan.exportableSections.length; i++) {
		const sec = plan.exportableSections[i]!;
		const relPath = input.sectionRelPaths.get(sec.id) ?? `${input.paperDirRel}/${sec.fileBaseName}.md`;
		const secSideChats = sideChatsForSection(allSideChats, sec.id, sec.thread.messages);
		const recordRes = renderObsidianLearningRecord(input.chat, {
			title: sec.title,
			folderPath: input.folderPath,
			messages: sec.thread.messages,
			sideChats: secSideChats,
			resolveDemoKits: input.resolveDemoKits,
			includeHeader: false,
			bodyHeading: "## 精读记录",
			appendUnmatchedSideChats: true,
			figureFilenameByPath: input.figureFilenameByPath,
			decorativePaths: input.decorativePaths,
		});
		collectAssets(recordRes.assets);

		const shownKeys = extractShownFigureKeysFromMessages(sec.thread.messages);
		const convertedBody = convertPaperInlineAnchors(recordRes.markdown, {
			bilingualNotePath: anchorBilingualTarget,
			paragraphCount: input.paragraphs.length,
			figures: input.figures,
			shownFigureKeys: shownKeys,
		});

		const tags = ["lh/论文精读"];
		if (input.folderPath?.trim()) tags.push(`lh/主题/${input.folderPath.trim()}`);
		if (recordRes.weakPoints.length > 0) tags.push("lh/薄弱点");
		if (sec.archived) tags.push("lh/已归档");

		const metaLines: string[] = [`- **所属论文：** [[${overviewNotePath}|${input.title}]]`];
		if (bilingualNotePath) {
			metaLines.push(`- **原文对照：** [[${bilingualNotePath}|原文与双语对照]]`);
		}
		if (input.canvasPath) {
			metaLines.push(`- **论文图谱白板：** [[${input.canvasPath}|本论文知识图谱白板]]`);
		}
		if (sec.parentTitle) {
			metaLines.push(`- **所属章节：** ${sec.parentTitle}`);
		}
		const pageRange = formatPageRange(sec.pageStart, sec.pageEnd);
		if (pageRange) {
			metaLines.push(`- **页码范围：** ${pageRange}`);
		}
		if (sec.source === "appendix") {
			metaLines.push(`- **分节来源：** 附录按需精读`);
		}
		if (sec.archived) {
			metaLines.push(`- **状态：** 已归档分节（大纲调整后保留的历史精读记录）`);
		}

		const navParts: string[] = [];
		const prevSec = i > 0 ? plan.exportableSections[i - 1]! : null;
		const nextSec = i + 1 < plan.exportableSections.length ? plan.exportableSections[i + 1]! : null;
		if (prevSec) navParts.push(`上一节：[[${sectionNotePathById.get(prevSec.id)!}|${prevSec.title}]]`);
		if (nextSec) navParts.push(`下一节：[[${sectionNotePathById.get(nextSec.id)!}|${nextSec.title}]]`);
		if (navParts.length > 0) {
			metaLines.push(`- **阅读导航：** ${navParts.join(" · ")}`);
		}

		const parts: string[] = [
			`# ${sec.title}`,
			tags.map((t) => `#${t}`).join(" "),
			metaLines.join("\n"),
		];
		if (recordRes.weakPoints.length > 0) {
			const weakLines = recordRes.weakPoints.map((w) => `- [[#^${w.anchorId}|${w.reason}：${w.label}]]`);
			parts.push(`## 薄弱点汇总\n\n${weakLines.join("\n")}`);
		}
		const secAtomicSection = renderAssociatedAtomicNotesSection(
			input.associatedAtomicNotesBySection?.get(sec.id),
		);
		if (secAtomicSection) {
			parts.push(secAtomicSection);
		}
		parts.push(convertedBody);

		renderedSections.push({
			lhId: `chat:${input.chat.id}:sec:${sec.id}`,
			sectionId: sec.id,
			title: `${input.title} · ${sec.title}`,
			relativePath: relPath,
			updatedAt: sec.thread.updatedAt || input.chat.updatedAt,
			markdown: parts.join("\n\n"),
			tags,
			weakPoints: recordRes.weakPoints,
		});
	}

	// 2. Render `原文与双语对照.md`
	let bilingualDoc: RenderedSectionedPaperBundle["bilingual"] = null;
	if (hasBilingualDoc && input.bilingualRelPath) {
		const bilingualRes = renderPaperBilingualMarkdown({
			title: input.title,
			paragraphs: input.paragraphs,
			translations: input.translations,
			bilingual: input.bilingual,
			sideChats: allSideChats,
			figureFilenameByPath: input.figureFilenameByPath,
			decorativePaths: input.decorativePaths,
			overviewNotePath,
			folderPath: input.folderPath,
		});
		bilingualDoc = {
			lhId: `chat:${input.chat.id}:bilingual`,
			title: `${input.title} · 原文与双语对照`,
			relativePath: input.bilingualRelPath,
			updatedAt: input.chat.updatedAt,
			markdown: bilingualRes.markdown,
			tags: bilingualRes.tags,
		};
	}

	// 3. Render `overview` and `synthesis` streams inside `00-论文总览.md`
	const overviewMsgs = plan.overviewThread?.messages ?? [];
	const overviewRes =
		overviewMsgs.length > 0
			? renderObsidianLearningRecord(input.chat, {
					title: "全篇鸟瞰",
					folderPath: input.folderPath,
					messages: overviewMsgs,
					sideChats: sideChatsForSection(allSideChats, PAPER_OVERVIEW_SECTION_ID, overviewMsgs),
					resolveDemoKits: input.resolveDemoKits,
					includeHeader: false,
					bodyHeading: null,
					weakPointStartIndex: 1,
					appendUnmatchedSideChats: true,
					figureFilenameByPath: input.figureFilenameByPath,
					decorativePaths: input.decorativePaths,
				})
			: null;
	if (overviewRes) collectAssets(overviewRes.assets);

	const synthesisMsgs = plan.synthesisThread?.messages ?? [];
	const synthesisRes =
		synthesisMsgs.length > 0
			? renderObsidianLearningRecord(input.chat, {
					title: "收尾复盘",
					folderPath: input.folderPath,
					messages: synthesisMsgs,
					sideChats: sideChatsForSection(allSideChats, PAPER_SYNTHESIS_SECTION_ID, synthesisMsgs),
					resolveDemoKits: input.resolveDemoKits,
					includeHeader: false,
					bodyHeading: null,
					weakPointStartIndex: 1 + (overviewRes?.weakPoints.length ?? 0),
					appendUnmatchedSideChats: true,
					figureFilenameByPath: input.figureFilenameByPath,
					decorativePaths: input.decorativePaths,
				})
			: null;
	if (synthesisRes) collectAssets(synthesisRes.assets);

	const overviewBody = overviewRes
		? convertPaperInlineAnchors(overviewRes.markdown, {
				bilingualNotePath: anchorBilingualTarget,
				paragraphCount: input.paragraphs.length,
				figures: input.figures,
				shownFigureKeys: extractShownFigureKeysFromMessages(overviewMsgs),
			})
		: "（暂未展开全篇鸟瞰）";

	const synthesisBody = synthesisRes
		? convertPaperInlineAnchors(synthesisRes.markdown, {
				bilingualNotePath: anchorBilingualTarget,
				paragraphCount: input.paragraphs.length,
				figures: input.figures,
				shownFigureKeys: extractShownFigureKeysFromMessages(synthesisMsgs),
			})
		: "（尚未进行收尾复盘）";

	// Aggregate all weak points across overview, all sections, and synthesis
	const aggregatedWeakLines: string[] = [];
	for (const w of overviewRes?.weakPoints ?? []) {
		aggregatedWeakLines.push(`- [[#^${w.anchorId}|全篇鸟瞰 · ${w.reason}：${w.label}]]`);
	}
	for (const sec of renderedSections) {
		const secNotePath = stripMdExt(sec.relativePath);
		const secLabel = plan.exportableSections.find((p) => p.id === sec.sectionId)?.title ?? sec.title;
		for (const w of sec.weakPoints) {
			aggregatedWeakLines.push(`- [[${secNotePath}#^${w.anchorId}|${secLabel} · ${w.reason}：${w.label}]]`);
		}
	}
	for (const w of synthesisRes?.weakPoints ?? []) {
		aggregatedWeakLines.push(`- [[#^${w.anchorId}|收尾复盘 · ${w.reason}：${w.label}]]`);
	}

	const allWeakPoints: ObsidianWeakPoint[] = [
		...(overviewRes?.weakPoints ?? []),
		...renderedSections.flatMap((s) => s.weakPoints),
		...(synthesisRes?.weakPoints ?? []),
	];

	const overviewTags = ["lh/论文精读"];
	if (input.folderPath?.trim()) overviewTags.push(`lh/主题/${input.folderPath.trim()}`);
	if (allWeakPoints.length > 0) overviewTags.push("lh/薄弱点");

	const metaLines: string[] = [
		`- **论文标题：** ${plan.paperTitle}`,
		`- **来源类型：** ${paperSourceKindLabel(paper.source.kind)}${paper.source.label ? `（${paper.source.label}）` : ""}`,
	];
	const pageCount = input.pageCount ?? paper.artifacts?.pageCount;
	if (pageCount || input.paragraphs.length > 0) {
		const stats: string[] = [];
		if (pageCount) stats.push(`${pageCount} 页`);
		if (input.paragraphs.length > 0) stats.push(`${input.paragraphs.length} 段`);
		metaLines.push(`- **文档规模：** ${stats.join(" · ")}`);
	}
	if (paper.artifacts?.tier) {
		metaLines.push(`- **解析级别：** ${paper.artifacts.tier}`);
	}
	if (bilingualNotePath) {
		metaLines.push(`- **原文对照：** [[${bilingualNotePath}|原文与双语对照]]`);
	}
	if (input.canvasPath) {
		metaLines.push(`- **论文图谱白板：** [[${input.canvasPath}|本论文知识图谱白板]]`);
	}
	if (input.pdfAssetFilename) {
		const displayName = input.pdfDisplayName || paper.source.label || "归档原件.pdf";
		metaLines.push(`- **归档原件 PDF：** [[资源/${input.pdfAssetFilename}|${displayName}]]`);
		metaLines.push("", `> [!note]- 预览归档原件 PDF\n> ![[资源/${input.pdfAssetFilename}]]`);
	}

	// Build 带读路线 outline tree
	const roadmapLines: string[] = [];
	const archivedLines: string[] = [];
	for (const entry of plan.directoryEntries) {
		if (entry.kind === "overview" || entry.kind === "synthesis") continue;
		const indent = "  ".repeat(Math.max(0, entry.depth - 1));
		const pageRange = formatPageRange(entry.pageStart, entry.pageEnd);
		const metaSuffix = [
			pageRange,
			entry.source === "appendix" ? "附录" : null,
		]
			.filter(Boolean)
			.join(" · ");
		const suffixPart = metaSuffix ? ` *(${metaSuffix})*` : "";

		if (entry.kind === "group") {
			roadmapLines.push(`${indent}- **${entry.title}**${suffixPart}`);
			continue;
		}
		if (entry.kind === "archived") {
			const notePath = sectionNotePathById.get(entry.id);
			if (notePath) {
				archivedLines.push(`- [[${notePath}|${entry.title}]]（已归档）${suffixPart}`);
			}
			continue;
		}
		const notePath = sectionNotePathById.get(entry.id);
		if (notePath) {
			const statusZh = sectionStatusLabel(entry.status, false);
			roadmapLines.push(`${indent}- [[${notePath}|${entry.title}]]（${statusZh}）${suffixPart}`);
		} else {
			roadmapLines.push(`${indent}- ${entry.title}（未展开）${suffixPart}`);
		}
	}

	const roadmapSections: string[] = [];
	if (roadmapLines.length > 0) {
		roadmapSections.push(roadmapLines.join("\n"));
	} else {
		roadmapSections.push("（尚未生成带读路线目录）");
	}
	if (archivedLines.length > 0) {
		roadmapSections.push(`### 已归档分节\n\n${archivedLines.join("\n")}`);
	}

	const overviewParts: string[] = [
		`# ${input.title}`,
		overviewTags.map((t) => `#${t}`).join(" "),
		`## 论文元信息\n\n${metaLines.join("\n")}`,
		`## 带读路线\n\n${roadmapSections.join("\n\n")}`,
	];

	if (aggregatedWeakLines.length > 0) {
		overviewParts.push(`## 薄弱点汇总\n\n${aggregatedWeakLines.join("\n")}`);
	}

	const overviewAtomicSection = renderAssociatedAtomicNotesSection(input.associatedAtomicNotes);
	if (overviewAtomicSection) {
		overviewParts.push(overviewAtomicSection);
	}

	overviewParts.push(`## 全篇鸟瞰\n\n${overviewBody}`);
	overviewParts.push(`## 收尾复盘\n\n${synthesisBody}`);

	return {
		overview: {
			lhId: `chat:${input.chat.id}`,
			title: input.title,
			relativePath: input.overviewRelPath,
			updatedAt: input.chat.updatedAt,
			markdown: overviewParts.join("\n\n"),
			tags: overviewTags,
			weakPoints: allWeakPoints,
		},
		sections: renderedSections,
		bilingual: bilingualDoc,
		assets: Array.from(assetMap.values()),
	};
}

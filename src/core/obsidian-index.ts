/**
 * Pure, browser-safe Obsidian hierarchical 主题索引 projection (Ticket 06):
 * - Root `00-总览索引.md`: library overview stats, top-level folder `_索引` entries,
 *   full-library weak-point summary table, core atomic notes, and recent sessions.
 * - Per-non-empty-folder `_索引.md`: parent/root navigation, direct child folders,
 *   direct learning records & external NotesSource entries, subtree atomic notes,
 *   and folder weak-point summary.
 */

import { escapeObsidianLinkDisplay } from "./obsidian-atomic.ts";
import { normalizeObsidianLatex } from "./obsidian-format.ts";

export interface RootIndexStats {
	totalSessions: number;
	teachCount: number;
	practiceCount: number;
	paperCount: number;
	atomicNoteCount: number;
	deepenedAtomicCount: number;
	notesSourceCount: number;
	weakPointCount: number;
}

export interface RootIndexFolderEntry {
	folderPath: string;
	name: string;
	indexPath?: string;
	sessionCount: number;
	atomicCount: number;
	weakCount: number;
}

export interface RootIndexWeakPointEntry {
	folderPath: string;
	folderIndexPath?: string;
	sessionTitle: string;
	sessionNotePath?: string;
	kindLabel: string;
	anchorId: string;
	targetNotePath?: string;
	reason: string;
	label: string;
	atomicLinks: ReadonlyArray<{ name: string; notePath: string }>;
}

export interface RootIndexAtomicEntry {
	nodeId: string;
	name: string;
	notePath: string;
	statement: string;
	folders: readonly string[];
	degree: number;
	hasWeakPoint: boolean;
}

export interface RootIndexSessionEntry {
	title: string;
	notePath: string;
	kindLabel: string;
	folderPath: string;
}

export interface RenderObsidianRootIndexInput {
	stats: RootIndexStats;
	topFolders: readonly RootIndexFolderEntry[];
	weakPoints: readonly RootIndexWeakPointEntry[];
	coreAtomicNotes: readonly RootIndexAtomicEntry[];
	recentSessions: readonly RootIndexSessionEntry[];
	/** Vault-relative path to root canvas (`"00-全库知识图谱.canvas"`). */
	canvasPath?: string | null;
}

export interface RenderedObsidianIndexNote {
	lhId: string;
	title: string;
	managedBody: string;
	tags: string[];
}

function escapeTableCellText(text: string): string {
	return normalizeObsidianLatex(text)
		.replace(/[\r\n]+/g, " ")
		.replace(/\s+/g, " ")
		.replace(/\|/g, "｜")
		.trim();
}

function tableWikilink(targetPath: string, display: string): string {
	return `[[${targetPath}\\|${escapeObsidianLinkDisplay(display)}]]`;
}

function singleLineSummary(text: string, maxLen = 100): string {
	const cleaned = normalizeObsidianLatex(text).replace(/\s+/g, " ").trim();
	if (cleaned.length <= maxLen) return cleaned;
	return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

export function renderObsidianRootIndex(input: RenderObsidianRootIndexInput): RenderedObsidianIndexNote {
	const { stats, topFolders, weakPoints, coreAtomicNotes, recentSessions, canvasPath } = input;
	const tags = ["lh/主题索引"];

	const overviewLines = [
		...(canvasPath ? [`- **全库图谱白板：** [[${canvasPath}|全库知识图谱白板]]`] : []),
		`- **学习会话：** 共 ${stats.totalSessions} 次（教学 ${stats.teachCount} · 练习 ${stats.practiceCount} · 论文精读 ${stats.paperCount}）`,
		`- **原子笔记：** 共 ${stats.atomicNoteCount} 篇（基础版 ${Math.max(0, stats.atomicNoteCount - stats.deepenedAtomicCount)} · 已深化 ${stats.deepenedAtomicCount}${stats.notesSourceCount > 0 ? ` · 含外部导入来源 ${stats.notesSourceCount} 份` : ""}）`,
		`- **薄弱点：** 共 ${stats.weakPointCount} 处`,
	];

	const folderLines =
		topFolders.length > 0
			? topFolders.map((f) => {
					const meta: string[] = [];
					if (f.sessionCount > 0) meta.push(`${f.sessionCount} 个会话`);
					if (f.atomicCount > 0) meta.push(`${f.atomicCount} 篇原子笔记`);
					if (f.weakCount > 0) meta.push(`${f.weakCount} 个薄弱点`);
					const suffix = meta.length > 0 ? `（${meta.join(" · ")}）` : "";
					const label = f.indexPath
						? `[[${f.indexPath}|${escapeObsidianLinkDisplay(f.name)}]]`
						: escapeObsidianLinkDisplay(f.name);
					return `- ${label}${suffix}`;
				})
			: ["（当前暂无已同步的主题文件夹）"];

	let weakSectionBody: string;
	if (weakPoints.length === 0) {
		weakSectionBody = "（当前暂无薄弱点记录）";
	} else {
		const rows: string[] = [
			"| 所属主题 | 学习会话 | 类型 | 薄弱点说明 | 关联原子笔记 | 直跳定位 |",
			"| --- | --- | --- | --- | --- | --- |",
		];
		for (const w of weakPoints) {
			const folderCell = w.folderIndexPath
				? tableWikilink(w.folderIndexPath, w.folderPath)
				: escapeTableCellText(w.folderPath || "未分类");
			const sessionCell = w.sessionNotePath
				? tableWikilink(w.sessionNotePath, w.sessionTitle)
				: escapeTableCellText(w.sessionTitle);
			const descCell = escapeTableCellText(`${w.reason}：${w.label}`);
			const atomicCell =
				w.atomicLinks.length > 0
					? w.atomicLinks.map((a) => tableWikilink(a.notePath, a.name)).join("、")
					: "—";
			const jumpCell = w.targetNotePath
				? tableWikilink(`${w.targetNotePath}#^${w.anchorId}`, "跳转")
				: "—";
			rows.push(`| ${folderCell} | ${sessionCell} | ${escapeTableCellText(w.kindLabel)} | ${descCell} | ${atomicCell} | ${jumpCell} |`);
		}
		weakSectionBody = rows.join("\n");
	}

	const coreAtomicLines =
		coreAtomicNotes.length > 0
			? coreAtomicNotes.map((n) => {
					const folderHint = n.folders.length > 0 ? ` · 主题：${n.folders.join("、")}` : "";
					const weakBadge = n.hasWeakPoint ? " · #lh/薄弱点" : "";
					return `- [[${n.notePath}|${escapeObsidianLinkDisplay(n.name)}]] — ${singleLineSummary(n.statement, 90)}${folderHint}${weakBadge}`;
				})
			: ["（当前知识图谱暂无原子笔记）"];

	const recentLines =
		recentSessions.length > 0
			? recentSessions.map(
					(s) => `- **[${s.kindLabel}]** [[${s.notePath}|${escapeObsidianLinkDisplay(s.title)}]]（${s.folderPath}）`,
				)
			: ["（当前暂无已同步的学习会话）"];

	const bodyParts: string[] = [
		"# LearnHarness 知识库总览索引",
		tags.map((t) => `#${t}`).join(" "),
		`## 库概览\n\n${overviewLines.join("\n")}`,
		`## 顶层文件夹索引\n\n${folderLines.join("\n")}`,
		`## 全库薄弱点汇总\n\n${weakSectionBody}`,
		`## 核心原子笔记\n\n${coreAtomicLines.join("\n")}`,
		`## 近期学习会话\n\n${recentLines.join("\n")}`,
	];

	return {
		lhId: "index:root",
		title: "总览索引",
		managedBody: bodyParts.join("\n\n"),
		tags,
	};
}

export interface FolderIndexSubfolderEntry {
	name: string;
	indexPath?: string;
	sessionCount: number;
	atomicCount: number;
}

export interface FolderIndexSessionEntry {
	title: string;
	notePath: string;
	kindLabel: string;
	sectionCount?: number;
	weakCount: number;
}

export interface FolderIndexAtomicEntry {
	nodeId: string;
	name: string;
	notePath: string;
	statement: string;
	hasWeakPoint: boolean;
}

export interface FolderIndexWeakPointEntry {
	sessionTitle: string;
	targetNotePath: string;
	anchorId: string;
	reason: string;
	label: string;
}

export interface RenderObsidianFolderIndexInput {
	/** LearnHarness folder ID, or `null` for `未分类`. */
	folderId: string | null;
	folderName: string;
	folderPath: string;
	parentFolder?: { name: string; indexPath: string } | null;
	subfolders: readonly FolderIndexSubfolderEntry[];
	sessions: readonly FolderIndexSessionEntry[];
	notesSources?: readonly { fileName: string }[];
	atomicNotes: readonly FolderIndexAtomicEntry[];
	weakPoints: readonly FolderIndexWeakPointEntry[];
	/** Relative path to folder `_知识图谱.canvas` when subtree contains knowledge nodes. */
	canvasPath?: string | null;
}

export function renderObsidianFolderIndex(input: RenderObsidianFolderIndexInput): RenderedObsidianIndexNote {
	const {
		folderId,
		folderName,
		folderPath,
		parentFolder,
		subfolders,
		sessions,
		notesSources = [],
		atomicNotes,
		weakPoints,
		canvasPath,
	} = input;

	const lhId = folderId ? `index:folder:${folderId}` : "index:uncategorized";
	const tags = ["lh/主题索引", `lh/主题/${folderPath}`];

	const navParts: string[] = [];
	if (parentFolder) {
		navParts.push(`上级主题：[[${parentFolder.indexPath}|${escapeObsidianLinkDisplay(parentFolder.name)}]]`);
	}
	navParts.push(`返回总览：[[00-总览索引|全库总览索引]]`);
	if (canvasPath) {
		navParts.push(`图谱白板：[[${canvasPath}|本专题知识图谱白板]]`);
	}

	const subfolderLines =
		subfolders.length > 0
			? subfolders.map((sf) => {
					const meta: string[] = [];
					if (sf.sessionCount > 0) meta.push(`${sf.sessionCount} 个会话`);
					if (sf.atomicCount > 0) meta.push(`${sf.atomicCount} 篇原子笔记`);
					const suffix = meta.length > 0 ? `（${meta.join(" · ")}）` : "";
					const label = sf.indexPath
						? `[[${sf.indexPath}|${escapeObsidianLinkDisplay(sf.name)}]]`
						: escapeObsidianLinkDisplay(sf.name);
					return `- ${label}${suffix}`;
				})
			: ["（无下属子文件夹）"];

	const sessionLines: string[] = [];
	for (const s of sessions) {
		const meta: string[] = [];
		if (s.sectionCount !== undefined && s.sectionCount > 0) meta.push(`${s.sectionCount} 个已读分节`);
		if (s.weakCount > 0) meta.push(`${s.weakCount} 个薄弱点`);
		const suffix = meta.length > 0 ? `（${meta.join(" · ")}）` : "";
		sessionLines.push(`- **[${s.kindLabel}]** [[${s.notePath}|${escapeObsidianLinkDisplay(s.title)}]]${suffix}`);
	}
	for (const src of notesSources) {
		sessionLines.push(`- **[外部导入笔记]** \`${src.fileName}\`（仅保留来源标注，未复制原文件）`);
	}

	const atomicLines =
		atomicNotes.length > 0
			? atomicNotes.map((n) => {
					const weakBadge = n.hasWeakPoint ? " · #lh/薄弱点" : "";
					return `- [[${n.notePath}|${escapeObsidianLinkDisplay(n.name)}]] — ${singleLineSummary(n.statement, 90)}${weakBadge}`;
				})
			: ["（本目录暂无关联原子笔记）"];

	const weakLines =
		weakPoints.length > 0
			? weakPoints.map(
					(w) =>
						`- [[${w.targetNotePath}#^${w.anchorId}|${escapeObsidianLinkDisplay(w.sessionTitle)} · ${w.reason}：${escapeObsidianLinkDisplay(w.label)}]] #lh/薄弱点`,
				)
			: ["（本目录暂无薄弱点记录）"];

	const bodyParts: string[] = [
		`# ${folderName} · 主题索引`,
		tags.map((t) => `#${t}`).join(" "),
		`- ${navParts.join(" · ")}`,
		`## 下属子文件夹\n\n${subfolderLines.join("\n")}`,
		`## 本目录学习记录\n\n${sessionLines.length > 0 ? sessionLines.join("\n") : "（本层暂无直接会话，请查看下属子文件夹）"}`,
		`## 关联原子笔记\n\n${atomicLines.join("\n")}`,
		`## 本目录薄弱点汇总\n\n${weakLines.join("\n")}`,
	];

	return {
		lhId,
		title: `${folderName} · 主题索引`,
		managedBody: bodyParts.join("\n\n"),
		tags,
	};
}

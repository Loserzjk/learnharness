/**
 * Pure, browser-safe Obsidian learning-record projection:
 * - LaTeX delimiter normalization (\(...\), \[...\] -> $, $$) with code protection
 * - Top navigation (tags, weak-point jump list, native Mermaid plan diagram)
 * - Active-recall collapsed Callouts for quizzes/probes/explains/practice
 * - Weak-point detection and explicit anchors (#lh/薄弱点 ^weak-N)
 * - In-place sideChats Callout embedding
 * - Deterministic teacher prose block IDs (^msg-...)
 * - Deduplicated offline media descriptors (images, base-image-inlined SVGs, offline HTML demos)
 */

import { createHash } from "node:crypto";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { citationsToReadableText } from "./citations.ts";
import {
	renderAssociatedAtomicNotesSection,
	type ObsidianAssociatedAtomicNote,
} from "./obsidian-atomic.ts";
import type { ChatKind, ChatRecord, ImageSnapshot, SideChatThread } from "./contracts/chat.ts";
import type { DemoKitId, DemoResult, SteerDetails, VisualResult } from "./contracts/jobs.ts";
import type { PlanTree } from "./contracts/plan.ts";
import { embedLearnerImage, LEARNER_IMAGE_HREF } from "./learner-image-svg.ts";
import {
	failedOutputCallIds,
	type LhMarkerMessage,
	type LhMessage,
	pluginQuestionResultMatches,
	PRACTICE_CONCLUDE_TOOL,
	PRACTICE_PROBLEM_TOOL,
	problemInputForConclude,
	SEND_TO_USER_TOOL,
	userFacingTextOf,
} from "./native-messages.ts";
import {
	attachBlockId,
	convertPaperInlineAnchors,
	formatCollapsedCallout,
	formatSideChatCallout,
	normalizeObsidianLatex,
	outcomeLabelZh,
	renderPaperBilingualMarkdown,
	resolvePaperAssetFilename,
	sanitizeObsidianBlockId,
	toCalloutLines,
	type PaperFigureAssetTarget,
	type PaperParagraphInput,
} from "./obsidian-format.ts";
import { formatBilingualExcerptMarkdown, parseBilingualExcerptDetails } from "./paper-excerpt.ts";
import { extractFigureReferences } from "./paper-figures.ts";
import { pluginProblemById, readPluginProblemSnapshot, readPluginProblemSubmission } from "./plugin-problems.ts";
import {
	readPluginQuestionAnswer,
	readPluginQuestionCancellation,
	readPluginQuestionMessageAnnotation,
} from "./plugin-questions.ts";
import { assembleDemoDocument, type DemoKitPayload } from "./visual-demo-assembler.ts";

export {
	attachBlockId,
	formatCollapsedCallout,
	formatSideChatCallout,
	normalizeObsidianLatex,
	sanitizeObsidianBlockId,
	toCalloutLines,
};

export interface ObsidianWeakPoint {
	anchorId: string;
	label: string;
	reason: string;
	sourceMessageId?: string;
	problemCallId?: string;
}

export interface ObsidianAssetFile {
	kind: "image" | "visual-svg" | "demo-html" | "paper-figure" | "paper-pdf";
	hash: string;
	filename: string;
	/** UTF-8 string for SVG/HTML, or base64 data for binary images/PDF. */
	encoding: "utf8" | "base64";
	content: string;
}

export interface LegacyPaperContext {
	paragraphs: readonly PaperParagraphInput[];
	translations: Readonly<Record<string, string>>;
	bilingual: boolean;
	figures?: readonly PaperFigureAssetTarget[];
	figureFilenameByPath?: ReadonlyMap<string, string>;
	decorativePaths?: ReadonlySet<string>;
	pdfAssetFilename?: string | null;
	pdfDisplayName?: string;
	shownFigureKeys?: readonly string[];
	pageCount?: number;
}

export interface RenderObsidianRecordOptions {
	title?: string;
	folderPath?: string;
	resolveDemoKits?: (kits: readonly DemoKitId[]) => Partial<Record<DemoKitId, DemoKitPayload>>;
	/** Optional subset of messages (e.g. for a paper section thread). Defaults to `chat.messages`. */
	messages?: ReadonlyArray<LhMessage>;
	/** Optional subset of sideChats. Defaults to `chat.sideChats`. */
	sideChats?: ReadonlyArray<SideChatThread>;
	/** Whether to include the top navigation zone (tags, weak points, plan). Defaults to true. */
	includeHeader?: boolean;
	/** Optional heading above body blocks (`null` omits the heading). Defaults to `"## 学习记录"`. */
	bodyHeading?: string | null;
	/** Starting 1-based index for `^weak-N` anchors (useful when embedding multiple sub-streams in one note). */
	weakPointStartIndex?: number;
	/** Append section-scoped transcript sideChats whose messageId didn't match a prose block. */
	appendUnmatchedSideChats?: boolean;
	/** Optional map of paper relative figure paths -> filenames inside `资源/` for `show_image` fallback. */
	figureFilenameByPath?: ReadonlyMap<string, string>;
	/** Decorative figure relative paths to omit. */
	decorativePaths?: ReadonlySet<string>;
	/** Legacy single-stream paper context (bilingual source, inline anchor targets, optional PDF). */
	paperContext?: LegacyPaperContext;
	/** Associated atomic notes mounted in the top navigation section. */
	associatedAtomicNotes?: readonly ObsidianAssociatedAtomicNote[];
	/** Local `.canvas` graph board path (relative to sync root) linked at the top. */
	canvasPath?: string | null;
}

export interface RenderObsidianRecordResult {
	markdown: string;
	tags: string[];
	weakPoints: ObsidianWeakPoint[];
	assets: ObsidianAssetFile[];
}

function sha256Hex(input: string | Buffer): string {
	return createHash("sha256").update(input).digest("hex");
}

function escapeMermaidLabel(label: string): string {
	return label.replace(/"/g, "'").replace(/\r?\n/g, " ");
}

/** Render a PlanTree as a native Mermaid `graph TD` diagram. */
export function renderPlanTreeMermaid(tree: PlanTree): string {
	const lines: string[] = ["```mermaid", "graph TD"];
	for (const node of tree.nodes) {
		const safeId = sanitizeObsidianBlockId(node.id);
		lines.push(`  ${safeId}["${escapeMermaidLabel(node.title)}"]`);
	}
	for (const edge of tree.edges) {
		lines.push(`  ${sanitizeObsidianBlockId(edge.from)} --> ${sanitizeObsidianBlockId(edge.to)}`);
	}
	lines.push("```");
	return lines.join("\n");
}

interface CallLookupEntry {
	name: string;
	args: Record<string, unknown> | undefined;
	messageId: string;
}

interface RecordContext {
	messages: ReadonlyArray<LhMessage>;
	calls: Map<string, CallLookupEntry>;
	failedOutputCalls: ReadonlySet<string>;
	deliveredSteerCalls: ReadonlySet<string>;
	thinkingByProblemCall: Map<string, LhMarkerMessage[]>;
	consumedThinkingMessageIds: Set<string>;
	renderedThinkingProblemCalls: Set<string>;
	imageSnapshots: Record<string, ImageSnapshot>;
	sideChatsByMessage: Map<string, SideChatThread[]>;
	transcriptSideChats: SideChatThread[];
	usedSideChatIds: Set<string>;
	weakPoints: ObsidianWeakPoint[];
	weakPointNextIndex: number;
	assetsByFilename: Map<string, ObsidianAssetFile>;
	figureFilenameByPath?: ReadonlyMap<string, string>;
	decorativePaths?: ReadonlySet<string>;
	resolveDemoKits?: (kits: readonly DemoKitId[]) => Partial<Record<DemoKitId, DemoKitPayload>>;
}

function buildRecordContext(
	chat: Pick<ChatRecord, "imageSnapshots">,
	messages: ReadonlyArray<LhMessage>,
	sideChats: ReadonlyArray<SideChatThread>,
	options: Pick<
		RenderObsidianRecordOptions,
		"resolveDemoKits" | "weakPointStartIndex" | "figureFilenameByPath" | "decorativePaths"
	>,
): RecordContext {
	const calls = new Map<string, CallLookupEntry>();
	const deliveredSteerCalls = new Set<string>();
	const thinkingByProblemCall = new Map<string, LhMarkerMessage[]>();
	for (const message of messages) {
		if (message.role === "custom" && message.customType === "subagent-steer") {
			const details = message.details as Partial<SteerDetails> | undefined;
			if ((details?.kind === "demo" || details?.kind === "visual") && typeof details.toolCallId === "string" && details.toolCallId) {
				deliveredSteerCalls.add(details.toolCallId);
			}
			continue;
		}
		if (message.role === "custom" && message.customType === "practice-thinking") {
			const details = message.details as { problemCallId?: unknown } | undefined;
			const problemCallId = typeof details?.problemCallId === "string" ? details.problemCallId.trim() : "";
			if (problemCallId) {
				const list = thinkingByProblemCall.get(problemCallId) ?? [];
				list.push(message);
				thinkingByProblemCall.set(problemCallId, list);
			}
			continue;
		}
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const part of message.content) {
			const block = part as { type?: string; id?: string; name?: string; arguments?: unknown };
			if (block.type === "toolCall" && typeof block.id === "string") {
				calls.set(block.id, {
					name: typeof block.name === "string" ? block.name : "",
					args: (block.arguments ?? undefined) as Record<string, unknown> | undefined,
					messageId: message.id,
				});
			}
		}
	}

	const consumedThinkingMessageIds = new Set<string>();
	for (const message of messages) {
		if (message.role !== "toolResult" || message.isError || message.toolName !== PRACTICE_CONCLUDE_TOOL) continue;
		const details = message.details as { problemCallId?: unknown } | undefined;
		const problemCallId =
			findPosedProblemCallIdBeforeConclude(messages, message.toolCallId) ??
			(typeof details?.problemCallId === "string" && details.problemCallId.trim() ? details.problemCallId.trim() : undefined);
		if (!problemCallId) continue;
		for (const tm of thinkingByProblemCall.get(problemCallId) ?? []) {
			consumedThinkingMessageIds.add(tm.id);
		}
	}

	const sideChatsByMessage = new Map<string, SideChatThread[]>();
	const transcriptSideChats: SideChatThread[] = [];
	for (const thread of sideChats) {
		if (!thread.messages || thread.messages.length === 0) continue;
		if (thread.anchor.sourceType === "paper") continue;
		transcriptSideChats.push(thread);
		const key = thread.anchor.messageId;
		const list = sideChatsByMessage.get(key) ?? [];
		list.push(thread);
		sideChatsByMessage.set(key, list);
	}

	return {
		messages,
		calls,
		failedOutputCalls: failedOutputCallIds(messages),
		deliveredSteerCalls,
		thinkingByProblemCall,
		consumedThinkingMessageIds,
		renderedThinkingProblemCalls: new Set(),
		imageSnapshots: chat.imageSnapshots ?? {},
		sideChatsByMessage,
		transcriptSideChats,
		usedSideChatIds: new Set(),
		weakPoints: [],
		weakPointNextIndex: Math.max(1, options.weakPointStartIndex ?? 1),
		assetsByFilename: new Map(),
		figureFilenameByPath: options.figureFilenameByPath,
		decorativePaths: options.decorativePaths,
		resolveDemoKits: options.resolveDemoKits,
	};
}

function registerWeakPoint(
	ctx: RecordContext,
	label: string,
	reason: string,
	meta: { sourceMessageId?: string; problemCallId?: string } = {},
): string {
	const idx = ctx.weakPointNextIndex++;
	const anchorId = `weak-${idx}`;
	const cleanLabel = label.replace(/\s+/g, " ").trim().slice(0, 60);
	ctx.weakPoints.push({
		anchorId,
		label: cleanLabel || reason,
		reason,
		...(meta.sourceMessageId ? { sourceMessageId: meta.sourceMessageId } : {}),
		...(meta.problemCallId ? { problemCallId: meta.problemCallId } : {}),
	});
	return anchorId;
}

function findPosedProblemCallIdBeforeConclude(
	messages: ReadonlyArray<LhMessage>,
	concludeCallId: string,
): string | undefined {
	let concludeMsgIdx = -1;
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i]!;
		if (m.role === "assistant" && m.content.some((b) => b.type === "toolCall" && b.id === concludeCallId)) {
			concludeMsgIdx = i;
			break;
		}
	}
	if (concludeMsgIdx < 0) return undefined;
	const clean = new Set<string>();
	for (const m of messages) {
		if (m.role === "toolResult" && !m.isError) clean.add(m.toolCallId);
	}
	for (let mi = concludeMsgIdx; mi >= 0; mi--) {
		const m = messages[mi]!;
		if (m.role !== "assistant") continue;
		const lastIdx =
			mi === concludeMsgIdx
				? m.content.findIndex((b) => b.type === "toolCall" && b.id === concludeCallId) - 1
				: m.content.length - 1;
		for (let bi = lastIdx; bi >= 0; bi--) {
			const b = m.content[bi]!;
			if (b.type !== "toolCall" || !clean.has(b.id)) continue;
			if (b.name === PRACTICE_PROBLEM_TOOL) return b.id;
			const res = messages.find(
				(r) => r.role === "toolResult" && !r.isError && r.toolCallId === b.id && r.toolName === b.name,
			);
			if (
				res &&
				res.role === "toolResult" &&
				readPluginProblemSnapshot((res.details as { pluginProblem?: unknown } | undefined)?.pluginProblem)
			) {
				return b.id;
			}
		}
	}
	return undefined;
}

function formatWeakPointMarker(anchorId: string, reason: string): string {
	return `**薄弱点（${reason}）** #lh/薄弱点 ^${anchorId}`;
}

function resolveQuizCorrectLabel(callArgs: Record<string, unknown> | undefined): string | undefined {
	if (!callArgs) return undefined;
	const rawCorrect = callArgs.correctAnswer;
	const options = Array.isArray(callArgs.options)
		? (callArgs.options as Array<{ value?: unknown; label?: unknown }>)
		: [];
	const optionMap = new Map<string, string>();
	for (const opt of options) {
		if (typeof opt?.value === "string" && typeof opt?.label === "string") {
			optionMap.set(opt.value, opt.label);
		}
	}
	if (typeof rawCorrect === "string" && rawCorrect.trim()) {
		const label = optionMap.get(rawCorrect);
		return label ? `${label} (${rawCorrect})` : rawCorrect;
	}
	if (Array.isArray(rawCorrect) && rawCorrect.length > 0) {
		return rawCorrect
			.map((v) => {
				const key = String(v);
				const label = optionMap.get(key);
				return label ? `${label} (${key})` : key;
			})
			.join("、");
	}
	return undefined;
}

function formatAnswerValues(
	values: string[] | undefined,
	other: string | undefined,
	callArgs: Record<string, unknown> | undefined,
): string | undefined {
	const options = Array.isArray(callArgs?.options)
		? (callArgs.options as Array<{ value?: unknown; label?: unknown }>)
		: [];
	const optionMap = new Map<string, string>();
	for (const opt of options) {
		if (typeof opt?.value === "string" && typeof opt?.label === "string") {
			optionMap.set(opt.value, opt.label);
		}
	}
	const parts: string[] = [];
	if (Array.isArray(values)) {
		for (const v of values) {
			const label = optionMap.get(v);
			parts.push(label ? `${label} (${v})` : v);
		}
	}
	if (typeof other === "string" && other.trim()) {
		parts.push(other.trim());
	}
	return parts.length > 0 ? parts.join("、") : undefined;
}

function imageExtensionForMime(mimeType: string): string {
	switch (mimeType.trim().toLowerCase()) {
		case "image/jpeg":
		case "image/jpg":
			return "jpg";
		case "image/webp":
			return "webp";
		case "image/gif":
			return "gif";
		default:
			return "png";
	}
}

function materializeImageContentAsset(
	ctx: RecordContext,
	image: { data?: unknown; mimeType?: unknown },
): ObsidianAssetFile | null {
	if (typeof image.data !== "string" || !image.data.trim() || typeof image.mimeType !== "string" || !image.mimeType.trim()) {
		return null;
	}
	const rawBytes = Buffer.from(image.data, "base64");
	const hash = sha256Hex(rawBytes).slice(0, 12);
	const ext = imageExtensionForMime(image.mimeType);
	const filename = `img-${hash}.${ext}`;
	const existing = ctx.assetsByFilename.get(filename);
	if (existing) return existing;
	const asset: ObsidianAssetFile = {
		kind: "image",
		hash,
		filename,
		encoding: "base64",
		content: image.data,
	};
	ctx.assetsByFilename.set(filename, asset);
	return asset;
}

function materializeImageEmbeds(ctx: RecordContext, images: unknown): string[] {
	if (!Array.isArray(images)) return [];
	const embeds: string[] = [];
	for (const item of images) {
		if (!item || typeof item !== "object") continue;
		const img = item as { type?: unknown; data?: unknown; mimeType?: unknown };
		if (img.type !== undefined && img.type !== "image") continue;
		const asset = materializeImageContentAsset(ctx, img);
		if (asset) {
			embeds.push(`![[资源/${asset.filename}]]`);
		}
	}
	return embeds;
}

function appendLabeledImageSection(
	ctx: RecordContext,
	sections: string[],
	label: string,
	images: unknown,
): void {
	const embeds = materializeImageEmbeds(ctx, images);
	if (embeds.length === 0) return;
	sections.push(`**${label}：**\n\n${embeds.join("\n\n")}`);
}

function formatPracticeThinkingEntries(ctx: RecordContext, thinkingMessages: readonly LhMarkerMessage[]): string[] {
	const entries: string[] = [];
	for (const msg of thinkingMessages) {
		const details = msg.details as { text?: unknown; images?: unknown } | undefined;
		const rawText = typeof details?.text === "string" ? details.text : "";
		const formattedText = rawText.trim() ? normalizeObsidianLatex(citationsToReadableText(rawText).trim()) : "";
		const embeds = materializeImageEmbeds(ctx, details?.images);
		if (!formattedText && embeds.length === 0) continue;
		entries.push(
			[formattedText, ...embeds].filter(Boolean).join("\n\n"),
		);
	}
	if (entries.length === 0) return [];
	if (entries.length === 1) {
		const only = entries[0]!;
		const sep = only.startsWith("![[") || only.includes("\n") ? "\n\n" : " ";
		return [`**学习者思路 / 作答：**${sep}${only}`];
	}
	return entries.map((entry, idx) => {
		const sep = entry.startsWith("![[") || entry.includes("\n") ? "\n\n" : " ";
		return `**学习者思路 / 作答（${idx + 1}）：**${sep}${entry}`;
	});
}

function materializeImageAsset(ctx: RecordContext, snapshot: ImageSnapshot): ObsidianAssetFile {
	return materializeImageContentAsset(ctx, snapshot)!;
}

function materializeSvgAsset(
	ctx: RecordContext,
	svg: string,
	imageMeta?: VisualResult["image"],
): ObsidianAssetFile {
	let finalSvg = svg;
	if (imageMeta?.snapshotId && finalSvg.includes(LEARNER_IMAGE_HREF)) {
		const snapshot = ctx.imageSnapshots[imageMeta.snapshotId];
		if (snapshot) {
			finalSvg = embedLearnerImage(finalSvg, snapshot);
		}
	}
	const hash = sha256Hex(finalSvg).slice(0, 12);
	const filename = `fig-${hash}.svg`;
	const existing = ctx.assetsByFilename.get(filename);
	if (existing) return existing;
	const asset: ObsidianAssetFile = {
		kind: "visual-svg",
		hash,
		filename,
		encoding: "utf8",
		content: finalSvg,
	};
	ctx.assetsByFilename.set(filename, asset);
	return asset;
}

function materializeDemoAsset(ctx: RecordContext, demo: Partial<DemoResult>): ObsidianAssetFile {
	const rawHtml = typeof demo.html === "string" ? demo.html.trim() : "";
	const kits = Array.isArray(demo.kits) ? demo.kits : [];
	const kitBundles = ctx.resolveDemoKits ? ctx.resolveDemoKits(kits) : undefined;
	const assembled = assembleDemoDocument({
		html: rawHtml,
		kits,
		kitBundles,
		includeCsp: true,
	});
	const hash = sha256Hex(assembled).slice(0, 12);
	const filename = `demo-${hash}.html`;
	const existing = ctx.assetsByFilename.get(filename);
	if (existing) return existing;
	const asset: ObsidianAssetFile = {
		kind: "demo-html",
		hash,
		filename,
		encoding: "utf8",
		content: assembled,
	};
	ctx.assetsByFilename.set(filename, asset);
	return asset;
}

function briefTitle(callArgs: Record<string, unknown> | undefined, fallback: string): string {
	const title = typeof callArgs?.title === "string" ? callArgs.title.trim() : "";
	if (title) return title;
	const brief = typeof callArgs?.brief === "string" ? callArgs.brief.replace(/\s+/g, " ").trim() : "";
	if (!brief) return fallback;
	return brief.length > 80 ? `${brief.slice(0, 77).trimEnd()}...` : brief;
}

function renderVisualBlock(
	ctx: RecordContext,
	visual: Partial<VisualResult>,
	callArgs?: Record<string, unknown>,
): string {
	const specTitle =
		visual.spec && "title" in visual.spec && typeof visual.spec.title === "string" && visual.spec.title.trim()
			? visual.spec.title.trim()
			: "";
	const title = specTitle || briefTitle(callArgs, "教学图解");
	const svg = typeof visual.svg === "string" ? visual.svg.trim() : "";
	if (!svg) {
		return `### 教学图解：${title}\n\n${visual.notes?.trim() || "图解生成失败。"}`;
	}
	const asset = materializeSvgAsset(ctx, svg, visual.image);
	const lines: string[] = [`### 教学图解：${title}`, `![[资源/${asset.filename}]]`];
	if (typeof visual.notes === "string" && visual.notes.trim()) {
		lines.push(normalizeObsidianLatex(visual.notes.trim()));
	}
	return lines.join("\n\n");
}

function renderDemoBlock(
	ctx: RecordContext,
	demo: Partial<DemoResult>,
	callArgs?: Record<string, unknown>,
): string {
	const title = (typeof demo.title === "string" && demo.title.trim()) || briefTitle(callArgs, "交互图解");
	const html = typeof demo.html === "string" ? demo.html.trim() : "";
	if (!html) {
		return `### 交互图解：${title}\n\n${demo.notes?.trim() || "交互图解生成失败。"}`;
	}
	const asset = materializeDemoAsset(ctx, demo);
	const kits = Array.isArray(demo.kits) && demo.kits.length > 0 ? demo.kits.join(", ") : "纯原生脚本";
	const cardLines: string[] = [];
	if (typeof demo.notes === "string" && demo.notes.trim()) {
		cardLines.push(`**说明：** ${normalizeObsidianLatex(demo.notes.trim())}`);
	}
	cardLines.push(`**离线套件：** ${kits}`);
	cardLines.push(`**本地交互文件：** [打开交互图解：${title}](资源/${asset.filename})`);
	return `### 交互图解：${title}\n\n> [!example] ${title}\n${toCalloutLines(cardLines.join("\n\n"))}`;
}

function renderToolResultBlock(ctx: RecordContext, result: ToolResultMessage): string | null {
	const callEntry = ctx.calls.get(result.toolCallId);
	const callArgs = callEntry?.args;

	const pluginAnswer = readPluginQuestionAnswer(result.details);
	const cancellation = readPluginQuestionCancellation(result.details);
	if (pluginAnswer || cancellation) {
		let posedQuestion: string | undefined;
		let posedMessageId: string | undefined;
		for (const message of ctx.messages) {
			if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
			for (const [contentIndex, block] of message.content.entries()) {
				if (block.type !== "toolCall") continue;
				const annotation = readPluginQuestionMessageAnnotation(message, contentIndex);
				if (
					annotation.status !== "absent" &&
					pluginQuestionResultMatches(
						result as LhMessage,
						{ messageId: message.id, contentIndex, toolCallId: block.id, toolName: block.name },
						annotation,
					)
				) {
					if (annotation.status === "posed") {
						posedQuestion = annotation.snapshot.input.question;
						posedMessageId = message.id;
					}
					break;
				}
			}
			if (posedQuestion) break;
		}
		if (!posedQuestion && !cancellation) return null;
		const lines: string[] = [`### 理解检验`];
		if (posedQuestion) lines.push(normalizeObsidianLatex(posedQuestion.trim()));
		if (cancellation) {
			const weakId = registerWeakPoint(ctx, posedQuestion || "跳过理解检验", "跳过检验", {
				sourceMessageId: posedMessageId ?? callEntry?.messageId,
			});
			lines.push(formatWeakPointMarker(weakId, "跳过检验"));
			lines.push(formatCollapsedCallout("tip", "作答记录", ["学习者取消/跳过了本题。"]));
		} else if (pluginAnswer) {
			const details: string[] = [
				`**历史作答：** ${typeof pluginAnswer.answer === "string" ? pluginAnswer.answer : JSON.stringify(pluginAnswer.answer)}`,
			];
			appendLabeledImageSection(ctx, details, "作答附图", pluginAnswer.images?.answer);
			if (pluginAnswer.thinking) details.push(`**思考过程：** ${normalizeObsidianLatex(pluginAnswer.thinking)}`);
			appendLabeledImageSection(ctx, details, "思考附图", pluginAnswer.images?.thinking);
			if (pluginAnswer.readingThinking) details.push(`**阅读思考：** ${normalizeObsidianLatex(pluginAnswer.readingThinking)}`);
			appendLabeledImageSection(ctx, details, "阅读思考附图", pluginAnswer.images?.readingThinking);
			lines.push(formatCollapsedCallout("tip", "参考信息与历史作答", details));
		}
		return lines.join("\n\n");
	}

	const out = result.details as
		| Partial<{
				questionText: string;
				correct: boolean;
				dontKnow: boolean;
				note: string;
				text: string;
				answers: string[];
				other: string;
				dismissed: boolean;
				images: { answer?: unknown; thinking?: unknown; readingThinking?: unknown };
		  }>
		| undefined;

	if (
		result.toolName === "quiz" ||
		result.toolName === "probe" ||
		result.toolName === "explain" ||
		result.toolName === "recall"
	) {
		const heading =
			result.toolName === "quiz"
				? "测验检验"
				: result.toolName === "probe"
					? "学前探测"
					: result.toolName === "recall"
						? "回忆检验"
						: "理解检验";
		const question =
			typeof out?.questionText === "string" && out.questionText.trim()
				? out.questionText.trim()
				: typeof callArgs?.question === "string" && callArgs.question.trim()
					? callArgs.question.trim()
					: "(无题干)";

		const lines: string[] = [`### ${heading}`, normalizeObsidianLatex(question)];

		let weakReason: string | null = null;
		if (out?.dismissed === true) weakReason = "跳过检验";
		else if (out?.dontKnow === true) weakReason = "选择「不知道」";
		else if (out?.correct === false) weakReason = "答错";

		if (weakReason) {
			const weakId = registerWeakPoint(ctx, question, weakReason, {
				sourceMessageId: callEntry?.messageId,
			});
			lines.push(formatWeakPointMarker(weakId, weakReason));
		}

		const calloutSections: string[] = [];
		const correctLabel =
			result.toolName === "quiz" || result.toolName === "probe"
				? resolveQuizCorrectLabel(callArgs)
				: typeof callArgs?.correctAnswer === "string" && callArgs.correctAnswer.trim()
					? callArgs.correctAnswer.trim()
					: undefined;
		if (correctLabel) {
			calloutSections.push(`**参考答案：** ${normalizeObsidianLatex(correctLabel)}`);
		}
		if (typeof callArgs?.explanation === "string" && callArgs.explanation.trim()) {
			calloutSections.push(`**评判解析：** ${normalizeObsidianLatex(callArgs.explanation.trim())}`);
		}

		if (out?.dismissed === true) {
			calloutSections.push("**历史作答：** 学习者跳过了本题。");
		} else if (out?.dontKnow === true) {
			calloutSections.push("**历史作答：** 学习者选择了「不知道」。");
		} else if (out?.correct === true) {
			const chosen = formatAnswerValues(out.answers, out.other, callArgs);
			calloutSections.push(`**历史作答：** 回答正确${chosen ? `（${normalizeObsidianLatex(chosen)}）` : ""}。`);
		} else if (out?.correct === false) {
			const chosen = formatAnswerValues(out.answers, out.other, callArgs);
			calloutSections.push(`**历史作答：** 回答错误${chosen ? `（${normalizeObsidianLatex(chosen)}）` : ""}。`);
		} else if (typeof out?.text === "string" && out.text.trim()) {
			calloutSections.push(`**历史作答：** ${normalizeObsidianLatex(out.text.trim())}`);
		}

		if (typeof out?.note === "string" && out.note.trim()) {
			calloutSections.push(`**历史思考：** ${normalizeObsidianLatex(out.note.trim())}`);
		}
		appendLabeledImageSection(ctx, calloutSections, "作答附图", out?.images?.answer);
		appendLabeledImageSection(ctx, calloutSections, "思考附图", out?.images?.thinking);
		appendLabeledImageSection(ctx, calloutSections, "阅读思考附图", out?.images?.readingThinking);

		const callout = formatCollapsedCallout("tip", "参考答案、解析与历史作答", calloutSections);
		if (callout) lines.push(callout);
		return lines.join("\n\n");
	}

	const pluginProblem = readPluginProblemSnapshot((result.details as { pluginProblem?: unknown } | undefined)?.pluginProblem);
	if (pluginProblem && pluginProblemById(ctx.messages, pluginProblem.problemId)) {
		const blockId = `prob-${sanitizeObsidianBlockId(result.toolCallId)}`;
		return `### 练习题\n\n${attachBlockId(normalizeObsidianLatex(pluginProblem.input.statement.trim()), blockId)}`;
	}
	if (result.toolName === PRACTICE_PROBLEM_TOOL) {
		const statement = typeof callArgs?.statement === "string" && callArgs.statement.trim() ? callArgs.statement.trim() : "(无题干)";
		const blockId = `prob-${sanitizeObsidianBlockId(result.toolCallId)}`;
		return `### 练习题\n\n${attachBlockId(normalizeObsidianLatex(statement), blockId)}`;
	}

	if (result.toolName === PRACTICE_CONCLUDE_TOOL) {
		const outcome = typeof callArgs?.outcome === "string" && callArgs.outcome.trim() ? callArgs.outcome.trim() : "";
		const verdict = typeof callArgs?.verdict === "string" && callArgs.verdict.trim() ? callArgs.verdict.trim() : undefined;
		const input = problemInputForConclude(ctx.messages, result.toolCallId);
		const resultDetails = result.details as { problemCallId?: unknown } | undefined;
		const problemCallId =
			findPosedProblemCallIdBeforeConclude(ctx.messages, result.toolCallId) ??
			(typeof resultDetails?.problemCallId === "string" && resultDetails.problemCallId.trim()
				? resultDetails.problemCallId.trim()
				: undefined);
		const problemTitle = typeof input?.statement === "string" ? input.statement : "练习题";

		const lines: string[] = [];
		const weakOutcome =
			outcome === "dismissed"
				? "跳过练习"
				: outcome === "surrendered"
					? "练习未能解出"
					: outcome === "movedOn"
						? "跳过未解练习"
						: null;

		if (weakOutcome) {
			const weakId = registerWeakPoint(ctx, problemTitle, weakOutcome, {
				sourceMessageId: callEntry?.messageId,
				problemCallId,
			});
			lines.push(formatWeakPointMarker(weakId, weakOutcome));
		}

		const calloutSections: string[] = [];
		if (problemCallId && !ctx.renderedThinkingProblemCalls.has(problemCallId)) {
			ctx.renderedThinkingProblemCalls.add(problemCallId);
			const thinkingMsgs = ctx.thinkingByProblemCall.get(problemCallId) ?? [];
			calloutSections.push(...formatPracticeThinkingEntries(ctx, thinkingMsgs));
		}
		if (outcome) {
			calloutSections.push(`**评判结论：** ${outcomeLabelZh(outcome, outcome)}${verdict ? ` — ${normalizeObsidianLatex(verdict)}` : ""}`);
		} else if (verdict) {
			calloutSections.push(`**评判结论：** ${normalizeObsidianLatex(verdict)}`);
		}
		if (outcome !== "dismissed") {
			const solution = typeof input?.modelSolution === "string" && input.modelSolution.trim() ? input.modelSolution.trim() : undefined;
			if (solution) {
				calloutSections.push(`**参考解答：**\n\n${normalizeObsidianLatex(solution)}`);
			}
		} else {
			calloutSections.push("已跳过本题，未展示参考解答。");
		}
		const callout = formatCollapsedCallout("tip", "参考解答与评判结论", calloutSections);
		if (callout) lines.push(callout);
		return lines.join("\n\n");
	}

	if (result.toolName === "ask_user_question") {
		const question = typeof out?.questionText === "string" && out.questionText ? out.questionText : "(无问题文本)";
		const chosen = [
			...(Array.isArray(out?.answers) ? out!.answers! : []),
			...(typeof out?.other === "string" && out.other.trim() ? [out.other.trim()] : []),
		];
		const lines = [`### 互动提问`, normalizeObsidianLatex(question)];
		const details: string[] = [];
		if (typeof out?.text === "string" && out.text.trim()) details.push(`**回答：** ${normalizeObsidianLatex(out.text.trim())}`);
		else if (chosen.length > 0) details.push(`**选择：** ${chosen.join("、")}`);
		else if (out?.dismissed === true) details.push("**回答：** 已跳过。");
		if (typeof out?.note === "string" && out.note.trim()) details.push(`**思考：** ${normalizeObsidianLatex(out.note.trim())}`);
		appendLabeledImageSection(ctx, details, "作答附图", out?.images?.answer);
		appendLabeledImageSection(ctx, details, "思考附图", out?.images?.thinking);
		const callout = formatCollapsedCallout("note", "作答详情", details);
		if (callout) lines.push(callout);
		return lines.join("\n\n");
	}

	if (result.toolName === "paper_bilingual_excerpt") {
		const excerpt = parseBilingualExcerptDetails(result.details);
		if (excerpt) {
			return `### ${excerpt.bilingual ? "双语摘录" : "原文摘录"}\n\n${normalizeObsidianLatex(formatBilingualExcerptMarkdown(excerpt))}`;
		}
	}

	if (result.toolName === "show_image") {
		const imgDetails = result.details as { snapshotId?: unknown; path?: unknown; caption?: unknown } | undefined;
		const snapshotId = typeof imgDetails?.snapshotId === "string" ? imgDetails.snapshotId : "";
		const caption =
			typeof imgDetails?.caption === "string" && imgDetails.caption.trim()
				? imgDetails.caption.trim()
				: typeof callArgs?.caption === "string" && callArgs.caption.trim()
					? callArgs.caption.trim()
					: undefined;
		const snapshot = snapshotId ? ctx.imageSnapshots[snapshotId] : undefined;
		if (snapshot) {
			const asset = materializeImageAsset(ctx, snapshot);
			const lines = [`### 学习者图片`, `![[资源/${asset.filename}]]`];
			if (caption) lines.push(`*${normalizeObsidianLatex(caption)}*`);
			return lines.join("\n\n");
		}
		const imgPath =
			typeof imgDetails?.path === "string" && imgDetails.path.trim()
				? imgDetails.path.trim()
				: typeof callArgs?.path === "string" && callArgs.path.trim()
					? callArgs.path.trim()
					: "";
		if (imgPath) {
			const mapped = resolvePaperAssetFilename(
				imgPath,
				ctx.figureFilenameByPath,
				ctx.decorativePaths,
			);
			if (mapped.kind === "decorative") {
				return null;
			}
			if (mapped.kind === "asset") {
				const lines = [`### 论文图表`, `![[资源/${mapped.filename}]]`];
				if (caption) lines.push(`*${normalizeObsidianLatex(caption)}*`);
				return lines.join("\n\n");
			}
			return `### 学习者图片\n\n![${caption ?? "图片"}](${imgPath})`;
		}
	}

	if (result.toolName === "visual") {
		return renderVisualBlock(ctx, (result.details ?? {}) as Partial<VisualResult>, callArgs);
	}

	if (result.toolName === "demo") {
		const demo = result.details as Partial<DemoResult> | undefined;
		if (demo && typeof demo.html === "string") {
			return renderDemoBlock(ctx, demo, callArgs);
		}
		const title = briefTitle(callArgs, "交互图解");
		return `### 交互图解：${title}\n\n已派发：**${title}**`;
	}

	return null;
}

function insertSideChatsInProse(
	prose: string,
	threads: SideChatThread[],
	usedIds: Set<string>,
): string {
	if (threads.length === 0) return prose;
	const blocks = prose.split(/\n{2,}/);
	const byBlockIndex = new Map<number, SideChatThread[]>();
	const unmatched: SideChatThread[] = [];

	for (const thread of threads) {
		if (usedIds.has(thread.id)) continue;
		const idx = thread.anchor.blockIndex;
		if (typeof idx === "number" && idx >= 0 && idx < blocks.length) {
			const list = byBlockIndex.get(idx) ?? [];
			list.push(thread);
			byBlockIndex.set(idx, list);
			usedIds.add(thread.id);
		} else {
			unmatched.push(thread);
			usedIds.add(thread.id);
		}
	}

	const out: string[] = [];
	for (let i = 0; i < blocks.length; i++) {
		out.push(blocks[i]!);
		const anchored = byBlockIndex.get(i);
		if (anchored) {
			for (const thread of anchored) {
				out.push(formatSideChatCallout(thread));
			}
		}
	}
	for (const thread of unmatched) {
		out.push(formatSideChatCallout(thread));
	}
	return out.join("\n\n");
}

function renderMessageBlock(ctx: RecordContext, message: LhMessage): string | null {
	if (message.role === "custom" && message.customType === "plugin-problem-submission") {
		const submitted = readPluginProblemSubmission(message.details);
		if (!submitted) return null;
		const details: string[] = [
			`**提交内容：**\n\`\`\`json\n${JSON.stringify(submitted.submission, null, 2)}\n\`\`\``,
		];
		appendLabeledImageSection(ctx, details, "提交附图", submitted.images?.submission);
		if (submitted.thinking) details.push(`**思考过程：** ${normalizeObsidianLatex(submitted.thinking)}`);
		appendLabeledImageSection(ctx, details, "思考附图", submitted.images?.thinking);
		return formatCollapsedCallout("note", "学习者提交记录", details);
	}

	if (message.role === "custom" && message.customType === "practice-thinking") {
		if (ctx.consumedThinkingMessageIds.has(message.id)) return null;
		const entries = formatPracticeThinkingEntries(ctx, [message]);
		return entries.length > 0 ? formatCollapsedCallout("tip", "学习者思路 / 作答", entries) : null;
	}

	if (message.role === "custom" && message.customType === "subagent-steer") {
		const details = message.details as Partial<SteerDetails> | undefined;
		if (!details?.aborted && details?.kind === "demo" && details.result) {
			return renderDemoBlock(
				ctx,
				details.result as Partial<DemoResult>,
				details.toolCallId ? ctx.calls.get(details.toolCallId)?.args : undefined,
			);
		}
		if (!details?.aborted && details?.kind === "visual" && details.result) {
			return renderVisualBlock(
				ctx,
				details.result as Partial<VisualResult>,
				details.toolCallId ? ctx.calls.get(details.toolCallId)?.args : undefined,
			);
		}
		return null;
	}

	if (message.role === "user") {
		const blocks: string[] = [];
		if (typeof message.content === "string") {
			const normalized = normalizeObsidianLatex(citationsToReadableText(message.content).trim());
			if (normalized) blocks.push(normalized);
		} else if (Array.isArray(message.content)) {
			for (const part of message.content) {
				if (!part || typeof part !== "object") continue;
				const block = part as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown };
				if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
					blocks.push(normalizeObsidianLatex(citationsToReadableText(block.text).trim()));
				} else if (block.type === "image") {
					const asset = materializeImageContentAsset(ctx, block);
					if (asset) blocks.push(`![[资源/${asset.filename}]]`);
				}
			}
		}
		return blocks.length > 0 ? `### 学习者\n\n${blocks.join("\n\n")}` : null;
	}

	if (message.role === "assistant") {
		const parts: string[] = [];
		const texts = userFacingTextOf(message.content, ctx.failedOutputCalls);
		const threads = ctx.sideChatsByMessage.get(message.id) ?? [];

		for (let i = 0; i < texts.length; i++) {
			let body = normalizeObsidianLatex(texts[i]!.trim());
			const hasRemediation = /支路补课/.test(body);
			if (i === texts.length - 1 && threads.length > 0) {
				body = insertSideChatsInProse(body, threads, ctx.usedSideChatIds);
			}
			if (i === 0) {
				body = attachBlockId(body, `msg-${sanitizeObsidianBlockId(message.id)}`);
			}
			if (hasRemediation) {
				const weakId = registerWeakPoint(ctx, body.slice(0, 50), "触发支路补课", {
					sourceMessageId: message.id,
				});
				body = `${body}\n\n${formatWeakPointMarker(weakId, "触发支路补课")}`;
			}
			parts.push(`### 教师讲解\n\n${body}`);
		}
		return parts.length > 0 ? parts.join("\n\n") : null;
	}

	if (message.role === "toolResult") {
		const result = message as ToolResultMessage;
		if (result.isError || result.toolName === SEND_TO_USER_TOOL) return null;
		if (result.toolName === "demo" && ctx.deliveredSteerCalls.has(result.toolCallId)) {
			const details = result.details as Partial<DemoResult> | undefined;
			if (!details || typeof details.html !== "string") return null;
		}
		return renderToolResultBlock(ctx, result);
	}

	return null;
}

export function extractShownFigureKeysFromMessages(messages: ReadonlyArray<LhMessage>): string[] {
	const keys = new Set<string>();
	for (const message of messages) {
		if (message.role !== "toolResult") continue;
		const result = message as ToolResultMessage;
		if (result.isError || result.toolName !== "show_image") continue;
		const details = result.details as { path?: unknown; caption?: unknown } | undefined;
		for (const source of [details?.caption, details?.path]) {
			if (typeof source !== "string" || !source.trim()) continue;
			for (const ref of extractFigureReferences(source)) {
				for (const key of ref.keys) keys.add(key);
			}
		}
	}
	return Array.from(keys);
}

export function renderObsidianLearningRecord(
	chat: ChatRecord,
	options: RenderObsidianRecordOptions = {},
): RenderObsidianRecordResult {
	const messages = options.messages ?? chat.messages;
	const sideChats = options.sideChats ?? chat.sideChats ?? [];
	const paperCtx = options.paperContext;
	const ctx = buildRecordContext(chat, messages, sideChats, {
		resolveDemoKits: options.resolveDemoKits,
		weakPointStartIndex: options.weakPointStartIndex,
		figureFilenameByPath: options.figureFilenameByPath ?? paperCtx?.figureFilenameByPath,
		decorativePaths: options.decorativePaths ?? paperCtx?.decorativePaths,
	});

	const bodyBlocks: string[] = [];
	for (const message of messages) {
		const block = renderMessageBlock(ctx, message);
		if (block) bodyBlocks.push(block);
	}

	if (options.appendUnmatchedSideChats) {
		const leftover = ctx.transcriptSideChats.filter((sc) => !ctx.usedSideChatIds.has(sc.id));
		for (const sc of leftover) {
			bodyBlocks.push(formatSideChatCallout(sc));
		}
	}

	const kind: ChatKind = chat.kind ?? "teach";
	const kindTag = kind === "practice" ? "lh/练习" : kind === "paper" ? "lh/论文精读" : "lh/教学";
	const tags = [kindTag];
	if (options.folderPath?.trim()) {
		tags.push(`lh/主题/${options.folderPath.trim()}`);
	}
	if (ctx.weakPoints.length > 0) {
		tags.push("lh/薄弱点");
	}

	const sections: string[] = [];
	const title = options.title ?? chat.title ?? chat.id;
	if (options.includeHeader !== false) {
		sections.push(`# ${title}`);
		sections.push(tags.map((t) => `#${t}`).join(" "));
		if (options.canvasPath) {
			sections.push(`- **图谱白板：** [[${options.canvasPath}|本会话知识图谱白板]]`);
		}

		if (kind === "paper" && chat.paper && paperCtx) {
			const metaLines: string[] = [];
			if (chat.paper.source.label) metaLines.push(`- **主论文来源：** ${chat.paper.source.label}`);
			const pageCount = paperCtx.pageCount ?? chat.paper.artifacts?.pageCount;
			if (pageCount || paperCtx.paragraphs.length > 0) {
				const parts: string[] = [];
				if (pageCount) parts.push(`${pageCount} 页`);
				if (paperCtx.paragraphs.length > 0) parts.push(`${paperCtx.paragraphs.length} 段`);
				metaLines.push(`- **文档规模：** ${parts.join(" · ")}`);
			}
			if (paperCtx.pdfAssetFilename) {
				const displayName = paperCtx.pdfDisplayName || chat.paper.source.label || "论文原件.pdf";
				metaLines.push(`- **归档原件 PDF：** [[资源/${paperCtx.pdfAssetFilename}|${displayName}]]`);
				metaLines.push("", `> [!note]- 预览归档原件 PDF\n> ![[资源/${paperCtx.pdfAssetFilename}]]`);
			}
			if (metaLines.length > 0) {
				sections.push(`## 论文元信息\n\n${metaLines.join("\n")}`);
			}
		}

		if (ctx.weakPoints.length > 0) {
			const weakLines = ctx.weakPoints.map(
				(w) => `- [[#^${w.anchorId}|${w.reason}：${w.label}]]`,
			);
			sections.push(`## 薄弱点汇总\n\n${weakLines.join("\n")}`);
		}

		const atomicSection = renderAssociatedAtomicNotesSection(options.associatedAtomicNotes);
		if (atomicSection) {
			sections.push(atomicSection);
		}

		if (kind === "teach" && chat.tree && chat.tree.nodes.length > 0) {
			sections.push(`## 教学计划\n\n${renderPlanTreeMermaid(chat.tree)}`);
		}
	}

	const hasEmbeddedBilingual =
		kind === "paper" &&
		Boolean(paperCtx) &&
		(paperCtx!.paragraphs.length > 0 || sideChats.some((sc) => sc.anchor.sourceType === "paper" && sc.messages.length > 0));

	let rawBodyContent = bodyBlocks.length > 0 ? bodyBlocks.join("\n\n") : "（暂无学习记录）";
	if (kind === "paper" && paperCtx) {
		const shownKeys = paperCtx.shownFigureKeys ?? extractShownFigureKeysFromMessages(messages);
		rawBodyContent = convertPaperInlineAnchors(rawBodyContent, {
			bilingualNotePath: paperCtx.paragraphs.length > 0 ? "" : null,
			paragraphCount: paperCtx.paragraphs.length,
			figures: paperCtx.figures,
			shownFigureKeys: shownKeys,
		});
	}

	const bodyHeading = options.bodyHeading === undefined ? "## 学习记录" : options.bodyHeading;
	if (bodyHeading) {
		sections.push(`${bodyHeading}\n\n${rawBodyContent}`);
	} else if (bodyBlocks.length > 0) {
		sections.push(rawBodyContent);
	}

	if (hasEmbeddedBilingual && paperCtx) {
		const bilingualRes = renderPaperBilingualMarkdown({
			title,
			paragraphs: paperCtx.paragraphs,
			translations: paperCtx.translations,
			bilingual: paperCtx.bilingual,
			sideChats,
			figureFilenameByPath: paperCtx.figureFilenameByPath,
			decorativePaths: paperCtx.decorativePaths,
			embedInSingleNote: true,
		});
		sections.push(`## 原文与双语对照\n\n${bilingualRes.markdown}`);
	}

	return {
		markdown: sections.join("\n\n"),
		tags,
		weakPoints: ctx.weakPoints,
		assets: Array.from(ctx.assetsByFilename.values()),
	};
}

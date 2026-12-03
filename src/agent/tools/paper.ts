import * as path from "node:path";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	PAPER_OVERVIEW_SECTION_ID,
	PAPER_SYNTHESIS_SECTION_ID,
	type PaperArtifacts,
	type PaperOutlineSection,
} from "../../core/contracts.ts";
import {
	createPaperOutline,
	isPaperSectionThreadsEnabled,
	PaperOutlineError,
	reconcilePaperSectionThreads,
} from "../../core/paper-outline.ts";
import {
	comparePaperFigures,
	fusePaperFiguresWithIndex,
	matchFigureClaim,
	parseFigureReference,
	type PaperDocumentFigureItem,
	type PaperFigureEntry,
	type PaperFigureIndex,
} from "../../core/paper-figures.ts";
import type { EnabledTools } from "../../core/pending.ts";
import type { ChatStore, JobStore } from "../../core/ports.ts";
import {
	explainInputProblems,
	paperExplainInputObject,
	paperQuizInputObject,
	quizInputProblems,
} from "../../core/question-core.ts";
import type { BilingualExcerptDetails } from "../../core/paper-excerpt.ts";
import { invalidInputResult, questionResult, runWithAbortGuard, serverExecute } from "../tool-execute.ts";
import { filterEnabledTools } from "../../core/pending.ts";
import { isMineruPdfPath } from "../../core/mineru.ts";
import { resolveMineruArchiveArtifacts } from "../subagents/mineru.ts";
import {
	readPaperFigureIndex,
	waitForPageCalibration,
	type PaperFigureTarget,
} from "../subagents/paper-figures.ts";
import { resolveSourcePath } from "./fs-shared.ts";
import {
	loadPaperDocument,
	type PaperDocumentIndex,
	type PaperIndexedSection,
	type PaperParagraph,
} from "./paper-document.ts";
import { findTool } from "./find.ts";
import { grepTool } from "./grep.ts";
import { lsTool } from "./ls.ts";
import { getHeadless } from "../subagents/headless.ts";
import { processImage } from "../image-processing/index.ts";
import { createReadTool, readTool, type ReadModel } from "./read.ts";
import { healToolRecord } from "./heal.ts";
import { jobTools, type JobToolContext } from "./jobs.ts";
import {
	askUserQuestionTool,
	explainDescription,
	prepareQuestionArguments,
	quizDescription,
	quizMechanics,
	withoutMechanics,
} from "../tools.ts";
import { loadLearnerImage } from "./learner-image.ts";
import type { ShowImageDetails } from "../../core/contracts.ts";

export { loadPaperDocument, type PaperDocumentIndex, type PaperIndexedSection, type PaperParagraph };

export interface PaperToolContext {
	chatId: string;
	chatStore: Pick<ChatStore, "getChat" | "saveImageSnapshot" | "savePaperState"> &
		Partial<Pick<ChatStore, "updatePaperFigureIndex">>;
	jobStore: JobStore;
	spawn: JobToolContext["spawn"];
	searchAvailable?: JobToolContext["searchAvailable"];
}

const DEFAULT_MAX_CHARS = 12_000;
const HARD_MAX_CHARS = 24_000;
const FIGURE_CALIBRATION_WAIT_MS = 15_000;

function normalizeFsKey(filePath: string): string {
	const resolved = path.resolve(filePath);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const sessionVisualInspection = new Map<string, { imagePaths: Set<string>; pages: Set<number> }>();

function getSessionInspection(chatId: string): { imagePaths: Set<string>; pages: Set<number> } {
	let entry = sessionVisualInspection.get(chatId);
	if (!entry) {
		entry = { imagePaths: new Set<string>(), pages: new Set<number>() };
		sessionVisualInspection.set(chatId, entry);
	}
	return entry;
}

function figureTargetFor(ctx: PaperToolContext, artifacts: PaperArtifacts): PaperFigureTarget {
	const record = ctx.chatStore.getChat(ctx.chatId);
	return {
		chatId: ctx.chatId,
		artifacts,
		...(record?.settings ? { chatSettings: record.settings } : {}),
		chatStore: {
			getChat: (id) => ctx.chatStore.getChat(id),
			updatePaperFigureIndex: (id, index) => ctx.chatStore.updatePaperFigureIndex?.(id, index ?? null) ?? null,
		},
	};
}

function resolvePaperImageAbsolutePath(artifacts: PaperArtifacts, relPath: string): string {
	const cleaned = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
	const imagesDir = artifacts.imagesDir ? resolveSourcePath(artifacts.imagesDir) : undefined;
	const markdownDir = path.dirname(resolveSourcePath(artifacts.markdownPath));
	const candidate =
		imagesDir && cleaned.startsWith("images/")
			? path.join(imagesDir, cleaned.slice("images/".length))
			: path.isAbsolute(relPath)
				? relPath
				: path.resolve(markdownDir, cleaned);
	return resolveSourcePath(candidate);
}

interface ResolvedPaperFigureItem {
	item: PaperDocumentFigureItem;
	absPath: string;
	entry?: PaperFigureEntry;
}

function buildFusedFigureLookup(
	artifacts: PaperArtifacts,
	doc: PaperDocumentIndex,
	figureIndex: PaperFigureIndex | null,
) {
	const fused = fusePaperFiguresWithIndex(doc.figures, figureIndex, (rel) => rel);
	const byAbsPath = new Map<string, ResolvedPaperFigureItem>();
	const decorativeAbsPaths = new Set<string>();
	const allMainItems: ResolvedPaperFigureItem[] = [];

	const register = (item: PaperDocumentFigureItem, isDecorative: boolean) => {
		let absPath: string;
		try {
			absPath = resolvePaperImageAbsolutePath(artifacts, item.path);
		} catch {
			return;
		}
		const entry = figureIndex?.entries[item.path];
		const resolved: ResolvedPaperFigureItem = { item, absPath, ...(entry ? { entry } : {}) };
		byAbsPath.set(normalizeFsKey(absPath), resolved);
		if (isDecorative) {
			decorativeAbsPaths.add(normalizeFsKey(absPath));
		} else {
			allMainItems.push(resolved);
		}
	};

	for (const group of fused.figures) {
		for (const item of group.items) register(item, false);
	}
	for (const item of fused.ignoredFigures) {
		register(item, true);
	}

	return { byAbsPath, decorativeAbsPaths, allMainItems, fused };
}

function formatPaperFigureLine(resolved: ResolvedPaperFigureItem): string {
	const { item, absPath } = resolved;
	const label = item.label ?? (item.category === "unnumbered" ? "Unnumbered" : "Uncalibrated");
	const desc = item.summary || item.caption;
	const descPart = desc ? ` | "${desc}"` : "";
	return `[${label} | ${item.status} | id:${item.id}${descPart}] ${absPath}`;
}

function resolveNonDecorativeFigures(
	imgPaths: Iterable<string>,
	lookup: ReturnType<typeof buildFusedFigureLookup>,
	fallbackPage = 1,
): { figures: ResolvedPaperFigureItem[]; paths: string[] } {
	const figures: ResolvedPaperFigureItem[] = [];
	const paths: string[] = [];
	for (const imgPath of imgPaths) {
		const key = normalizeFsKey(imgPath);
		if (lookup.decorativeAbsPaths.has(key)) continue;
		paths.push(imgPath);
		const resolved = lookup.byAbsPath.get(key);
		if (resolved) {
			figures.push(resolved);
		} else {
			figures.push({
				absPath: imgPath,
				item: {
					id: "",
					page: fallbackPage,
					path: imgPath,
					assetUrl: imgPath,
					caption: "",
					summary: "",
					keys: [],
					category: "figure",
					status: "unverified",
					source: "heuristic",
				},
			});
		}
	}
	figures.sort((a, b) => comparePaperFigures(a.item, b.item));
	return { figures, paths };
}

function requireReadyPaperArtifacts(ctx: PaperToolContext): PaperArtifacts {
	const record = ctx.chatStore.getChat(ctx.chatId);
	if (!record || record.kind !== "paper" || !record.paper) {
		throw new Error("This session has no bound main paper.");
	}
	if (record.paper.status !== "ready" || !record.paper.artifacts) {
		throw new Error(`Main paper is not ready yet (status: ${record.paper.status}).`);
	}
	return record.paper.artifacts;
}

const paperOutlineInput = Type.Object({});

const paperReadInput = Type.Object({
	sectionId: Type.Optional(Type.String({ description: "Section id from paper_outline (e.g. 'sec-2')." })),
	pageStart: Type.Optional(Type.Integer({ minimum: 1, description: "1-based start page." })),
	pageEnd: Type.Optional(Type.Integer({ minimum: 1, description: "1-based end page (inclusive)." })),
	paragraphStart: Type.Optional(Type.Integer({ minimum: 1, description: "1-based start paragraph index (from pN)." })),
	paragraphEnd: Type.Optional(Type.Integer({ minimum: 1, description: "1-based end paragraph index (inclusive)." })),
	maxChars: Type.Optional(Type.Integer({ minimum: 500, maximum: HARD_MAX_CHARS, description: "Character cap per read (default 12000)." })),
});

const paperSearchInput = Type.Object({
	query: Type.String({ minLength: 1, description: "Case-insensitive keyword, symbol, or equation fragment to search in the main paper." }),
	maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 30, description: "Maximum matching paragraphs to return (default 10)." })),
});

const paperBilingualExcerptInput = Type.Object({
	paragraphStart: Type.Integer({ minimum: 1, description: "1-based start paragraph index (from paper_read / paper_outline pN)." }),
	paragraphEnd: Type.Integer({ minimum: 1, description: "1-based end paragraph index (inclusive)." }),
	translations: Type.Optional(
		Type.Array(Type.String(), {
			description: "Paragraph-aligned translations matching [paragraphStart..paragraphEnd] 1-to-1. Omit for same-language papers.",
		}),
	),
	sectionTitle: Type.Optional(Type.String({ description: "Optional section label; defaults to the MinerU section title." })),
});

const paperRenderPageInput = Type.Object({
	pages: Type.Array(Type.Integer({ minimum: 1 }), {
		minItems: 1,
		maxItems: 5,
		description: "1-based page numbers from the original PDF to render (1-5 pages per call).",
	}),
	dpi: Type.Optional(Type.Integer({ minimum: 72, maximum: 300, description: "Render DPI (default 150)." })),
});

const paperOutlineSectionInput = Type.Object({
	id: Type.String({ minLength: 1, description: "Stable section slug (e.g. 'abstract', '1-intro', '2-1-attention'). In section-threaded papers, 'overview' and 'synthesis' are reserved." }),
	title: Type.String({ minLength: 1, description: "Section title." }),
	depth: Type.Integer({ minimum: 1, maximum: 6, description: "1-based heading depth (1 = top-level section, 2 = subsection, etc.)." }),
	parentId: Type.Optional(Type.String({ description: "Optional parent section id in this outline." })),
	pageStart: Type.Optional(Type.Integer({ minimum: 1, description: "Optional 1-based start page." })),
	pageEnd: Type.Optional(Type.Integer({ minimum: 1, description: "Optional 1-based end page (inclusive)." })),
	source: Type.Optional(Type.Union([Type.Literal("body"), Type.Literal("appendix")], { description: "Whether this section is from the main body or pulled in from appendix." })),
});

const paperSetOutlineInput = Type.Object({
	sections: Type.Array(paperOutlineSectionInput, { minItems: 1, description: "Ordered hierarchical list of sections for the reading roadmap." }),
});

const paperAdvanceSectionInput = Type.Object({
	sectionId: Type.String({ minLength: 1, description: "Target section id from the persisted PaperOutline." }),
	action: Type.Optional(Type.Union([Type.Literal("enter"), Type.Literal("complete")], { description: "'enter' (default) sets this section as current; 'complete' marks it visited." })),
	summary: Type.Optional(Type.String({ description: "Optional 3-5 sentence concise learning digest (core claims, key symbols/equations, learner understanding/gaps) to persist inline when completing a section or finishing the overview." })),
});

const paperShowImageInput = Type.Object({
	path: Type.Optional(
		Type.String({ minLength: 1, description: "Path to the image file (from paper_outline / paper_read, or learner filesystem)" }),
	),
	figureId: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Canonical figure ID (e.g. 'fig_...') or figure label/key (e.g. 'Fig. 1d', 'fig:1d') from the Figure Index.",
		}),
	),
	caption: Type.Optional(Type.String({ description: "One short line shown under the image" })),
});

function resolveByFigureId(
	rawId: string,
	lookup: ReturnType<typeof buildFusedFigureLookup>,
): ResolvedPaperFigureItem | undefined {
	const trimmed = rawId.trim();
	const parsed = parseFigureReference(trimmed);
	const allItems = [...lookup.byAbsPath.values()];
	const matches = (item: PaperDocumentFigureItem): boolean => {
		if (item.id === trimmed) return true;
		if (item.primaryKey === trimmed || item.keys.includes(trimmed)) return true;
		if (parsed && (item.primaryKey === parsed.primaryKey || item.keys.includes(parsed.primaryKey))) return true;
		if (item.label && item.label.toLowerCase() === trimmed.toLowerCase()) return true;
		return false;
	};
	return allItems.find((r) => r.item.category !== "decorative" && matches(r.item)) ?? allItems.find((r) => matches(r.item));
}

function createPaperShowImageTool(
	ctx: PaperToolContext,
	model?: ReadModel,
): AgentTool<typeof paperShowImageInput> {
	return {
		name: "show_image",
		label: "show_image",
		description:
			"Show a paper figure or learner image file (jpg, png, gif, webp, bmp) in the lesson as-is, with an optional caption. " +
			"In paper mode, prefer passing a verified path or figureId/label from paper_outline or paper_read; mismatched figure labels or decorative images are blocked.",
		parameters: paperShowImageInput,
		execute: async (_toolCallId, rawInput, signal) => {
			const input = rawInput as { path?: string; figureId?: string; caption?: string };
			return runWithAbortGuard("show_image", async (toolSignal) => {
				const trimmedPath = input.path?.trim();
				const trimmedFigureId = input.figureId?.trim();
				if (!trimmedPath && !trimmedFigureId) {
					return { content: [{ type: "text", text: "Provide either `path` or `figureId`." }], isError: true, details: null };
				}

				const artifacts = requireReadyPaperArtifacts(ctx);
				const doc = await loadPaperDocument(artifacts);
				const target = figureTargetFor(ctx, artifacts);
				let figureIndex = await readPaperFigureIndex(target);
				let lookup = buildFusedFigureLookup(artifacts, doc, figureIndex);

				let resolvedAbsPath: string;
				let resolvedFigure: ResolvedPaperFigureItem | undefined;

				if (trimmedFigureId) {
					const matched = resolveByFigureId(trimmedFigureId, lookup);
					if (!matched) {
						return {
							content: [
								{
									type: "text",
									text: `No figure in the Figure Index matched "${trimmedFigureId}". Call paper_outline or paper_read to inspect available figures.`,
								},
							],
							isError: true,
							details: null,
						};
					}
					resolvedAbsPath = matched.absPath;
					resolvedFigure = matched;
				} else {
					try {
						resolvedAbsPath = resolvePaperImageAbsolutePath(artifacts, trimmedPath!);
					} catch {
						resolvedAbsPath = resolveSourcePath(trimmedPath!);
					}
					resolvedFigure = lookup.byAbsPath.get(normalizeFsKey(resolvedAbsPath));
				}

				const notes: string[] = [];
				if (resolvedFigure) {
					await waitForPageCalibration(target, doc, resolvedFigure.item.page, {
						signal: toolSignal,
						timeoutMs: FIGURE_CALIBRATION_WAIT_MS,
						startIfNeeded: false,
					});
					toolSignal.throwIfAborted();

					figureIndex = await readPaperFigureIndex(target);
					lookup = buildFusedFigureLookup(artifacts, doc, figureIndex);
					resolvedFigure = lookup.byAbsPath.get(normalizeFsKey(resolvedAbsPath)) ?? resolvedFigure;

					if (resolvedFigure.item.category === "decorative") {
						return {
							content: [
								{
									type: "text",
									text: `Blocked: "${resolvedFigure.item.path}" is classified as decorative (${resolvedFigure.item.summary || "journal logo or badge"}) and must not be shown as a paper figure.`,
								},
							],
							isError: true,
							details: null,
						};
					}

					const trimmedCaption = input.caption?.trim();
					if (trimmedCaption && resolvedFigure.item.status === "verified") {
						const claim = matchFigureClaim(trimmedCaption, resolvedFigure.item);
						if (claim.kind === "conflict") {
							const correctMatch =
								lookup.allMainItems.find(
									(m) => m.item.status === "verified" && m.item.keys.includes(claim.primaryClaimedKey),
								) ?? lookup.allMainItems.find((m) => m.item.keys.includes(claim.primaryClaimedKey));
							const actualLabel =
								resolvedFigure.item.label ?? resolvedFigure.item.primaryKey ?? "another figure";
							const actualDesc = resolvedFigure.item.summary ? ` ("${resolvedFigure.item.summary}")` : "";
							const correction = correctMatch
								? ` Correct match for "${claim.primaryClaimedLabel}": ${formatPaperFigureLine(correctMatch)}. Re-call show_image with that path or figureId.`
								: ` No figure matching "${claim.primaryClaimedLabel}" was found in the Figure Index; check paper_outline or paper_read.`;
							return {
								content: [
									{
										type: "text",
										text: `Blocked: caption claims "${claim.primaryClaimedLabel}", but "${resolvedAbsPath}" is verified as ${actualLabel}${actualDesc}.${correction}`,
									},
								],
								isError: true,
								details: null,
							};
						}
						if (claim.kind === "parent_only") {
							const actualLabel = resolvedFigure.item.label ?? claim.actualLabel ?? "a single subpanel";
							notes.push(
								`Note: This image only shows ${actualLabel} (not the full ${trimmedCaption}). Explicitly state the specific subpanel (${actualLabel}) in your explanation.`,
							);
						}
					}

					if (resolvedFigure.item.status !== "verified") {
						const supportsVision = model ? model.input.includes("image") : false;
						if (supportsVision) {
							const inspected = getSessionInspection(ctx.chatId);
							const seenImage = inspected.imagePaths.has(normalizeFsKey(resolvedAbsPath));
							const seenPage = inspected.pages.has(resolvedFigure.item.page);
							if (!seenImage && !seenPage) {
								const renderHint = doc.hasPdf ? ` or \`paper_render_page\` (page ${resolvedFigure.item.page})` : "";
								return {
									content: [
										{
											type: "text",
											text: `Blocked: "${resolvedFigure.item.path}" (Page ${resolvedFigure.item.page}) has status "${resolvedFigure.item.status}" in the Figure Index. Inspect it first using \`read\` (${resolvedAbsPath})${renderHint} before calling \`show_image\`.`,
										},
									],
									isError: true,
									details: null,
								};
							}
						} else {
							const sourceRef = doc.hasPdf
								? `Page ${resolvedFigure.item.page} of the archived original PDF`
								: `the source paper (Page ${resolvedFigure.item.page})`;
							notes.push(
								`Note: This figure (Page ${resolvedFigure.item.page}) has status "${resolvedFigure.item.status}" and the current model cannot visually inspect images. Remind the learner to cross-check against ${sourceRef}.`,
							);
						}
					}
				}

				const image = await loadLearnerImage(resolvedAbsPath, toolSignal);
				ctx.chatStore.saveImageSnapshot(ctx.chatId, image.snapshotId, image);
				const trimmed = input.caption?.trim();
				const details: ShowImageDetails = {
					path: image.path,
					...(trimmed ? { caption: trimmed } : {}),
					mimeType: image.mimeType,
					snapshotId: image.snapshotId,
					width: image.width,
					height: image.height,
				};
				const confirm = `Shown to the learner: ${image.path} (${image.width}×${image.height}).`;
				return {
					content: [{ type: "text", text: notes.length > 0 ? `${confirm}\n${notes.join("\n")}` : confirm }],
					details,
				};
			}, signal);
		},
	};
}

function sectionIdProblem(ctx: Pick<PaperToolContext, "chatId" | "chatStore">, sectionId: string): string | null {
	const record = ctx.chatStore.getChat(ctx.chatId);
	const known = record?.paper?.outline?.sections.map((s) => s.id) ?? [];
	if (!known.includes(sectionId)) {
		return (
			`sectionId "${sectionId}" matches no section in this session's reading outline. ` +
			(known.length > 0
				? `Copy one of your paper_set_outline sectionIds exactly (${known.slice(0, 5).join(", ")}${known.length > 5 ? ", …" : ""}).`
				: "No reading outline exists yet — call paper_set_outline before posing understanding checks.")
		);
	}
	return null;
}

function paperQuestionToolFor<T extends typeof paperQuizInputObject | typeof paperExplainInputObject>(
	ctx: Pick<PaperToolContext, "chatId" | "chatStore">,
	spec: {
		name: "quiz" | "explain";
		description: string;
		parameters: T;
		inputProblems: (input: Parameters<AgentTool<T>["execute"]>[1]) => readonly string[];
	},
): AgentTool<T> {
	return {
		name: spec.name,
		label: spec.name,
		description: spec.description,
		parameters: spec.parameters,
		prepareArguments: prepareQuestionArguments,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const problems = [...spec.inputProblems(input)];
			const sectionProblem = sectionIdProblem(ctx, input.sectionId);
			if (sectionProblem) problems.push(sectionProblem);
			if (problems.length > 0) return invalidInputResult(spec.name, problems);
			return questionResult();
		},
	};
}

export function createPaperTools(
	ctx: PaperToolContext,
	enabled?: EnabledTools,
	model?: ReadModel,
): Record<string, AgentTool<any>> {
	const paper_outline: AgentTool<typeof paperOutlineInput> = {
		name: "paper_outline",
		label: "paper_outline",
		description:
			"Inspect the main paper's title, page count, total paragraph count (p1..pN), extracted section headings with page/paragraph ranges, " +
			"extracted image paths (for show_image), and whether original PDF page rendering is available.",
		parameters: paperOutlineInput,
		executionMode: "sequential",
		execute: serverExecute("paper_outline", paperOutlineInput, async () => {
			const artifacts = requireReadyPaperArtifacts(ctx);
			const doc = await loadPaperDocument(artifacts);
			const figureIndex = await readPaperFigureIndex(figureTargetFor(ctx, artifacts));
			const lookup = buildFusedFigureLookup(artifacts, doc, figureIndex);
			const lines = [
				`Title: ${doc.title}`,
				`Pages: ${doc.pageCount}`,
				`Paragraphs: p1..p${doc.paragraphs.length}`,
				`Original PDF visual check available: ${doc.hasPdf ? "yes" : "no"}`,
				...(doc.imagesDir ? [`Images dir: ${doc.imagesDir}`] : []),
				"",
				"Sections:",
			];
			if (doc.sections.length === 0) {
				lines.push("(No markdown headings detected; read by pageStart/pageEnd or paragraphStart/paragraphEnd.)");
			} else {
				for (const sec of doc.sections) {
					const indent = "  ".repeat(Math.max(0, sec.depth - 1));
					const { figures: sectionFigures } = resolveNonDecorativeFigures(sec.images, lookup, sec.pageStart);
					lines.push(
						`${indent}- [${sec.id}] ${sec.title} (pp. ${sec.pageStart}-${sec.pageEnd}, p${sec.paragraphStart}..p${sec.paragraphEnd})`,
					);
					for (const fig of sectionFigures) {
						lines.push(`${indent}  - Figure: ${formatPaperFigureLine(fig)}`);
					}
				}
			}
			return { text: lines.join("\n"), details: { title: doc.title, pageCount: doc.pageCount, sectionCount: doc.sections.length } };
		}),
	};

	const paper_read: AgentTool<typeof paperReadInput> = {
		name: "paper_read",
		label: "paper_read",
		description:
			"Read verbatim MinerU Markdown paragraphs from the main paper by sectionId, pageStart/pageEnd, or paragraphStart/paragraphEnd. " +
			"Returns exact text with [pN | Page M] anchors and image paths suitable for show_image.",
		parameters: paperReadInput,
		executionMode: "sequential",
		execute: serverExecute("paper_read", paperReadInput, async (input, { signal }) => {
			const artifacts = requireReadyPaperArtifacts(ctx);
			const doc = await loadPaperDocument(artifacts);
			let selected = doc.paragraphs;
			if (input.sectionId) {
				const sec = doc.sections.find((s) => s.id === input.sectionId);
				if (!sec) {
					return { text: `Unknown sectionId "${input.sectionId}". Call paper_outline to list valid sectionIds.`, isError: true, details: null };
				}
				selected = selected.filter((p) => p.index >= sec.paragraphStart && p.index <= sec.paragraphEnd);
			}
			if (input.pageStart !== undefined || input.pageEnd !== undefined) {
				const start = input.pageStart ?? 1;
				const end = input.pageEnd ?? doc.pageCount;
				selected = selected.filter((p) => p.page >= start && p.page <= end);
			}
			if (input.paragraphStart !== undefined || input.paragraphEnd !== undefined) {
				const start = input.paragraphStart ?? 1;
				const end = input.paragraphEnd ?? doc.paragraphs.length;
				selected = selected.filter((p) => p.index >= start && p.index <= end);
			}
			if (selected.length === 0) {
				return { text: "No paragraphs matched the requested range.", details: { count: 0 } };
			}

			const cap = Math.min(input.maxChars ?? DEFAULT_MAX_CHARS, HARD_MAX_CHARS);
			const chunks: string[] = [];
			const images = new Set<string>();
			const imagePages = new Set<number>();
			let usedChars = 0;
			let lastIncluded = selected[0]!.index - 1;
			let truncated = false;

			for (const p of selected) {
				const formatted = `[${p.id} | Page ${p.page}]\n${p.text}`;
				if (chunks.length > 0 && usedChars + formatted.length + 2 > cap) {
					truncated = true;
					break;
				}
				chunks.push(formatted);
				usedChars += formatted.length + 2;
				lastIncluded = p.index;
				if (p.images.length > 0) {
					imagePages.add(p.page);
					for (const img of p.images) images.add(img);
				}
			}

			const target = figureTargetFor(ctx, artifacts);
			for (const page of imagePages) {
				signal?.throwIfAborted();
				await waitForPageCalibration(target, doc, page, {
					signal,
					timeoutMs: FIGURE_CALIBRATION_WAIT_MS,
					startIfNeeded: false,
				});
				signal?.throwIfAborted();
			}

			const figureIndex = await readPaperFigureIndex(target);
			const lookup = buildFusedFigureLookup(artifacts, doc, figureIndex);
			const { figures: nonDecorativeFigures, paths: nonDecorativePaths } = resolveNonDecorativeFigures(images, lookup);

			const footer: string[] = [];
			if (nonDecorativeFigures.length > 0) {
				footer.push(
					`Figures in this range (pass path or figureId to show_image):\n${nonDecorativeFigures
						.map((f) => `  - ${formatPaperFigureLine(f)}`)
						.join("\n")}`,
				);
			}
			if (truncated) {
				footer.push(`Truncated at p${lastIncluded}; call paper_read with paragraphStart=${lastIncluded + 1} to continue.`);
			}

			const text = footer.length > 0 ? `${chunks.join("\n\n")}\n\n---\n${footer.join("\n")}` : chunks.join("\n\n");
			return {
				text,
				details: {
					firstParagraph: selected[0]!.index,
					lastParagraph: lastIncluded,
					truncated,
					images: nonDecorativePaths,
				},
			};
		}),
	};

	const paper_search: AgentTool<typeof paperSearchInput> = {
		name: "paper_search",
		label: "paper_search",
		description: "Search within the main paper's MinerU Markdown for a keyword, symbol, or formula fragment.",
		parameters: paperSearchInput,
		executionMode: "sequential",
		execute: serverExecute("paper_search", paperSearchInput, async ({ query, maxResults }) => {
			const artifacts = requireReadyPaperArtifacts(ctx);
			const doc = await loadPaperDocument(artifacts);
			const needle = query.trim().toLowerCase();
			if (!needle) {
				return { text: "Query must not be empty.", isError: true, details: null };
			}
			const limit = maxResults ?? 10;
			const hits = doc.paragraphs.filter((p) => p.text.toLowerCase().includes(needle)).slice(0, limit);
			if (hits.length === 0) {
				return { text: `No matches found for "${query}".`, details: { hits: 0 } };
			}
			const lines = hits.map((p) => {
				const sec = p.sectionTitle ? ` | ${p.sectionTitle}` : "";
				const preview = p.text.replace(/\s+/g, " ").slice(0, 260);
				return `[${p.id} | Page ${p.page}${sec}] ${preview}`;
			});
			return { text: lines.join("\n\n"), details: { hits: hits.length } };
		}),
	};

	const paper_bilingual_excerpt: AgentTool<typeof paperBilingualExcerptInput> = {
		name: "paper_bilingual_excerpt",
		label: "paper_bilingual_excerpt",
		description:
			"Present a verbatim excerpt card from the main paper before explaining a section or logical block. " +
			"Specify paragraphStart..paragraphEnd and aligned translations (omit translations for same-language papers). " +
			"Original text is sliced directly from disk MinerU Markdown so formulas, tables, and citations are 100% verbatim.",
		parameters: paperBilingualExcerptInput,
		executionMode: "sequential",
		execute: async (_toolCallId, rawInput, signal) => {
			const input = rawInput as {
				paragraphStart: number;
				paragraphEnd: number;
				translations?: string[];
				sectionTitle?: string;
			};
			return runWithAbortGuard("paper_bilingual_excerpt", async () => {
				const artifacts = requireReadyPaperArtifacts(ctx);
				const doc = await loadPaperDocument(artifacts);
				if (doc.paragraphs.length === 0) {
					return {
						content: [{ type: "text", text: "The main paper has no paragraphs to excerpt." }],
						isError: true,
						details: null,
					};
				}
				if (input.paragraphStart > input.paragraphEnd) {
					return {
						content: [
							{
								type: "text",
								text: `Invalid paragraph range: paragraphStart (${input.paragraphStart}) must be <= paragraphEnd (${input.paragraphEnd}).`,
							},
						],
						isError: true,
						details: null,
					};
				}
				if (input.paragraphStart < 1 || input.paragraphEnd > doc.paragraphs.length) {
					return {
						content: [
							{
								type: "text",
								text: `Paragraph range p${input.paragraphStart}..p${input.paragraphEnd} is out of bounds (valid range: p1..p${doc.paragraphs.length}).`,
							},
						],
						isError: true,
						details: null,
					};
				}
				const selected = doc.paragraphs.slice(input.paragraphStart - 1, input.paragraphEnd);
				const hasTranslations = input.translations !== undefined;
				if (hasTranslations && input.translations!.length !== selected.length) {
					return {
						content: [
							{
								type: "text",
								text:
									`Translation count (${input.translations!.length}) does not match paragraph count (${selected.length}) ` +
									`for p${input.paragraphStart}..p${input.paragraphEnd}. Provide exactly ${selected.length} aligned translations, ` +
									`or omit translations for same-language papers.`,
							},
						],
						isError: true,
						details: null,
					};
				}
				const sectionTitle =
					input.sectionTitle?.trim() ||
					selected.find((p) => p.sectionTitle)?.sectionTitle ||
					undefined;
				const pageStart = selected[0]!.page;
				const pageEnd = selected[selected.length - 1]!.page;
				const details: BilingualExcerptDetails = {
					paragraphStart: input.paragraphStart,
					paragraphEnd: input.paragraphEnd,
					pageStart,
					pageEnd,
					...(sectionTitle ? { sectionTitle } : {}),
					bilingual: hasTranslations,
					items: selected.map((p, i) => ({
						id: p.id,
						page: p.page,
						original: p.text,
						...(hasTranslations ? { translation: input.translations![i]! } : {}),
					})),
				};
				const pageLabel = pageStart === pageEnd ? `p. ${pageStart}` : `pp. ${pageStart}-${pageEnd}`;
				const modeLabel = hasTranslations ? "bilingual" : "original-only";
				const confirmText = `Presented ${modeLabel} excerpt p${input.paragraphStart}..p${input.paragraphEnd} (${selected.length} paragraph(s), ${pageLabel}${sectionTitle ? `, ${sectionTitle}` : ""}). Proceed with 精读拆解 below without repeating the verbatim text.`;
				return {
					content: [{ type: "text", text: confirmText }],
					details,
				};
			}, signal);
		},
	};

	const record = ctx.chatStore.getChat(ctx.chatId);
	const hasPdf = Boolean(record?.paper?.artifacts?.pdfPath);
	const supportsVision = model ? model.input.includes("image") : false;
	const paper_render_page: AgentTool<typeof paperRenderPageInput> | undefined =
		hasPdf && supportsVision
			? {
					name: "paper_render_page",
					label: "paper_render_page",
					description:
						"Render original PDF pages as images for visual inspection when MinerU formulas, dense tables, or multi-column figures look garbled or need layout verification.",
					parameters: paperRenderPageInput,
					executionMode: "sequential",
					execute: async (_toolCallId, rawInput, signal) => {
						const input = rawInput as { pages: number[]; dpi?: number };
						return runWithAbortGuard("paper_render_page", async (toolSignal) => {
							const artifacts = requireReadyPaperArtifacts(ctx);
							if (!artifacts.pdfPath) {
								return {
									content: [{ type: "text", text: "No original PDF is bound to this paper session." }],
									isError: true,
									details: null,
								};
							}
							let targetPdfPath = artifacts.pdfPath;
							if (artifacts.cacheKey) {
								const archive = await resolveMineruArchiveArtifacts(artifacts.cacheKey).catch(() => null);
								if (archive?.originalPath && isMineruPdfPath(archive.originalPath)) {
									targetPdfPath = archive.originalPath;
								}
							}
							const resolvedPdf = resolveSourcePath(targetPdfPath);
							const dpi = input.dpi ?? 150;
							const wanted = [...new Set(input.pages)].slice(0, 5);
							if (typeof artifacts.pageCount === "number" && wanted.some((p) => p > artifacts.pageCount!)) {
								return {
									content: [
										{
											type: "text",
											text: `Requested page(s) ${wanted.join(", ")} exceed PDF page count (${artifacts.pageCount}). Valid pages: 1..${artifacts.pageCount}.`,
										},
									],
									isError: true,
									details: null,
								};
							}
							const rendered = await getHeadless().renderPdfPages(resolvedPdf, wanted, { dpi });
							toolSignal.throwIfAborted();
							if (rendered.length === 0) {
								return {
									content: [{ type: "text", text: "No PDF pages could be rendered for the requested page numbers." }],
									isError: true,
									details: null,
								};
							}
							const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
							const notes: string[] = [];
							for (const page of rendered) {
								const processed = await processImage(page.png, "image/png", {
									resizeOptions: model?.inputLimits?.images?.resize,
								});
								toolSignal.throwIfAborted();
								if (processed.ok) {
									images.push({ type: "image", data: processed.data, mimeType: processed.mimeType });
									getSessionInspection(ctx.chatId).pages.add(page.page);
									if (processed.hints.length > 0) notes.push(`Page ${page.page}: ${processed.hints.join("; ")}`);
								} else {
									notes.push(`Page ${page.page}: ${processed.message}`);
								}
							}
							const summary = [
								`Rendered PDF page(s) ${rendered.map((r) => r.page).join(", ")} at ${dpi} DPI for visual verification.`,
								...notes,
							].join("\n");
							return {
								content: [{ type: "text", text: summary }, ...images],
								details: {
									pages: rendered.map((r) => r.page),
									dpi,
									imageCount: images.length,
								},
							};
						}, signal);
					},
				}
			: undefined;

	const paper_set_outline: AgentTool<typeof paperSetOutlineInput> = {
		name: "paper_set_outline",
		label: "paper_set_outline",
		description:
			"Create or revise the session's hierarchical reading roadmap (PaperOutline). " +
			"Use on the opening turn (even when headings are unnumbered or irregular) and re-call mid-session whenever revising sections or pulling in an appendix section.",
		parameters: paperSetOutlineInput,
		executionMode: "sequential",
		execute: serverExecute("paper_set_outline", paperSetOutlineInput, async ({ sections }) => {
			const record = ctx.chatStore.getChat(ctx.chatId);
			if (!record || record.kind !== "paper" || !record.paper) {
				return { text: "This session has no bound main paper.", isError: true, details: null };
			}
			try {
				const outline = createPaperOutline(sections as PaperOutlineSection[], record.paper.outline?.version ?? 0);
				if (isPaperSectionThreadsEnabled(record.paper)) {
					const reserved = outline.sections.find((section) => section.id === PAPER_OVERVIEW_SECTION_ID || section.id === PAPER_SYNTHESIS_SECTION_ID);
					if (reserved) throw new PaperOutlineError(`Section id "${reserved.id}" is reserved for a fixed paper section. Choose another id.`);
				}
				const nextPaper = isPaperSectionThreadsEnabled(record.paper)
					? {
							...record.paper,
							outline,
							sections: reconcilePaperSectionThreads(
								record.paper.sections,
								outline,
								record.paper.outline,
							),
						}
					: { ...record.paper, outline };
				ctx.chatStore.savePaperState(ctx.chatId, nextPaper);
				return {
					text: JSON.stringify({
						ok: true,
						version: outline.version,
						sectionIds: outline.sections.map((s) => s.id),
					}),
					details: { ok: true, outline },
				};
			} catch (err) {
				if (err instanceof PaperOutlineError) {
					return { text: err.message, isError: true, details: null };
				}
				throw err;
			}
		}),
	};

	const paper_advance_section: AgentTool<typeof paperAdvanceSectionInput> = {
		name: "paper_advance_section",
		label: "paper_advance_section",
		description:
			"Explicitly record reading progress by entering or completing a section in the persisted PaperOutline. " +
			"Call when starting a section (action='enter'), jumping/re-reading a section, or finishing a section (action='complete', optionally passing a 3-5 sentence `summary` digest).",
		parameters: paperAdvanceSectionInput,
		executionMode: "sequential",
		execute: serverExecute("paper_advance_section", paperAdvanceSectionInput, async ({ sectionId, action, summary }) => {
			const record = ctx.chatStore.getChat(ctx.chatId);
			if (!record || record.kind !== "paper" || !record.paper) {
				return { text: "This session has no bound main paper.", isError: true, details: null };
			}
			const normalizedAction = action ?? "enter";
			const trimmedSummary = typeof summary === "string" ? summary.trim() : "";
			const persistDigestIfNeeded = (title: string, meta?: { pageStart?: number; pageEnd?: number; source?: "body" | "appendix" }) => {
				if (!trimmedSummary || !isPaperSectionThreadsEnabled(record.paper)) return false;
				const now = new Date().toISOString();
				const existingSections = record.paper!.sections ?? {};
				const existing = existingSections[sectionId];
				ctx.chatStore.savePaperState(ctx.chatId, {
					...record.paper!,
					sections: {
						...existingSections,
						[sectionId]: {
							sectionId,
							messages: existing?.messages ?? [],
							updatedAt: now,
							...(existing?.title ?? title ? { title: existing?.title ?? title } : {}),
							...(existing?.pageStart !== undefined ? { pageStart: existing.pageStart } : meta?.pageStart !== undefined ? { pageStart: meta.pageStart } : {}),
							...(existing?.pageEnd !== undefined ? { pageEnd: existing.pageEnd } : meta?.pageEnd !== undefined ? { pageEnd: meta.pageEnd } : {}),
							...(existing?.source ? { source: existing.source } : meta?.source ? { source: meta.source } : {}),
							...(existing?.archived ? { archived: true } : {}),
							digest: {
								text: trimmedSummary,
								source: "complete",
								updatedAt: now,
							},
						},
					},
				});
				return true;
			};

			if (
				isPaperSectionThreadsEnabled(record.paper) &&
				(sectionId === PAPER_OVERVIEW_SECTION_ID || sectionId === PAPER_SYNTHESIS_SECTION_ID)
			) {
				const title = sectionId === PAPER_OVERVIEW_SECTION_ID ? "全篇鸟瞰" : "收尾复盘";
				const summarySaved = persistDigestIfNeeded(title);
				return {
					text: JSON.stringify({ ok: true, sectionId, action: normalizedAction, title, ...(summarySaved ? { summarySaved: true } : {}) }),
					details: { ok: true, sectionId, action: normalizedAction, title, ...(summarySaved ? { summarySaved: true } : {}) },
				};
			}
			const outline = record.paper.outline;
			if (!outline || outline.sections.length === 0) {
				return { text: "No PaperOutline has been set yet. Call paper_set_outline first.", isError: true, details: null };
			}
			const section = outline.sections.find((s) => s.id === sectionId);
			if (!section) {
				return {
					text: `Unknown sectionId "${sectionId}". Valid sectionIds: ${outline.sections.map((s) => s.id).join(", ")}`,
					isError: true,
					details: null,
				};
			}
			const summarySaved = persistDigestIfNeeded(section.title, {
				pageStart: section.pageStart,
				pageEnd: section.pageEnd,
				source: section.source,
			});
			return {
				text: JSON.stringify({ ok: true, sectionId: section.id, action: normalizedAction, title: section.title, ...(summarySaved ? { summarySaved: true } : {}) }),
				details: { ok: true, sectionId: section.id, action: normalizedAction, title: section.title, ...(summarySaved ? { summarySaved: true } : {}) },
			};
		}),
	};

	const { pdf: _omitPdf, ...paperJobTools } = jobTools({
		chatId: ctx.chatId,
		jobStore: ctx.jobStore,
		spawn: ctx.spawn,
		searchAvailable: ctx.searchAvailable,
	});

	const mechanics = quizMechanics(enabled);
	const quizzing: Record<string, AgentTool<any>> =
		mechanics === "free"
			? {
					explain: paperQuestionToolFor(ctx, {
						name: "explain",
						description: explainDescription("explain", false, "sectionId"),
						parameters: paperExplainInputObject,
						inputProblems: explainInputProblems,
					}),
				}
			: {
					quiz: paperQuestionToolFor(ctx, {
						name: "quiz",
						description: quizDescription({ name: "quiz", nodeId: false, types: true, positionField: "sectionId" }),
						parameters: paperQuizInputObject,
						inputProblems: quizInputProblems,
					}),
				};

	return healToolRecord(
		filterEnabledTools(
			{
				...quizzing,
				paper_outline,
				paper_read,
				paper_search,
				paper_bilingual_excerpt,
				...(paper_render_page ? { paper_render_page } : {}),
				paper_set_outline,
				paper_advance_section,
				ask_user_question: askUserQuestionTool,
				read: createReadTool(model, {
					onImageRead: (abs) => getSessionInspection(ctx.chatId).imagePaths.add(normalizeFsKey(abs)),
				}),
				ls: lsTool,
				find: findTool,
				grep: grepTool,
				show_image: createPaperShowImageTool(ctx, model),
				...paperJobTools,
			},
			withoutMechanics(enabled),
		),
	);
}

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { PaperArtifacts, PaperOutlineSection } from "../../core/contracts.ts";
import { createPaperOutline, PaperOutlineError } from "../../core/paper-outline.ts";
import type { EnabledTools } from "../../core/pending.ts";
import type { ChatStore, JobStore } from "../../core/ports.ts";
import type { MineruPageEntry } from "../subagents/mineru.ts";
import {
	explainInputProblems,
	paperExplainInputObject,
	paperQuizInputObject,
	quizInputProblems,
} from "../../core/question-core.ts";
import type { BilingualExcerptDetails } from "../../core/paper-excerpt.ts";
import { invalidInputResult, questionResult, runWithAbortGuard, serverExecute } from "../tool-execute.ts";
import { filterEnabledTools } from "../../core/pending.ts";
import { resolveSourcePath } from "./fs-shared.ts";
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
import { createShowImageTool } from "./show-image.ts";

export interface PaperToolContext {
	chatId: string;
	chatStore: Pick<ChatStore, "getChat" | "saveImageSnapshot" | "savePaperState">;
	jobStore: JobStore;
	spawn: JobToolContext["spawn"];
	searchAvailable?: JobToolContext["searchAvailable"];
}

export interface PaperParagraph {
	index: number;
	id: string;
	page: number;
	sectionId: string | null;
	sectionTitle: string | null;
	text: string;
	images: string[];
}

export interface PaperIndexedSection {
	id: string;
	title: string;
	depth: number;
	pageStart: number;
	pageEnd: number;
	paragraphStart: number;
	paragraphEnd: number;
	images: string[];
}

export interface PaperDocumentIndex {
	title: string;
	pageCount: number;
	paragraphs: PaperParagraph[];
	sections: PaperIndexedSection[];
	imagesDir?: string;
	hasPdf: boolean;
}

const IMAGE_REF_RE = /!\[[^\]]*\]\(([^)\s]+)\)|<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;
const PAGE_COMMENT_RE = /^<!--\s*(?:mineru-)?page\s*:?\s*(\d+)\s*-->$/i;
const DEFAULT_MAX_CHARS = 12_000;
const HARD_MAX_CHARS = 24_000;
const VIRTUAL_BLOCK_PARAGRAPHS = 10;

function extractRefs(text: string, imagesDir?: string, markdownDir?: string): string[] {
	const refs = new Set<string>();
	for (const match of text.matchAll(IMAGE_REF_RE)) {
		const raw = (match[1] ?? match[2] ?? "").trim();
		if (!raw || /^(?:https?:|data:)/i.test(raw)) continue;
		const cleaned = raw.replace(/^\.[\\/]/, "");
		let resolvedCandidate: string;
		if (imagesDir && cleaned.startsWith("images/")) {
			resolvedCandidate = path.join(imagesDir, cleaned.slice("images/".length));
		} else if (markdownDir && !path.isAbsolute(raw)) {
			resolvedCandidate = path.resolve(markdownDir, cleaned);
		} else if (imagesDir && !path.isAbsolute(raw)) {
			resolvedCandidate = path.join(imagesDir, cleaned);
		} else {
			resolvedCandidate = raw;
		}
		try {
			refs.add(resolveSourcePath(resolvedCandidate));
		} catch {
			// Skip or fail-closed on protected paths.
		}
	}
	return [...refs];
}

function splitByPageComments(markdown: string): Array<{ page: number; markdown: string }> | null {
	const lines = markdown.replace(/\r\n/g, "\n").split("\n");
	const entries: Array<{ page: number; lines: string[] }> = [];
	let currentPage: number | null = null;
	let currentLines: string[] = [];
	let foundMarker = false;

	for (const line of lines) {
		const m = PAGE_COMMENT_RE.exec(line.trim());
		if (m?.[1]) {
			foundMarker = true;
			if (currentPage !== null && currentLines.some((l) => l.trim().length > 0)) {
				entries.push({ page: currentPage, lines: currentLines });
			}
			currentPage = Number.parseInt(m[1], 10);
			currentLines = [];
			continue;
		}
		if (currentPage === null) currentPage = 1;
		currentLines.push(line);
	}
	if (!foundMarker) return null;
	if (currentPage !== null && currentLines.some((l) => l.trim().length > 0)) {
		entries.push({ page: currentPage, lines: currentLines });
	}
	return entries.map((e) => ({ page: e.page, markdown: e.lines.join("\n") }));
}

/** Split markdown into blank-line-separated blocks while keeping fenced code
 *  blocks and `$$...$$` display math blocks intact. */
function splitMarkdownBlocks(markdown: string): string[] {
	const lines = markdown.replace(/\r\n/g, "\n").split("\n");
	const blocks: string[] = [];
	let current: string[] = [];
	let inFence = false;
	let inMath = false;

	const flush = () => {
		const text = current.join("\n").trim();
		if (text.length > 0) blocks.push(text);
		current = [];
	};

	for (const line of lines) {
		const trimmed = line.trim();
		if (/^```/.test(trimmed)) {
			inFence = !inFence;
			current.push(line);
			continue;
		}
		if (!inFence && trimmed === "$$") {
			inMath = !inMath;
			current.push(line);
			continue;
		}
		if (!inFence && !inMath && trimmed === "") {
			flush();
			continue;
		}
		// Keep headings as their own blocks so section boundaries stay crisp.
		if (!inFence && !inMath && HEADING_RE.test(trimmed)) {
			flush();
			blocks.push(trimmed);
			continue;
		}
		current.push(line);
	}
	flush();
	return blocks;
}

export async function loadPaperDocument(artifacts: PaperArtifacts): Promise<PaperDocumentIndex> {
	const resolvedMd = resolveSourcePath(artifacts.markdownPath);
	const markdown = await fs.readFile(resolvedMd, "utf8");

	let pages: MineruPageEntry[] | null = null;
	if (artifacts.pagesJsonPath) {
		const resolvedPages = resolveSourcePath(artifacts.pagesJsonPath);
		const raw = JSON.parse(await fs.readFile(resolvedPages, "utf8")) as { pages?: MineruPageEntry[] };
		if (Array.isArray(raw?.pages) && raw.pages.length > 0) {
			pages = raw.pages;
		}
	}

	const pageEntries: Array<{ page: number; markdown: string }> = pages
		? pages.map((p) => ({ page: p.page, markdown: p.markdown }))
		: splitByPageComments(markdown) ?? [{ page: 1, markdown }];

	const markdownDir = path.dirname(resolvedMd);
	const paragraphs: PaperParagraph[] = [];
	const sections: PaperIndexedSection[] = [];
	let currentSection: PaperIndexedSection | null = null;
	let detectedTitle = artifacts.title?.trim() || "";

	for (const entry of pageEntries) {
		const blocks = splitMarkdownBlocks(entry.markdown);
		for (const block of blocks) {
			const pIndex = paragraphs.length + 1;
			const headingMatch = HEADING_RE.exec(block);
			if (headingMatch) {
				const depth = headingMatch[1]!.length;
				const title = headingMatch[2]!.trim();
				if (!detectedTitle && depth === 1) detectedTitle = title;
				if (currentSection) {
					currentSection.paragraphEnd = pIndex - 1;
				}
				currentSection = {
					id: `sec-${sections.length + 1}`,
					title,
					depth,
					pageStart: entry.page,
					pageEnd: entry.page,
					paragraphStart: pIndex,
					paragraphEnd: pIndex,
					images: [],
				};
				sections.push(currentSection);
			}
			const images = extractRefs(block, artifacts.imagesDir, markdownDir);
			if (currentSection) {
				currentSection.pageEnd = entry.page;
				currentSection.paragraphEnd = pIndex;
				for (const img of images) {
					if (!currentSection.images.includes(img)) currentSection.images.push(img);
				}
			}
			paragraphs.push({
				index: pIndex,
				id: `p${pIndex}`,
				page: entry.page,
				sectionId: currentSection?.id ?? null,
				sectionTitle: currentSection?.title ?? null,
				text: block,
				images,
			});
		}
	}

	if (sections.length === 0 && paragraphs.length > 0) {
		for (let start = 0; start < paragraphs.length; start += VIRTUAL_BLOCK_PARAGRAPHS) {
			const slice = paragraphs.slice(start, start + VIRTUAL_BLOCK_PARAGRAPHS);
			const first = slice[0]!;
			const last = slice[slice.length - 1]!;
			const secId = `sec-${sections.length + 1}`;
			const title = `Block ${sections.length + 1} (${first.id}..${last.id})`;
			const images = Array.from(new Set(slice.flatMap((p) => p.images)));
			for (const p of slice) {
				p.sectionId = secId;
				p.sectionTitle = title;
			}
			sections.push({
				id: secId,
				title,
				depth: 1,
				pageStart: first.page,
				pageEnd: last.page,
				paragraphStart: first.index,
				paragraphEnd: last.index,
				images,
			});
		}
	}

	return {
		title: detectedTitle || path.basename(artifacts.markdownPath, path.extname(artifacts.markdownPath)),
		pageCount: artifacts.pageCount ?? pageEntries.length,
		paragraphs,
		sections,
		imagesDir: artifacts.imagesDir,
		hasPdf: Boolean(artifacts.pdfPath),
	};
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
	id: Type.String({ minLength: 1, description: "Stable section slug (e.g. 'abstract', '1-intro', '2-1-attention')." }),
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
});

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

function paperQuizToolFor(ctx: Pick<PaperToolContext, "chatId" | "chatStore">): AgentTool<typeof paperQuizInputObject> {
	return {
		name: "quiz",
		label: "quiz",
		description: quizDescription({ name: "quiz", nodeId: false, types: true, positionField: "sectionId" }),
		parameters: paperQuizInputObject,
		prepareArguments: prepareQuestionArguments,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const problems = [...quizInputProblems(input)];
			const sectionProblem = sectionIdProblem(ctx, input.sectionId);
			if (sectionProblem) problems.push(sectionProblem);
			if (problems.length > 0) return invalidInputResult("quiz", problems);
			return questionResult();
		},
	};
}

function paperExplainToolFor(ctx: Pick<PaperToolContext, "chatId" | "chatStore">): AgentTool<typeof paperExplainInputObject> {
	return {
		name: "explain",
		label: "explain",
		description: explainDescription("explain", false, "sectionId"),
		parameters: paperExplainInputObject,
		prepareArguments: prepareQuestionArguments,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const problems = [...explainInputProblems(input)];
			const sectionProblem = sectionIdProblem(ctx, input.sectionId);
			if (sectionProblem) problems.push(sectionProblem);
			if (problems.length > 0) return invalidInputResult("explain", problems);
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
					const imgNote = sec.images.length > 0 ? ` | images: ${sec.images.join(", ")}` : "";
					lines.push(
						`${indent}- [${sec.id}] ${sec.title} (pp. ${sec.pageStart}-${sec.pageEnd}, p${sec.paragraphStart}..p${sec.paragraphEnd}${imgNote})`,
					);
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
		execute: serverExecute("paper_read", paperReadInput, async (input) => {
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
				for (const img of p.images) images.add(img);
			}

			const footer: string[] = [];
			if (images.size > 0) {
				footer.push(`Images in this range (pass to show_image): ${[...images].join(", ")}`);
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
					images: [...images],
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
							const resolvedPdf = resolveSourcePath(artifacts.pdfPath);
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
				ctx.chatStore.savePaperState(ctx.chatId, { ...record.paper, outline });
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
			"Call when starting a section (action='enter'), jumping/re-reading a section, or finishing a section (action='complete').",
		parameters: paperAdvanceSectionInput,
		executionMode: "sequential",
		execute: serverExecute("paper_advance_section", paperAdvanceSectionInput, async ({ sectionId, action }) => {
			const record = ctx.chatStore.getChat(ctx.chatId);
			if (!record || record.kind !== "paper" || !record.paper) {
				return { text: "This session has no bound main paper.", isError: true, details: null };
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
			const normalizedAction = action ?? "enter";
			return {
				text: JSON.stringify({ ok: true, sectionId: section.id, action: normalizedAction, title: section.title }),
				details: { ok: true, sectionId: section.id, action: normalizedAction, title: section.title },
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
		mechanics === "free" ? { explain: paperExplainToolFor(ctx) } : { quiz: paperQuizToolFor(ctx) };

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
				read: model ? createReadTool(model) : readTool,
				ls: lsTool,
				find: findTool,
				grep: grepTool,
				show_image: createShowImageTool(ctx),
				...paperJobTools,
			},
			withoutMechanics(enabled),
		),
	);
}

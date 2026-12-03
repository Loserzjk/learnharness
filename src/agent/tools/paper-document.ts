import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { PaperArtifacts } from "../../core/contracts.ts";
import { isMineruPdfPath, isValidMineruCacheKey } from "../../core/mineru.ts";
import { normalizeFigureRelativePath, stableFigureId } from "../../core/paper-figures.ts";
import { resolveMineruArchiveArtifacts, type MineruPageEntry } from "../subagents/mineru.ts";
import { resolveSourcePath } from "./fs-shared.ts";
import { readPaperLayoutIndex } from "./paper-layout.ts";
import { regionsForLayoutBlock, type PaperLayoutBlock, type PaperLayoutIndex, type PaperLayoutPage, type PaperParagraphSnapshotPage, type PaperRegion } from "../../core/paper-layout.ts";

export interface PaperParagraph {
	index: number;
	id: string;
	page: number;
	sectionId: string | null;
	sectionTitle: string | null;
	text: string;
	images: string[];
	regions?: PaperRegion[];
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

export interface PaperDocumentFigure {
	id: string;
	page: number;
	path: string;
	caption: string;
	label?: string;
	paragraphId: string;
	regions?: PaperRegion[];
}

export interface PaperFigurePageGroup {
	page: number;
	items: PaperDocumentFigure[];
}

export interface PaperDocumentIndex {
	title: string;
	pageCount: number;
	paragraphs: PaperParagraph[];
	sections: PaperIndexedSection[];
	figures: PaperFigurePageGroup[];
	imagesDir?: string;
	hasPdf: boolean;
	hasLayoutIndex?: boolean;
	layoutPages?: PaperLayoutPage[];
}

export const MARKDOWN_IMAGE_REF_RE = /!\[([^\]]*)\]\(([^)\s]+)\)|<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;
const HEADING_RE = /^(?:<a\b[^>]*>\s*<\/a>\s*)*(#{1,6})\s+(.+?)\s*$/i;
const PAGE_COMMENT_RE = /^<!--\s*(?:mineru-)?page\s*:?\s*(\d+)\s*-->$/i;
const CAPTION_LINE_RE =
	/^(?:\*{1,2}|_{1,2})?\s*(?:(?:Extended\s+Data|Supplementary)\s+)?(?:Fig(?:ure)?\.?\s*\d+[a-zA-Z]?|Table\s*\d+|图\s*\d+[a-zA-Z]?|表\s*\d+)\b/i;
const CAPTION_LABEL_RE =
	/^((?:(?:Extended\s+Data|Supplementary)\s+)?(?:Fig(?:ure)?\.?\s*\d+[a-zA-Z]?|Table\s*\d+|图\s*\d+[a-zA-Z]?|表\s*\d+))/i;
const VIRTUAL_BLOCK_PARAGRAPHS = 10;

function isRemoteOrDataUri(ref: string): boolean {
	return /^(?:https?:|data:)/i.test(ref);
}

/** Resolve local image references in Markdown/HTML against `imagesDir` or `markdownDir`. */
export function resolveMarkdownImageCandidates(
	markdown: string,
	opts: { markdownDir?: string; imagesDir?: string },
): string[] {
	const candidates: string[] = [];
	for (const match of markdown.matchAll(MARKDOWN_IMAGE_REF_RE)) {
		const raw = (match[2] ?? match[3] ?? "").trim();
		if (!raw || isRemoteOrDataUri(raw)) continue;
		const cleaned = raw.replace(/^\.[\\/]/, "");
		if (opts.imagesDir && cleaned.startsWith("images/")) {
			candidates.push(path.join(opts.imagesDir, cleaned.slice("images/".length)));
		} else if (opts.markdownDir && !path.isAbsolute(raw)) {
			candidates.push(path.resolve(opts.markdownDir, cleaned));
		} else if (opts.imagesDir && !path.isAbsolute(raw)) {
			candidates.push(path.join(opts.imagesDir, cleaned));
		} else {
			candidates.push(raw);
		}
	}
	return candidates;
}

function cleanCaptionText(raw: string): string {
	const stripped = raw
		.replace(/!\[[^\]]*\]\([^)]+\)/g, "")
		.replace(/<img\b[^>]*>/gi, "")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/__([^_]+)__/g, "$1")
		.replace(/\*([^*]+)\*/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
	return stripped.length > 280 ? `${stripped.slice(0, 277)}...` : stripped;
}

function isImageOnlyBlock(text: string): boolean {
	const withoutImages = text
		.replace(/!\[[^\]]*\]\([^)]+\)/g, "")
		.replace(/<img\b[^>]*>/gi, "")
		.trim();
	return withoutImages.length === 0;
}

function findHeuristicCaption(paragraphs: PaperParagraph[], index: number, altText: string): string {
	const current = paragraphs[index]!;
	const inlineText = cleanCaptionText(current.text);
	if (inlineText.length > 0 && CAPTION_LINE_RE.test(inlineText)) {
		return inlineText;
	}

	// Scan forward across consecutive image-only blocks (handles multi-subfigure shared captions)
	for (let j = index + 1; j < paragraphs.length && j <= index + 8; j++) {
		const candidate = paragraphs[j]!;
		if (HEADING_RE.test(candidate.text.trim())) break;
		if (isImageOnlyBlock(candidate.text)) continue;
		const cleaned = cleanCaptionText(candidate.text);
		if (CAPTION_LINE_RE.test(cleaned)) return cleaned;
		break;
	}

	// Scan backward across consecutive image-only blocks (caption-before-figure layout)
	for (let j = index - 1; j >= 0 && j >= index - 8; j--) {
		const candidate = paragraphs[j]!;
		if (HEADING_RE.test(candidate.text.trim())) break;
		if (isImageOnlyBlock(candidate.text)) continue;
		const cleaned = cleanCaptionText(candidate.text);
		if (CAPTION_LINE_RE.test(cleaned)) return cleaned;
		break;
	}

	if (altText.trim().length > 0) return altText.trim();
	if (inlineText.length > 0) return inlineText;
	return "";
}

function findCaptionRegions(paragraphs: PaperParagraph[], index: number, caption: string): PaperRegion[] {
	for (const direction of [1, -1]) {
		for (let offset = 1; offset <= 8; offset++) {
			const candidate = paragraphs[index + offset * direction];
			if (!candidate || candidate.page !== paragraphs[index]!.page || HEADING_RE.test(candidate.text.trim())) break;
			if (isImageOnlyBlock(candidate.text)) continue;
			if (cleanCaptionText(candidate.text) === caption) return candidate.regions ?? [];
			break;
		}
	}
	return [];
}

function buildFigureCatalog(
	paragraphs: PaperParagraph[],
	opts: { markdownDir: string; imagesDir?: string },
): PaperFigurePageGroup[] {
	const seenPaths = new Set<string>();
	const byPage = new Map<number, PaperDocumentFigure[]>();

	for (let i = 0; i < paragraphs.length; i++) {
		const p = paragraphs[i]!;
		for (const match of p.text.matchAll(MARKDOWN_IMAGE_REF_RE)) {
			const alt = (match[1] ?? "").trim();
			const raw = (match[2] ?? match[3] ?? "").trim();
			if (!raw || isRemoteOrDataUri(raw)) continue;
			const cleaned = raw.replace(/\\/g, "/").replace(/^\.\//, "");
			if (!cleaned || cleaned.split("/").includes("..")) continue;

			// Validate against resolveSourcePath guard
			const candidate =
				opts.imagesDir && cleaned.startsWith("images/")
					? path.join(opts.imagesDir, cleaned.slice("images/".length))
					: !path.isAbsolute(raw)
						? path.resolve(opts.markdownDir, cleaned)
						: raw;
			try {
				resolveSourcePath(candidate);
			} catch {
				continue;
			}

			const relPath = normalizeFigureRelativePath(
				opts.imagesDir && !cleaned.startsWith("images/") && !path.isAbsolute(cleaned)
					? `images/${cleaned}`
					: cleaned,
			);
			if (!relPath || seenPaths.has(relPath)) continue;
			seenPaths.add(relPath);

			const caption = findHeuristicCaption(paragraphs, i, alt) || path.basename(relPath);
			const labelMatch = CAPTION_LABEL_RE.exec(caption);
			const item: PaperDocumentFigure = {
				id: stableFigureId(relPath),
				page: p.page,
				path: relPath,
				caption,
				...(labelMatch?.[1] ? { label: labelMatch[1] } : {}),
				paragraphId: p.id,
				...(p.regions ? { regions: [...p.regions, ...findCaptionRegions(paragraphs, i, caption)] } : {}),
			};
			const list = byPage.get(p.page) ?? [];
			list.push(item);
			byPage.set(p.page, list);
		}
	}

	return Array.from(byPage.entries())
		.sort((a, b) => a[0] - b[0])
		.map(([page, items]) => ({ page, items }));
}

function extractRefs(text: string, imagesDir?: string, markdownDir?: string): string[] {
	const refs = new Set<string>();
	for (const candidate of resolveMarkdownImageCandidates(text, { markdownDir, imagesDir })) {
		try {
			refs.add(resolveSourcePath(candidate));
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

function isExistingFile(filePath: string): Promise<boolean> {
	return fs.stat(filePath).then((s) => s.isFile()).catch(() => false);
}

function isExistingDir(dirPath: string): Promise<boolean> {
	return fs.stat(dirPath).then((s) => s.isDirectory()).catch(() => false);
}

function alignmentText(text: string): string {
	return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function alignmentScore(text: string, target: string): number {
	if (!text || !target) return 0;
	if (text === target) return 1;
	const length = Math.max(text.length, target.length);
	if (Math.min(text.length, target.length) < 12) return 0;
	if (text.includes(target) || target.includes(text)) return Math.min(text.length, target.length) / length;
	// Bounded edit distance tolerates a few OCR substitutions while rejecting unrelated prose.
	if (Math.min(text.length, target.length) < 24) return 0;
	const limit = Math.floor(length * 0.12);
	if (Math.abs(text.length - target.length) > limit) return 0;
	let previous = Array.from({ length: target.length + 1 }, (_, i) => i);
	for (let i = 1; i <= text.length; i++) {
		const current = new Array<number>(target.length + 1).fill(limit + 1);
		current[0] = i;
		let minimum = current[0]!;
		for (let j = Math.max(1, i - limit); j <= Math.min(target.length, i + limit); j++) {
			current[j] = Math.min(current[j - 1]! + 1, previous[j]! + 1, previous[j - 1]! + (text[i - 1] === target[j - 1] ? 0 : 1));
			minimum = Math.min(minimum, current[j]!);
		}
		if (minimum > limit) return 0;
		previous = current;
	}
	const distance = previous[target.length]!;
	return distance <= limit ? 1 - distance / length : 0;
}

/** Only attach supported matches; unmatched legacy paragraphs keep honest text-layer fallback. */
function projectLegacyRegions(paragraphs: PaperParagraph[], layout: PaperLayoutIndex): void {
	const cursorByPage = new Map<number, number>();
	const consumedText = new Map<PaperLayoutBlock, number>();
	for (const paragraph of paragraphs) {
		const candidates = layout.blocks.filter(b => b.page >= paragraph.page);
		const target = alignmentText(paragraph.text);
		const cursor = cursorByPage.get(paragraph.page) ?? 0;
		let best: { start: number; end: number; score: number; consumed: number } | undefined;
		for (let start = cursor; start < candidates.length; start++) {
			if (candidates[start]!.page !== paragraph.page) break;
			let text = "";
			for (let end = start; end < candidates.length && end < start + 12; end++) {
				const block = candidates[end]!;
				const previous = candidates[end - 1];
				if (end > start && block.page !== previous?.page && (!block.continuesPrev || block.blockType !== previous?.blockType)) break;
				text += alignmentText(block.markdown).slice(consumedText.get(block) ?? 0);
				const imageMatch = end === start && paragraph.images.some(img => (block.images ?? []).some(rel => img.replace(/\\/g, "/").endsWith(`/${rel}`)));
				const offset = target ? text.indexOf(target) : -1;
				const contained = offset >= 0 && target.length >= 12;
				const score = imageMatch ? 0.99 : text === target ? 1 : contained ? 0.99 : alignmentScore(text, target);
				if (score >= 0.7 && (!best || score > best.score)) {
					best = { start, end, score, consumed: contained ? offset + target.length : text.length };
				}
				if (text.length > target.length * 2 + 100) break;
			}
		}
		if (best) {
			paragraph.regions = candidates.slice(best.start, best.end + 1).flatMap(regionsForLayoutBlock);
			let remaining = best.consumed;
			for (const block of candidates.slice(best.start, best.end + 1)) {
				const offset = consumedText.get(block) ?? 0;
				const consumed = Math.min(remaining, alignmentText(block.markdown).length - offset);
				consumedText.set(block, offset + consumed);
				remaining -= consumed;
			}
			// Keep only the unconsumed suffix available for another historical subparagraph.
			const last = candidates[best.end]!;
			cursorByPage.set(paragraph.page, best.end + (consumedText.get(last) === alignmentText(last.markdown).length ? 1 : 0));
		}
	}
}

/**
 * Relocate stale `PaperArtifacts` via `cacheKey` when any referenced artifact
 * path is missing on disk. Returns the original `artifacts` reference if all
 * paths exist or no valid archive can be resolved.
 */
export async function relocatePaperArtifactsIfStale(artifacts: PaperArtifacts): Promise<PaperArtifacts> {
	if (!artifacts.cacheKey || !isValidMineruCacheKey(artifacts.cacheKey)) return artifacts;
	const mdExists = await isExistingFile(artifacts.markdownPath);
	const pagesExists = !artifacts.pagesJsonPath || (await isExistingFile(artifacts.pagesJsonPath));
	const imagesExists = !artifacts.imagesDir || (await isExistingDir(artifacts.imagesDir));
	const pdfExists = !artifacts.pdfPath || (await isExistingFile(artifacts.pdfPath));
	if (mdExists && pagesExists && imagesExists && pdfExists) return artifacts;
	const archive = await resolveMineruArchiveArtifacts(artifacts.cacheKey);
	if (!archive) return artifacts;
	const archivedPdf =
		archive.originalPath && isMineruPdfPath(archive.originalPath) ? archive.originalPath : undefined;
	return {
		...artifacts,
		markdownPath: archive.markdownPath,
		pagesJsonPath: archive.pagesJsonPath,
		...(archive.imagesDir ? { imagesDir: archive.imagesDir } : {}),
		...(archivedPdf ? { pdfPath: archivedPdf } : {}),
		...(archive.meta.title && !artifacts.title ? { title: archive.meta.title } : {}),
	};
}

export async function loadPaperDocument(rawArtifacts: PaperArtifacts): Promise<PaperDocumentIndex> {
	const artifacts = await relocatePaperArtifactsIfStale(rawArtifacts);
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
	const layout = await readPaperLayoutIndex(markdownDir);
	const logicalBlocks: Array<{ page: number; markdown: string; regions?: PaperRegion[] }> = [];
	if (artifacts.paragraphSnapshot) {
		logicalBlocks.push(...artifacts.paragraphSnapshot);
	} else if (layout && artifacts.paragraphSource === "layout") {
		let previousType: string | undefined;
		for (const block of layout.blocks) {
			const previous = logicalBlocks.at(-1);
			if (block.continuesPrev && previous && previousType === block.blockType && ["paragraph", "reference", "list", "table", "code"].includes(block.blockType)) {
				previous.markdown += `${["paragraph", "reference"].includes(block.blockType) ? " " : "\n"}${block.markdown}`;
				previous.regions!.push(...regionsForLayoutBlock(block));
			} else {
				logicalBlocks.push({ page: block.page, markdown: block.markdown, regions: regionsForLayoutBlock(block) });
			}
			previousType = block.blockType;
		}
	} else {
		for (const entry of pageEntries) {
			for (const markdown of splitMarkdownBlocks(entry.markdown)) logicalBlocks.push({ page: entry.page, markdown });
		}
	}
	const paragraphs: PaperParagraph[] = [];
	const sections: PaperIndexedSection[] = [];
	let currentSection: PaperIndexedSection | null = null;
	let detectedTitle = artifacts.title?.trim() || "";

	for (const entry of logicalBlocks) {
		const block = entry.markdown;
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
			...(entry.regions ? { regions: entry.regions } : {}),
		});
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

	if (layout && (artifacts.paragraphSnapshot || artifacts.paragraphSource !== "layout")) projectLegacyRegions(paragraphs, layout);
	for (const section of sections) {
		section.pageEnd = Math.max(section.pageEnd, ...paragraphs.slice(section.paragraphStart - 1, section.paragraphEnd).flatMap(p => p.regions?.map(r => r.page) ?? [p.page]));
	}
	const figures = buildFigureCatalog(paragraphs, { markdownDir, imagesDir: artifacts.imagesDir });

	return {
		title: detectedTitle || path.basename(artifacts.markdownPath, path.extname(artifacts.markdownPath)),
		pageCount: artifacts.pageCount ?? pageEntries.length,
		paragraphs,
		sections,
		figures,
		imagesDir: artifacts.imagesDir,
		hasPdf: artifacts.pdfPath ? await isExistingFile(artifacts.pdfPath) : false,
		hasLayoutIndex: !!layout,
		...(layout ? { layoutPages: layout.pages } : {}),
	};
}

/** Freeze the currently exposed pN boundaries once, before replacing a shared archive. */
export async function capturePaperParagraphSnapshot(artifacts: PaperArtifacts): Promise<PaperParagraphSnapshotPage[]> {
	if (artifacts.paragraphSnapshot) return artifacts.paragraphSnapshot;
	const doc = await loadPaperDocument(artifacts);
	return doc.paragraphs.map(p => ({ page: p.page, markdown: p.text }));
}

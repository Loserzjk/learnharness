import { createTextSelector, findCitationText, type TextSelector } from "@/src/core";

/**
 * TUTOR TEXT SELECTION (2026-10-31; rules follow T3 Code's assistant text
 * selection, MIT): one source unit is one native tutor message — every
 * element carrying its `data-source-message-id`, in DOM order. The message
 * text is a stable model of what the learner sees: controls and hidden
 * nodes are skipped, block boundaries become one "\n", and a KaTeX formula
 * is one atomic chunk reading as its TeX source.
 */

export const SOURCE_ATTRIBUTE = "data-source-message-id";
export const PAPER_PARAGRAPH_ATTRIBUTE = "data-paper-paragraph-id";
export const PAPER_PDF_LAYER_SELECTOR = '[data-testid="paper-pdf-text-layer"][data-page-number]';

const EXCLUDED = "button, input, textarea, select, [role=button], [contenteditable], [hidden], [aria-hidden=true], [data-paper-paragraph-meta], script, style, template, noscript, svg";
const BLOCKS = new Set(["ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DD", "DIV", "DL", "DT", "FIGCAPTION", "FIGURE", "FOOTER", "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "TABLE", "TD", "TH", "TR", "UL"]);
const LEGACY_TEX = 'annotation[encoding="application/x-tex"]';

/** A run of the message text: a text node, or an atomic formula element. */
export interface TextChunk {
	node: Node;
	start: number;
	end: number;
	atomic?: boolean;
}
export type BoundaryPoint = { node: Node; offset: number };

function isFormula(element: Element): boolean {
	return element.classList.contains("katex");
}

function isBlock(element: Element): boolean {
	return BLOCKS.has(element.tagName) || element.classList.contains("katex-display");
}

function besideBlock(node: Node): boolean {
	const parent = node.parentElement;
	if (parent && /^(OL|UL|DL|TABLE|THEAD|TBODY|TFOOT|TR)$/.test(parent.tagName)) return true;
	const neighbours = [node.previousSibling, node.nextSibling];
	return neighbours.some((sibling) => sibling?.nodeType === 1 && isBlock(sibling as Element));
}

export function sourceElements(viewport: ParentNode, messageId: string): Element[] {
	return Array.from(viewport.querySelectorAll(`[${SOURCE_ATTRIBUTE}]`)).filter((element) => element.getAttribute(SOURCE_ATTRIBUTE) === messageId);
}

export function readSourceText(sources: readonly Element[]): { text: string; chunks: TextChunk[] } {
	let text = "";
	const chunks: TextChunk[] = [];
	let pendingBreak = false;
	const add = (node: Node, value: string, atomic?: boolean) => {
		if (!value) return;
		// One "\n" between content only — never leading, never doubled.
		if (pendingBreak && text.length > 0) text += "\n";
		pendingBreak = false;
		chunks.push({ node, start: text.length, end: text.length + value.length, ...(atomic ? { atomic } : {}) });
		text += value;
	};
	const walk = (node: Node) => {
		if (node.nodeType === 3) {
			// Markup indentation between blocks (e.g. "\n" between <li>s) is
			// not text the learner sees; the block boundary already counts.
			if (!/\S/.test((node as Text).data) && besideBlock(node)) return;
			add(node, (node as Text).data);
			return;
		}
		if (node.nodeType !== 1) return;
		const element = node as Element;
		if (isFormula(element)) {
			const tex = element.getAttribute("data-tex") ?? element.querySelector(LEGACY_TEX)?.textContent;
			if (tex) add(element, element.parentElement?.closest(".katex-display") ? `$$${tex}$$` : `$${tex}$`, true);
			return;
		}
		if (element.matches(EXCLUDED)) return;
		if (element.tagName === "BR") { pendingBreak = true; return; }
		const block = isBlock(element);
		if (block) pendingBreak = true;
		for (const child of Array.from(element.childNodes)) walk(child);
		if (block) pendingBreak = true;
	};
	for (const source of sources) {
		pendingBreak = true;
		walk(source);
	}
	return { text, chunks };
}

/** The raw text offset of a DOM boundary, or null when it is not in the
 *  message. A boundary inside a formula widens to the whole formula. */
function rawOffset(chunks: readonly TextChunk[], point: BoundaryPoint, side: "start" | "end"): number | null {
	for (const chunk of chunks) {
		if (chunk.atomic) {
			if (chunk.node === point.node || chunk.node.contains(point.node)) return side === "start" ? chunk.start : chunk.end;
		} else if (chunk.node === point.node) {
			return chunk.start + Math.min(Math.max(0, point.offset), chunk.end - chunk.start);
		}
	}
	return null;
}

/** The selector for a selection already tightened to text/formula boundaries. */
export function selectorFromBoundaries(text: string, chunks: readonly TextChunk[], start: BoundaryPoint, end: BoundaryPoint): TextSelector | null {
	const rawStart = rawOffset(chunks, start, "start");
	const rawEnd = rawOffset(chunks, end, "end");
	if (rawStart === null || rawEnd === null || rawEnd <= rawStart) return null;
	return createTextSelector(text, rawStart, rawEnd);
}

/** Normalised → raw offsets. Start: the last raw index at that normalised
 *  length (after a collapsed run); end: the first. */
export function rawRangeFor(text: string, selector: TextSelector): { start: number; end: number } | null {
	const found = findCitationText(text, selector);
	if (!found) return null;
	const lengths = [0];
	for (let i = 0; i < text.length; i++) {
		const collapsed = /\s/.test(text[i]!) && i > 0 && /\s/.test(text[i - 1]!);
		lengths.push(lengths[i]! + (collapsed ? 0 : 1));
	}
	const start = lengths.lastIndexOf(found.start);
	const end = lengths.indexOf(found.end);
	return start === -1 || end === -1 || end <= start ? null : { start, end };
}

/** The DOM point for a raw offset; separators resolve to the next (start)
 *  or previous (end) chunk. Atomic chunks resolve around their element. */
export function chunkPoint(chunks: readonly TextChunk[], offset: number, side: "start" | "end"): (BoundaryPoint & { atomic?: Node }) | null {
	if (side === "start") {
		const chunk = chunks.find((c) => offset < c.end);
		if (!chunk) return null;
		if (chunk.atomic) return { node: chunk.node, offset: 0, atomic: chunk.node };
		return { node: chunk.node, offset: Math.max(0, offset - chunk.start) };
	}
	const chunk = [...chunks].reverse().find((c) => offset > c.start);
	if (!chunk) return null;
	if (chunk.atomic) return { node: chunk.node, offset: 0, atomic: chunk.node };
	return { node: chunk.node, offset: Math.min(chunk.end - chunk.start, offset - chunk.start) };
}

// ─── browser-only: live selections and ranges ────────────────────────────────

export interface CapturedSelection {
	messageId: string;
	range: Range;
	selector: TextSelector;
	sourceType?: "transcript" | "paper";
	paragraphId?: string;
	paragraphIndex?: number;
	page?: number;
}

function selectableSlice(chunk: TextChunk, range: Range): boolean {
	if (!range.intersectsNode(chunk.node)) return false;
	const element = chunk.node.nodeType === 1 ? (chunk.node as Element) : chunk.node.parentElement;
	const view = element?.ownerDocument.defaultView;
	if (element && view && view.getComputedStyle(element).userSelect === "none") return false;
	if (chunk.atomic) return true;
	const length = chunk.end - chunk.start;
	const from = chunk.node === range.startContainer ? range.startOffset : 0;
	const to = chunk.node === range.endContainer ? range.endOffset : length;
	return to > from;
}

function captureFromSources(
	sources: readonly Element[],
	range: Range,
	extra: Omit<CapturedSelection, "range" | "selector">,
): CapturedSelection | null {
	const { text, chunks } = readSourceText(sources);
	const selected = chunks.filter((chunk) => selectableSlice(chunk, range));
	const first = selected[0];
	const last = selected.at(-1);
	if (!first || !last) return null;
	const start: BoundaryPoint = first.node === range.startContainer ? { node: first.node, offset: range.startOffset } : { node: first.node, offset: 0 };
	const end: BoundaryPoint = last.node === range.endContainer ? { node: last.node, offset: range.endOffset } : { node: last.node, offset: last.end - last.start };
	const selector = selectorFromBoundaries(text, chunks, start, end);
	if (!selector) return null;
	const tight = range.cloneRange();
	if (first.atomic) tight.setStartBefore(first.node); else tight.setStart(start.node, start.offset);
	if (last.atomic) tight.setEndAfter(last.node); else tight.setEnd(end.node, end.offset);
	return { ...extra, range: tight, selector };
}

function findSourceNode(viewport: Element, range: Range, selector: string): Element | null {
	const startElement = range.startContainer.nodeType === 1 ? (range.startContainer as Element) : range.startContainer.parentElement;
	let source = startElement?.closest(selector) ?? null;
	if (!source) {
		source = Array.from(viewport.querySelectorAll(selector)).find((element) => range.intersectsNode(element)) ?? null;
	}
	return source && viewport.contains(source) ? source : null;
}

function positiveIntAttr(element: Element, attr: string): number | undefined {
	const raw = element.getAttribute(attr);
	if (!raw) return undefined;
	const n = Number(raw);
	return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

export function captureSelection(viewport: Element, selection: Selection | null): CapturedSelection | null {
	if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
	const range = selection.getRangeAt(0).cloneRange();
	const endElement = range.endContainer.nodeType === 1 ? (range.endContainer as Element) : range.endContainer.parentElement;

	const transcriptSource = findSourceNode(viewport, range, `[${SOURCE_ATTRIBUTE}]`);
	if (transcriptSource) {
		const messageId = transcriptSource.getAttribute(SOURCE_ATTRIBUTE);
		// Live (still streaming) messages carry c_ ids replaced at persist.
		if (!messageId || messageId.startsWith("c_")) return null;
		const endSource = endElement?.closest(`[${SOURCE_ATTRIBUTE}]`);
		if (endSource && endSource.getAttribute(SOURCE_ATTRIBUTE) !== messageId) return null;
		return captureFromSources(sourceElements(viewport, messageId), range, { messageId });
	}

	const paperSource = findSourceNode(viewport, range, `[${PAPER_PARAGRAPH_ATTRIBUTE}]`);
	if (paperSource) {
		const paragraphId = paperSource.getAttribute(PAPER_PARAGRAPH_ATTRIBUTE);
		if (!paragraphId) return null;
		const endSource = endElement?.closest(`[${PAPER_PARAGRAPH_ATTRIBUTE}]`);
		if (endSource && endSource.getAttribute(PAPER_PARAGRAPH_ATTRIBUTE) !== paragraphId) return null;
		const paragraphIndex = positiveIntAttr(paperSource, "data-paper-paragraph-index");
		const page = positiveIntAttr(paperSource, "data-paper-page");
		return captureFromSources([paperSource], range, {
			messageId: `paper_${paragraphId}`,
			sourceType: "paper",
			paragraphId,
			...(paragraphIndex ? { paragraphIndex } : {}),
			...(page ? { page } : {}),
		});
	}

	const pdfLayerSource = findSourceNode(viewport, range, PAPER_PDF_LAYER_SELECTOR);
	if (pdfLayerSource) {
		const page = positiveIntAttr(pdfLayerSource, "data-page-number");
		if (!page) return null;
		const endSource = endElement?.closest(PAPER_PDF_LAYER_SELECTOR);
		if (endSource && positiveIntAttr(endSource, "data-page-number") !== page) return null;
		return captureFromSources([pdfLayerSource], range, {
			messageId: `paper_page_${page}`,
			sourceType: "paper",
			page,
		});
	}

	return null;
}

/** Re-find a quote in the live transcript; null when gone or ambiguous. */
export function resolveCitationRange(viewport: Element, messageId: string, selector: TextSelector): Range | null {
	return resolveRangeInSources(sourceElements(viewport, messageId), viewport.ownerDocument, selector);
}

/** Re-find a quote inside a paper paragraph element; null when gone or ambiguous. */
export function resolvePaperCitationRange(viewport: Element, paragraphId: string, selector: TextSelector): Range | null {
	const element = Array.from(viewport.querySelectorAll(`[${PAPER_PARAGRAPH_ATTRIBUTE}]`))
		.find((el) => el.getAttribute(PAPER_PARAGRAPH_ATTRIBUTE) === paragraphId);
	return element ? resolveRangeInSources([element], viewport.ownerDocument, selector) : null;
}

function resolveRangeInSources(sources: readonly Element[], doc: Document, selector: TextSelector): Range | null {
	if (sources.length === 0) return null;
	const { text, chunks } = readSourceText(sources);
	const raw = rawRangeFor(text, selector);
	if (!raw) return null;
	const start = chunkPoint(chunks, raw.start, "start");
	const end = chunkPoint(chunks, raw.end, "end");
	if (!start || !end) return null;
	const range = doc.createRange();
	if (start.atomic) range.setStartBefore(start.atomic); else range.setStart(start.node, start.offset);
	if (end.atomic) range.setEndAfter(end.atomic); else range.setEnd(end.node, end.offset);
	return range;
}

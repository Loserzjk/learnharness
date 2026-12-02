import type { Element, ElementContent, Root, RootContent, Text } from "hast";

const SKIP_TAGS = new Set(["pre", "code", "a", "button", "script", "style"]);

const EXPLICIT_PARAGRAPH_RE = /\[¶\s*(\d+)(?:\s*[–—-]\s*(\d+))?\]/g;
const EXPLICIT_FIGURE_RE = /\[((?:Fig(?:ure)?\.?|图|Table|Tab\.?|表)\s*[A-Za-z0-9]+(?:[.\-][A-Za-z0-9]+)*)\]/gi;
const FIGURE_KEY_RE = /\b(fig(?:ure)?\.?|table|tab\.?)\s*([0-9]+(?:\s*[a-zA-Z])?(?:[.\-][0-9a-zA-Z]+)*)\b|(图|表)\s*([0-9]+(?:\s*[a-zA-Z])?(?:[.\-][0-9a-zA-Z]+)*)/gi;
const FILENAME_FIGURE_RE = /(?:^|[_/\-])(fig(?:ure)?|table|tab)[_.\-\s]*([0-9]+[a-zA-Z]?(?:[.\-][0-9a-zA-Z]+)*)/i;

const UNBRACKETED_FIGURE_RE = /(?:Fig(?:ure)?\.?|Table|Tab\.?|图|表)\s*[0-9]+(?:\s*[a-zA-Z])?(?:[.\-][0-9a-zA-Z]+)*/gi;
const ASCII_WORD_CHAR_RE = /[A-Za-z0-9_]/;

/** Normalize a figure/table label (e.g. "Fig. 1d", "图1e", "Table 2") to a canonical key like "fig:1d". */
export function normalizeFigureKey(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	FIGURE_KEY_RE.lastIndex = 0;
	const match = FIGURE_KEY_RE.exec(trimmed);
	if (!match) return null;
	const prefix = (match[1] ?? match[3] ?? "").toLowerCase();
	const idRaw = match[2] ?? match[4] ?? "";
	const id = idRaw.replace(/\s+/g, "").toLowerCase();
	if (!id) return null;
	const kind = prefix.startsWith("tab") || prefix === "表" ? "table" : "fig";
	return `${kind}:${id}`;
}

/** Extract all canonical figure keys from a figure's label, caption, and path. */
export function extractFigureCanonicalKeys(fig: {
	label?: string;
	caption?: string;
	path?: string;
}): string[] {
	const keys = new Set<string>();
	for (const source of [fig.label, fig.caption]) {
		if (!source) continue;
		FIGURE_KEY_RE.lastIndex = 0;
		let m: RegExpExecArray | null;
		while ((m = FIGURE_KEY_RE.exec(source)) !== null) {
			const prefix = (m[1] ?? m[3] ?? "").toLowerCase();
			const id = (m[2] ?? m[4] ?? "").replace(/\s+/g, "").toLowerCase();
			if (!id) continue;
			const kind = prefix.startsWith("tab") || prefix === "表" ? "table" : "fig";
			keys.add(`${kind}:${id}`);
		}
	}
	if (fig.path) {
		const base = fig.path.split(/[\\/]/).pop() ?? "";
		const stem = base.replace(/\.[^.]+$/, "");
		const fnMatch = FILENAME_FIGURE_RE.exec(stem);
		if (fnMatch) {
			const prefix = fnMatch[1]!.toLowerCase();
			const id = fnMatch[2]!.toLowerCase();
			const kind = prefix.startsWith("tab") ? "table" : "fig";
			keys.add(`${kind}:${id}`);
		}
	}
	return Array.from(keys);
}

interface AnchorMatch {
	start: number;
	end: number;
	node: Element;
}

function isSkippedElement(node: Element): boolean {
	if (SKIP_TAGS.has(node.tagName)) return true;
	if (node.properties && "data-paper-anchor" in node.properties) return true;
	const cls = node.properties?.className;
	if (Array.isArray(cls) && cls.some((c) => typeof c === "string" && (c.includes("math") || c.includes("katex")))) {
		return true;
	}
	return false;
}

function treeHasExplicitParagraphAnchor(node: Root | Element): boolean {
	if (node.type === "element" && isSkippedElement(node)) return false;
	for (const child of node.children) {
		if (child.type === "text") {
			EXPLICIT_PARAGRAPH_RE.lastIndex = 0;
			if (EXPLICIT_PARAGRAPH_RE.test(child.value)) return true;
		} else if (child.type === "element") {
			if (treeHasExplicitParagraphAnchor(child)) return true;
		}
	}
	return false;
}

function findMatchesInText(
	value: string,
	shownKeySet: ReadonlySet<string>,
	allowHistoricalFigureMatch: boolean,
): AnchorMatch[] {
	const matches: AnchorMatch[] = [];

	// 1. Explicit paragraph anchors: [¶N] or [¶N–M]
	EXPLICIT_PARAGRAPH_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = EXPLICIT_PARAGRAPH_RE.exec(value)) !== null) {
		const pStart = Number.parseInt(m[1]!, 10);
		const pEnd = m[2] ? Number.parseInt(m[2], 10) : pStart;
		if (!Number.isFinite(pStart) || pStart < 1) continue;
		const start = Math.min(pStart, Number.isFinite(pEnd) && pEnd >= 1 ? pEnd : pStart);
		const end = Math.max(pStart, Number.isFinite(pEnd) && pEnd >= 1 ? pEnd : pStart);
		const displayLabel = start === end ? `¶${start}` : `¶${start}–${end}`;
		matches.push({
			start: m.index,
			end: m.index + m[0].length,
			node: {
				type: "element",
				tagName: "span",
				properties: {
					"data-paper-anchor": "paragraph",
					"data-anchor-start": String(start),
					"data-anchor-end": String(end),
					"data-anchor-label": displayLabel,
				},
				children: [{ type: "text", value: displayLabel } satisfies Text],
			},
		});
	}

	// 2. Explicit figure anchors: [Fig. 1d], [图 1d], [Table 1]
	EXPLICIT_FIGURE_RE.lastIndex = 0;
	while ((m = EXPLICIT_FIGURE_RE.exec(value)) !== null) {
		const rawInner = m[1]!.trim();
		const key = normalizeFigureKey(rawInner);
		if (!key) continue;
		const start = m.index;
		const end = m.index + m[0].length;
		if (matches.some((existing) => start < existing.end && end > existing.start)) continue;
		matches.push({
			start,
			end,
			node: {
				type: "element",
				tagName: "span",
				properties: {
					"data-paper-anchor": "figure",
					"data-anchor-key": key,
					"data-anchor-label": rawInner,
				},
				children: [{ type: "text", value: rawInner } satisfies Text],
			},
		});
	}

	// 3. Conservative historical figure mention upgrade when no [¶N] anchors exist
	if (allowHistoricalFigureMatch && shownKeySet.size > 0) {
		UNBRACKETED_FIGURE_RE.lastIndex = 0;
		while ((m = UNBRACKETED_FIGURE_RE.exec(value)) !== null) {
			const raw = m[0].trim();
			const start = m.index;
			const end = m.index + m[0].length;
			if (matches.some((existing) => start < existing.end && end > existing.start)) continue;
			const prevChar = start > 0 ? value[start - 1]! : "";
			const nextChar = end < value.length ? value[end]! : "";
			if ((prevChar && ASCII_WORD_CHAR_RE.test(prevChar)) || (nextChar && ASCII_WORD_CHAR_RE.test(nextChar))) {
				continue;
			}
			const key = normalizeFigureKey(raw);
			if (!key || !shownKeySet.has(key)) continue;
			matches.push({
				start,
				end,
				node: {
					type: "element",
					tagName: "span",
					properties: {
						"data-paper-anchor": "figure",
						"data-anchor-key": key,
						"data-anchor-label": raw,
					},
					children: [{ type: "text", value: raw } satisfies Text],
				},
			});
		}
	}

	matches.sort((a, b) => a.start - b.start);
	return matches;
}

function transformChildren(
	parent: Root | Element,
	shownKeySet: ReadonlySet<string>,
	allowHistoricalFigureMatch: boolean,
): void {
	if (parent.type === "element" && isSkippedElement(parent)) return;

	const nextChildren: RootContent[] = [];
	for (const child of parent.children) {
		if (child.type === "element") {
			transformChildren(child, shownKeySet, allowHistoricalFigureMatch);
			nextChildren.push(child);
			continue;
		}
		if (child.type !== "text") {
			nextChildren.push(child);
			continue;
		}
		const matches = findMatchesInText(child.value, shownKeySet, allowHistoricalFigureMatch);
		if (matches.length === 0) {
			nextChildren.push(child);
			continue;
		}
		let cursor = 0;
		for (const match of matches) {
			if (match.start > cursor) {
				nextChildren.push({ type: "text", value: child.value.slice(cursor, match.start) } satisfies Text);
			}
			nextChildren.push(match.node);
			cursor = match.end;
		}
		if (cursor < child.value.length) {
			nextChildren.push({ type: "text", value: child.value.slice(cursor) } satisfies Text);
		}
	}
	parent.children = nextChildren as ElementContent[];
}

export interface RehypePaperInlineAnchorsOptions {
	shownFigureKeys?: readonly string[];
}

/**
 * Rehype plugin that converts inline 定位锚点 ([¶N], [¶N–M], [Fig. X] / [图 X])
 * and conservative historical figure mentions into interactive anchor spans,
 * strictly skipping code blocks, inline code, math formulas, and existing links.
 */
export function rehypePaperInlineAnchors(options?: RehypePaperInlineAnchorsOptions) {
	const shownKeySet = new Set(options?.shownFigureKeys ?? []);
	return (tree: Root) => {
		const hasExplicitParagraph = treeHasExplicitParagraphAnchor(tree);
		transformChildren(tree, shownKeySet, !hasExplicitParagraph);
	};
}

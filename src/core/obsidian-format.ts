/**
 * Shared pure Markdown formatting & paper-anchor utilities for Obsidian export.
 * Browser-safe, zero file IO, zero dependencies on obsidian-record / obsidian-paper.
 */

import { citationsToReadableText } from "./citations.ts";
import type { SideChatThread } from "./contracts/chat.ts";
import { normalizeFigureRelativePath, parseFigureReference } from "./paper-figures.ts";

export interface PaperFigureAssetTarget {
	/** Canonical keys (e.g. "fig:1d", "table:1", "edfig:2a") */
	keys: readonly string[];
	/** Parent key fallback (e.g. "fig:1") */
	parentKey?: string;
	/** Filename inside `资源/` (e.g. "paper-fig-abcdef123456.png") */
	filename: string;
	/** Display label (e.g. "Fig. 1d") */
	label?: string;
}

export interface ConvertPaperInlineAnchorsOptions {
	/** Target wikilink path without `.md` (e.g. `"AI/Attention/原文与双语对照"`), or `""` for same-file anchors (`[[#^pN|¶N]]`). When null/undefined, `[¶N]` anchors are left unchanged. */
	bilingualNotePath?: string | null;
	/** Max valid 1-based paragraph index. When provided, out-of-bounds `[¶N]` anchors are left unchanged. */
	paragraphCount?: number;
	/** Non-decorative paper figures materialized into `资源/`. */
	figures?: readonly PaperFigureAssetTarget[];
	/** Canonical keys of figures explicitly shown via `show_image` (for conservative unbracketed historical mentions). */
	shownFigureKeys?: readonly string[];
}

export interface PaperParagraphInput {
	index: number;
	id: string;
	page: number;
	sectionId: string | null;
	sectionTitle: string | null;
	text: string;
}

export interface RenderPaperBilingualInput {
	title: string;
	paragraphs: readonly PaperParagraphInput[];
	translations: Readonly<Record<string, string>>;
	bilingual: boolean;
	sideChats?: readonly SideChatThread[];
	/** Map from normalized relative figure path (e.g. "images/fig1.png") to filename inside `资源/`. */
	figureFilenameByPath?: ReadonlyMap<string, string>;
	/** Normalized paths of decorative figures to omit from display. */
	decorativePaths?: ReadonlySet<string>;
	/** Wikilink path (without `.md`) back to `00-论文总览.md`. */
	overviewNotePath?: string | null;
	folderPath?: string;
	/** Render only the section body (no H1/tags) for embedding inside a legacy single-stream note. */
	embedInSingleNote?: boolean;
}

export interface RenderPaperBilingualResult {
	markdown: string;
	tags: string[];
}

/** Normalize \(...\) and \[...\] to Obsidian native $...$ and $$...$$ while protecting fenced and inline code. */
export function normalizeObsidianLatex(markdown: string): string {
	const tokenPattern = /(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2[ \t]*(?=\n|$)|(`+)([\s\S]*?)\3/g;
	let result = "";
	let lastIndex = 0;

	const transformText = (segment: string): string =>
		segment
			.replace(/\\\[([\s\S]*?)\\\]/g, (_m, inner: string) => `$$${inner}$$`)
			.replace(/\\\(([\s\S]*?)\\\)/g, (_m, inner: string) => `$${inner.trim()}$`);

	for (const match of markdown.matchAll(tokenPattern)) {
		const idx = match.index ?? 0;
		if (idx > lastIndex) {
			result += transformText(markdown.slice(lastIndex, idx));
		}
		result += match[0];
		lastIndex = idx + match[0].length;
	}
	if (lastIndex < markdown.length) {
		result += transformText(markdown.slice(lastIndex));
	}
	return result;
}

/** Produce a deterministic, Obsidian-safe block ID (alphanumeric and hyphens). */
export function sanitizeObsidianBlockId(raw: string): string {
	const cleaned = raw.replace(/[^A-Za-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
	return cleaned || "block";
}

export function outcomeLabelZh(outcome?: string, fallback = "练习记录"): string {
	switch (outcome) {
		case "solved":
			return "独立解出";
		case "solvedWithHints":
			return "提示后解出";
		case "movedOn":
			return "跳过 / 转入下一题";
		case "surrendered":
			return "未能解出 / 放弃";
		case "dismissed":
			return "已跳过";
		default:
			return outcome || fallback;
	}
}

export function toCalloutLines(body: string): string {
	return body
		.split("\n")
		.map((line) => (line.trim() === "" ? ">" : `> ${line}`))
		.join("\n");
}

export function formatCollapsedCallout(type: string, title: string, sections: string[]): string {
	const content = sections.filter((s) => s.trim().length > 0).join("\n\n");
	if (!content) return "";
	return `> [!${type}]- ${title}\n${toCalloutLines(content)}`;
}

export function formatSideChatCallout(thread: SideChatThread): string {
	const firstUser = thread.messages.find((m) => m.role === "user");
	const rawSummary = firstUser?.text?.replace(/\s+/g, " ").trim() || "侧边追问";
	const summary = rawSummary.length > 50 ? `${rawSummary.slice(0, 47).trimEnd()}...` : rawSummary;

	const lines: string[] = [];
	if (thread.anchor.blockText?.trim()) {
		lines.push(`> **锚定段落：** ${normalizeObsidianLatex(thread.anchor.blockText.trim()).replace(/\n/g, "\n> ")}`);
	}
	for (const msg of thread.messages) {
		if (msg.role === "user") {
			if (Array.isArray(msg.quotes) && msg.quotes.length > 0) {
				for (const q of msg.quotes) {
					lines.push(`> **引用：** ${normalizeObsidianLatex(q.trim()).replace(/\n/g, "\n> ")}`);
				}
			}
			lines.push(`**追问：** ${normalizeObsidianLatex(citationsToReadableText(msg.text).trim())}`);
		} else {
			lines.push(`**解答：** ${normalizeObsidianLatex(citationsToReadableText(msg.text).trim())}`);
		}
	}
	return formatCollapsedCallout("note", `侧边追问：${summary}`, lines);
}

export function attachBlockId(block: string, blockId: string): string {
	const trimmed = block.trimEnd();
	if (!trimmed) return `^${blockId}`;
	const lastLine = trimmed.split("\n").at(-1)?.trim() ?? "";
	if (
		lastLine.startsWith("```") ||
		lastLine.startsWith("~~~") ||
		lastLine.startsWith(">") ||
		lastLine === "$$" ||
		lastLine.endsWith("$$") ||
		lastLine.startsWith("|") ||
		lastLine.startsWith("![[") ||
		/^[-*_]{3,}$/.test(lastLine)
	) {
		return `${trimmed}\n\n^${blockId}`;
	}
	return `${trimmed} ^${blockId}`;
}

const PROTECTED_SPAN_RE =
	/(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2[ \t]*(?=\n|$)|(`+)([\s\S]*?)\3|\$\$[\s\S]*?\$\$|\$(?!\$)(?!\s)(?:\\.|[^$\n\\])+?(?<!\s)\$(?![0-9])|!?\[\[[^\]]+\]\]|!?\[[^\]]*\]\([^)\n]+\)/g;

const EXPLICIT_PARAGRAPH_RE = /\[¶\s*(\d+)(?:\s*[–—-]\s*(\d+))?\]/g;
const BRACKETED_TOKEN_RE = /\[([^\[\]\n]{2,64})\]/g;
const UNBRACKETED_FIGURE_RE =
	/(?:(?:Extended\s+Data|ED)\s+(?:Fig(?:ure)?s?\.?|Tab(?:le)?s?\.?)|扩展数据图|扩展数据表|(?:Supp(?:lementary)?\.?\s+(?:Fig(?:ure)?s?\.?|Tab(?:le)?s?\.?)|SFig\.?|STab(?:le)?\.?|补充图|附图|补充表|附表)|Fig(?:ure)?s?\.?|Tab(?:le)?s?\.?|图|表)\s*[Ss]?\d+(?:\.\d+)?(?:\s*\([a-zA-Z]\)|\s*[a-zA-Z](?![A-Za-z]))?/gi;
const ASCII_WORD_CHAR_RE = /[A-Za-z0-9_]/;

function buildFigureTargetLookup(figures: readonly PaperFigureAssetTarget[] | undefined): {
	exactMap: Map<string, PaperFigureAssetTarget>;
	parentMap: Map<string, PaperFigureAssetTarget>;
} {
	const exactMap = new Map<string, PaperFigureAssetTarget>();
	const parentMap = new Map<string, PaperFigureAssetTarget>();
	if (!figures) return { exactMap, parentMap };

	for (const fig of figures) {
		for (const rawKey of fig.keys) {
			const key = rawKey.trim().toLowerCase();
			if (key && !exactMap.has(key)) {
				exactMap.set(key, fig);
			}
		}
		if (fig.parentKey) {
			const pk = fig.parentKey.trim().toLowerCase();
			if (pk && !parentMap.has(pk)) {
				parentMap.set(pk, fig);
			}
		}
	}
	return { exactMap, parentMap };
}

function resolveFigureTarget(
	rawText: string,
	exactMap: ReadonlyMap<string, PaperFigureAssetTarget>,
	parentMap: ReadonlyMap<string, PaperFigureAssetTarget>,
	requireFullMatch: boolean,
): { target: PaperFigureAssetTarget; matchedKey: string } | null {
	const trimmed = rawText.trim();
	if (!trimmed) return null;
	const parsed = parseFigureReference(trimmed);
	if (!parsed) return null;
	if (requireFullMatch && parsed.raw.trim().length !== trimmed.length) return null;

	for (const key of parsed.keys) {
		const hit = exactMap.get(key.toLowerCase());
		if (hit) return { target: hit, matchedKey: key.toLowerCase() };
	}
	const primary = parsed.primaryKey.toLowerCase();
	if (parsed.subpanels.length === 0) {
		const parentHit = parentMap.get(primary);
		if (parentHit) return { target: parentHit, matchedKey: primary };
	}
	return null;
}

function replaceOutsideWikilinks(input: string, fn: (plain: string) => string): string {
	const wikiRe = /!?\[\[[^\]]+\]\]/g;
	let result = "";
	let last = 0;
	for (const match of input.matchAll(wikiRe)) {
		const idx = match.index ?? 0;
		if (idx > last) {
			result += fn(input.slice(last, idx));
		}
		result += match[0];
		last = idx + match[0].length;
	}
	if (last < input.length) {
		result += fn(input.slice(last));
	}
	return result;
}

function transformUnprotectedSegment(
	segment: string,
	options: {
		bilingualPrefix: string | null;
		paragraphCount: number | undefined;
		exactMap: ReadonlyMap<string, PaperFigureAssetTarget>;
		parentMap: ReadonlyMap<string, PaperFigureAssetTarget>;
		allowUnbracketedFigure: boolean;
		shownKeySet: ReadonlySet<string>;
	},
): string {
	let out = segment;
	if (options.bilingualPrefix !== null) {
		out = out.replace(EXPLICIT_PARAGRAPH_RE, (full, startStr: string, endStr?: string) => {
			const pStart = Number.parseInt(startStr, 10);
			const pEnd = endStr ? Number.parseInt(endStr, 10) : pStart;
			if (!Number.isFinite(pStart) || pStart < 1) return full;
			if (options.paragraphCount !== undefined && pStart > options.paragraphCount) return full;
			const start = Math.min(pStart, Number.isFinite(pEnd) && pEnd >= 1 ? pEnd : pStart);
			const end = Math.max(pStart, Number.isFinite(pEnd) && pEnd >= 1 ? pEnd : pStart);
			const clampedEnd = options.paragraphCount !== undefined ? Math.min(end, options.paragraphCount) : end;
			const displayLabel = start === clampedEnd ? `¶${start}` : `¶${start}–${clampedEnd}`;
			return `[[${options.bilingualPrefix}#^p${start}|${displayLabel}]]`;
		});
	}

	const afterBracketed = replaceOutsideWikilinks(out, (plain) =>
		plain.replace(BRACKETED_TOKEN_RE, (full, inner: string) => {
			const resolved = resolveFigureTarget(inner, options.exactMap, options.parentMap, true);
			if (!resolved) return full;
			return `[[资源/${resolved.target.filename}|${inner.trim()}]]`;
		}),
	);

	if (!options.allowUnbracketedFigure || options.shownKeySet.size === 0) {
		return afterBracketed;
	}

	return replaceOutsideWikilinks(afterBracketed, (plain) =>
		plain.replace(UNBRACKETED_FIGURE_RE, (full, offset: number, whole: string) => {
			const prevChar = offset > 0 ? whole[offset - 1]! : "";
			const nextChar = offset + full.length < whole.length ? whole[offset + full.length]! : "";
			if ((prevChar && ASCII_WORD_CHAR_RE.test(prevChar)) || (nextChar && ASCII_WORD_CHAR_RE.test(nextChar))) {
				return full;
			}
			const resolved = resolveFigureTarget(full, options.exactMap, options.parentMap, false);
			if (!resolved) return full;
			const parsed = parseFigureReference(full.trim());
			const matchesShown =
				options.shownKeySet.has(resolved.matchedKey) ||
				Boolean(parsed?.keys.some((k) => options.shownKeySet.has(k.toLowerCase())));
			if (!matchesShown) return full;
			return `[[资源/${resolved.target.filename}|${full.trim()}]]`;
		}),
	);
}

/**
 * Convert inline 定位锚点 (`[¶N]`, `[¶N–M]`, `[Fig. X]`, `[图 X]`, `[Table X]`, etc.)
 * into deterministic Obsidian wikilinks to `原文与双语对照.md` (`#^pN`) or `资源/` figures,
 * strictly preserving fenced code, inline code, LaTeX math, and existing links.
 */
export function convertPaperInlineAnchors(
	markdown: string,
	options: ConvertPaperInlineAnchorsOptions = {},
): string {
	const bilingualPrefix =
		options.bilingualNotePath === null || options.bilingualNotePath === undefined
			? null
			: options.bilingualNotePath;
	const { exactMap, parentMap } = buildFigureTargetLookup(options.figures);
	const shownKeySet = new Set((options.shownFigureKeys ?? []).map((k) => k.trim().toLowerCase()).filter(Boolean));

	const segments: Array<{ protected: boolean; text: string }> = [];
	let lastIndex = 0;
	for (const match of markdown.matchAll(PROTECTED_SPAN_RE)) {
		const idx = match.index ?? 0;
		if (idx > lastIndex) {
			segments.push({ protected: false, text: markdown.slice(lastIndex, idx) });
		}
		segments.push({ protected: true, text: match[0] });
		lastIndex = idx + match[0].length;
	}
	if (lastIndex < markdown.length) {
		segments.push({ protected: false, text: markdown.slice(lastIndex) });
	}

	const hasExplicitParagraph = segments.some((seg) => {
		if (seg.protected) return false;
		EXPLICIT_PARAGRAPH_RE.lastIndex = 0;
		return EXPLICIT_PARAGRAPH_RE.test(seg.text);
	});

	return segments
		.map((seg) =>
			seg.protected
				? seg.text
				: transformUnprotectedSegment(seg.text, {
						bilingualPrefix,
						paragraphCount: options.paragraphCount,
						exactMap,
						parentMap,
						allowUnbracketedFigure: !hasExplicitParagraph,
						shownKeySet,
					}),
		)
		.join("");
}

const PAPER_IMAGE_REF_RE = /!\[([^\]]*)\]\(([^)\s]+)\)|<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*\/?>/gi;
const PAPER_HEADING_RE = /^(?:<a\b[^>]*>\s*<\/a>\s*)*(#{1,6})\s+(.+?)\s*$/i;

export function resolvePaperAssetFilename(
	rawSrc: string,
	figureFilenameByPath?: ReadonlyMap<string, string>,
	decorativePaths?: ReadonlySet<string>,
): { kind: "decorative" } | { kind: "asset"; filename: string } | { kind: "passthrough" } {
	const trimmed = rawSrc.trim();
	if (!trimmed || /^(?:https?:|data:|blob:|javascript:)/i.test(trimmed)) {
		return { kind: "passthrough" };
	}
	const norm = normalizeFigureRelativePath(trimmed);
	if (!norm) return { kind: "passthrough" };
	const withImages = norm.startsWith("images/") ? norm : `images/${norm}`;

	if (decorativePaths && (decorativePaths.has(norm) || decorativePaths.has(withImages))) {
		return { kind: "decorative" };
	}
	if (figureFilenameByPath) {
		const hit = figureFilenameByPath.get(norm) ?? figureFilenameByPath.get(withImages);
		if (hit) return { kind: "asset", filename: hit };
	}
	return { kind: "passthrough" };
}

function rewritePaperParagraphText(
	rawText: string,
	figureFilenameByPath?: ReadonlyMap<string, string>,
	decorativePaths?: ReadonlySet<string>,
): { text: string; hadDecorativeOnly: boolean } {
	let sawDecorative = false;
	const rewritten = rawText.replace(PAPER_IMAGE_REF_RE, (full, _alt, mdSrc, htmlSrc) => {
		const src = (mdSrc ?? htmlSrc ?? "").trim();
		const res = resolvePaperAssetFilename(src, figureFilenameByPath, decorativePaths);
		if (res.kind === "decorative") {
			sawDecorative = true;
			return "";
		}
		if (res.kind === "asset") {
			return `![[资源/${res.filename}]]`;
		}
		return full;
	});
	const normalized = normalizeObsidianLatex(rewritten.replace(/\n{3,}/g, "\n\n").trim());
	return {
		text: normalized,
		hadDecorativeOnly: sawDecorative && normalized.length === 0,
	};
}

/**
 * Render `原文与双语对照.md` (or the embedded bilingual section for legacy single-stream papers):
 * - Every paragraph carries a deterministic `^pN` Obsidian block anchor
 * - Rewrites extracted paper image references to `![[资源/...]]` and omits decorative badges
 * - Normalizes LaTeX delimiters to `$...$` / `$$...$$`
 * - Embeds paper-anchored `sideChats` directly below the target paragraph/page as collapsed Callouts
 */
export function renderPaperBilingualMarkdown(input: RenderPaperBilingualInput): RenderPaperBilingualResult {
	const tags = ["lh/论文精读"];
	if (input.folderPath?.trim()) {
		tags.push(`lh/主题/${input.folderPath.trim()}`);
	}

	const paperSideChats = (input.sideChats ?? []).filter(
		(sc) => sc.messages && sc.messages.length > 0 && sc.anchor.sourceType === "paper",
	);
	const byParagraphId = new Map<string, SideChatThread[]>();
	const byParagraphIndex = new Map<number, SideChatThread[]>();
	const byPage = new Map<number, SideChatThread[]>();
	const usedSideChatIds = new Set<string>();

	for (const sc of paperSideChats) {
		if (sc.anchor.paragraphId) {
			const list = byParagraphId.get(sc.anchor.paragraphId) ?? [];
			list.push(sc);
			byParagraphId.set(sc.anchor.paragraphId, list);
		} else if (typeof sc.anchor.paragraphIndex === "number" && sc.anchor.paragraphIndex >= 1) {
			const list = byParagraphIndex.get(sc.anchor.paragraphIndex) ?? [];
			list.push(sc);
			byParagraphIndex.set(sc.anchor.paragraphIndex, list);
		} else if (typeof sc.anchor.page === "number" && sc.anchor.page >= 1) {
			const list = byPage.get(sc.anchor.page) ?? [];
			list.push(sc);
			byPage.set(sc.anchor.page, list);
		}
	}

	const seenPageAnchors = new Set<number>();
	const blocks: string[] = [];

	if (!input.embedInSingleNote) {
		blocks.push(`# ${input.title} · 原文与双语对照`);
		blocks.push(tags.map((t) => `#${t}`).join(" "));
		if (input.overviewNotePath) {
			blocks.push(`- 返回论文总览：[[${input.overviewNotePath}|${input.title}]]`);
		}
	}

	if (input.paragraphs.length === 0) {
		blocks.push("（暂无结构化解析正文）");
	} else {
		const headingShift = input.embedInSingleNote ? 2 : 1;
		for (const p of input.paragraphs) {
			const { text: rewritten, hadDecorativeOnly } = rewritePaperParagraphText(
				p.text,
				input.figureFilenameByPath,
				input.decorativePaths,
			);
			const headingMatch = !hadDecorativeOnly ? PAPER_HEADING_RE.exec(rewritten) : null;
			const blockId = `p${p.index}`;

			if (headingMatch) {
				const rawDepth = headingMatch[1]!.length;
				const nextDepth = Math.min(6, rawDepth + headingShift);
				const headingText = headingMatch[2]!.trim();
				blocks.push(attachBlockId(`${"#".repeat(nextDepth)} ${headingText}`, blockId));
			} else {
				const body = hadDecorativeOnly ? "*（装饰性图像已略）*" : rewritten || "*（空段落）*";
				blocks.push(`**¶${p.index}** · *p. ${p.page}*`);
				blocks.push(attachBlockId(body, blockId));
			}

			const translation = input.bilingual ? input.translations[p.id]?.trim() : undefined;
			if (translation) {
				const normTrans = normalizeObsidianLatex(translation).replace(/\n/g, "\n> ");
				blocks.push(`> **译文：** ${normTrans}`);
			}

			const attached: SideChatThread[] = [];
			for (const sc of byParagraphId.get(p.id) ?? []) {
				if (!usedSideChatIds.has(sc.id)) {
					usedSideChatIds.add(sc.id);
					attached.push(sc);
				}
			}
			for (const sc of byParagraphIndex.get(p.index) ?? []) {
				if (!usedSideChatIds.has(sc.id)) {
					usedSideChatIds.add(sc.id);
					attached.push(sc);
				}
			}
			if (!seenPageAnchors.has(p.page)) {
				seenPageAnchors.add(p.page);
				for (const sc of byPage.get(p.page) ?? []) {
					if (!usedSideChatIds.has(sc.id)) {
						usedSideChatIds.add(sc.id);
						attached.push(sc);
					}
				}
			}
			for (const sc of attached) {
				blocks.push(formatSideChatCallout(sc));
			}
		}
	}

	const leftoverSideChats = paperSideChats.filter((sc) => !usedSideChatIds.has(sc.id));
	if (leftoverSideChats.length > 0) {
		blocks.push(input.embedInSingleNote ? "### 原文侧边追问" : "## 原文侧边追问");
		for (const sc of leftoverSideChats) {
			blocks.push(formatSideChatCallout(sc));
		}
	}

	return {
		markdown: blocks.join("\n\n"),
		tags,
	};
}

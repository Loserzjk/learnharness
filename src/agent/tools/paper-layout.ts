import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isPaperRegion, parsePaperLayoutIndex, type PaperLayoutBlock, type PaperLayoutIndex, type PaperLayoutPage, type PaperRegion } from "../../core/paper-layout.ts";
import { resolveSourcePath } from "./fs-shared.ts";

export async function readPaperLayoutIndex(markdownDir: string): Promise<PaperLayoutIndex | null> {
	try {
		const index = parsePaperLayoutIndex(JSON.parse(await fs.readFile(resolveSourcePath(path.join(markdownDir, "blocks.json")), "utf8")));
		if (index) return index;
	} catch {
		// External MinerU directories are read-only: normalize supported sidecars in memory.
	}
	const names = await fs.readdir(markdownDir).catch(() => [] as string[]);
	for (const name of names.filter(n => /_middle\.json$/i.test(n) || /_content_list\.json$/i.test(n)).sort((a, b) => Number(a.includes("content_list")) - Number(b.includes("content_list")) || a.localeCompare(b))) {
		try {
			const raw = JSON.parse(await fs.readFile(resolveSourcePath(path.join(markdownDir, name)), "utf8"));
			const index = adaptExternalLayout(raw);
			if (index) return index;
		} catch { /* Unknown, incomplete, or inaccessible sidecars leave text-layer fallback intact. */ }
	}
	return null;
}

type JsonObject = Record<string, unknown>;
function object(value: unknown): JsonObject {
	return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}
function list(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
const noise = new Set(["header", "footer", "page_number"]);
const blockTypes: Record<string, string> = {
	doc_title: "heading", paragraph_title: "heading", title: "heading", text: "paragraph",
	ref_text: "reference", index: "list", interline_equation: "equation", image_body: "image",
	chart: "image", chart_body: "image", table_body: "table", code_body: "code", algorithm_body: "code",
	page_footnote: "footnote",
};
function canonicalType(type: string): string {
	return blockTypes[type] ?? (type.endsWith("_caption") ? "caption" : type.endsWith("_footnote") ? "footnote" : type);
}
function inline(value: unknown): string {
	if (typeof value === "string") return value;
	return list(value).map(v => {
		const span = object(v);
		const text = inline(span.content);
		if (["equation_inline", "inline_equation"].includes(String(span.type))) return `$${text}$`;
		if (span.type === "code_inline") return `\`${text}\``;
		if (span.type === "hyperlink" && typeof span.url === "string" && /^https?:/i.test(span.url)) return `[${text}](${span.url})`;
		return text;
	}).join("");
}
function annotations(value: unknown): string {
	return (Array.isArray(value) ? value : [value]).map(inline).filter(Boolean).join("\n\n");
}
function renderBlock(b: JsonObject): string {
	const type = String(b.type ?? "text");
	const children = list(b.blocks ?? b.content).filter(v => object(v).bbox !== undefined || object(v).lines !== undefined || Number.isInteger(object(v).index));
	const lines = list(b.lines).map(l => inline(object(l).spans)).join(" ");
	const text = typeof b.text === "string" ? b.text : lines || inline(b.content);
	if (type === "text" && typeof b.text_level === "number" && b.text_level > 0) return `${"#".repeat(Math.min(6, b.text_level))} ${text}`;
	if (canonicalType(type) === "heading") return `${"#".repeat(Math.min(6, Math.max(1, Number(b.level ?? 1))))} ${text}`;
	if (["equation", "interline_equation"].includes(type)) return `$$\n${text}\n$$`;
	if (["code_body", "code"].includes(type) && !children.length) {
		return [annotations(b.code_caption), `\`\`\`\n${typeof b.code_body === "string" ? b.code_body : text}\n\`\`\``, annotations(b.code_footnote)].filter(Boolean).join("\n\n");
	}
	const imagePath = b.image_path ?? b.img_path ?? list(b.lines).flatMap(l => list(object(l).spans)).map(v => object(v).image_path).find(Boolean);
	if (typeof imagePath === "string" && ["image", "image_body", "chart_body"].includes(type)) {
		return [`![](${imagePath})`, annotations(b.image_caption ?? b.img_caption), annotations(b.image_footnote)].filter(Boolean).join("\n\n");
	}
	if (type === "list" && children.length) return children.map(v => `- ${renderBlock(object(v)).replace(/\n/g, "\n  ")}`).join("\n");
	if (children.length) return children.map(v => renderBlock(object(v))).filter(Boolean).join("\n\n");
	if (type === "list" && Array.isArray(b.list_items)) return b.list_items.map(v => `- ${inline(v)}`).join("\n");
	if (typeof b.table_body === "string") return [annotations(b.table_caption), b.table_body, annotations(b.table_footnote)].filter(Boolean).join("\n\n");
	return text;
}

function adaptExternalLayout(raw: unknown): PaperLayoutIndex | null {
	const root = object(raw);
	const rawPages = list(root.pdf_info ?? root.pages);
	const geometry = list(object(object(root.extensions).docvortex_layout).pages);
	const pages = new Map<number, PaperLayoutPage>();
	const entries: Array<{ page: number; block: JsonObject; normalized: boolean }> = [];
	for (const [i, value] of rawPages.entries()) {
		const p = object(value);
		const page = Number(p.page_idx ?? i) + 1;
		const geo = object(geometry.find(g => object(g).page_idx === page - 1));
		const size = list(p.page_size);
		pages.set(page, { page, width: Number(size[0] ?? p.width ?? geo.width_pt), height: Number(size[1] ?? p.height ?? geo.height_pt) });
		for (const value of list(p.para_blocks ?? p.blocks ?? p.preproc_blocks)) entries.push({ page, block: object(value), normalized: p.para_blocks === undefined && p.preproc_blocks === undefined });
	}
	for (const value of Array.isArray(raw) ? raw : list(root.content_list)) {
		const b = object(value);
		const page = Number(b.page_idx ?? 0) + 1;
		const size = list(b.page_size ?? root.page_size);
		if (!pages.has(page)) pages.set(page, { page, width: Number(size[0] ?? b.width ?? root.width), height: Number(size[1] ?? b.height ?? root.height) });
		const bbox = list(b.bbox);
		entries.push({ page, block: b, normalized: bbox.every(v => typeof v === "number" && v >= 0 && v <= 1) });
	}
	const blocks: PaperLayoutBlock[] = [];
	for (const entry of entries) {
		const { page, block: b, normalized } = entry;
		const dimensions = pages.get(page)!;
		const type = String(b.type ?? "text");
		if (noise.has(type)) continue;
		const markdown = renderBlock(b).trim();
		if (!markdown) continue;
		const blockIndex = Number.isInteger(b.index) ? Number(b.index) : blocks.filter(block => block.page === page).length;
		const region = externalRegion(b, dimensions, normalized, blockIndex);
		if (!region) return null;
		const children = list(b.blocks ?? b.content).map(c => externalRegion(object(c), dimensions, normalized, blockIndex)).filter((r): r is PaperRegion => !!r);
		const images = Array.from(markdown.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g), m => m[1]!);
		blocks.push({ ...region, markdown, ...(b.continues_prev === true ? { continuesPrev: true } : {}), ...(children.length ? { children } : {}), ...(images.length ? { images } : {}) });
	}
	return parsePaperLayoutIndex({ version: 1, pages: [...pages.values()].sort((a, b) => a.page - b.page), blocks });
}

function externalRegion(b: JsonObject, p: PaperLayoutPage, normalized: boolean, index: number): PaperRegion | null {
	const raw = list(b.bbox);
	if (raw.length !== 4) return null;
	const bbox = raw.map((v, i) => Number(v) / (normalized ? 1 : i % 2 ? p.height : p.width));
	const blockType = b.type === "text" && typeof b.text_level === "number" && b.text_level > 0 ? "heading" : canonicalType(String(b.type ?? "text"));
	const region = { page: p.page, bbox, blockIndex: Number.isInteger(b.index) ? b.index : index, blockType };
	return isPaperRegion(region) ? region : null;
}

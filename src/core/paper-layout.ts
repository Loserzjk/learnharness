/** Visual coordinates use the rotated page's top-left origin and the [0, 1] range. */
export interface PaperRegion {
	page: number;
	bbox: [number, number, number, number];
	blockType: string;
	blockIndex: number;
}

export interface PaperLayoutPage {
	page: number;
	width: number;
	height: number;
}

export interface PaperLayoutBlock extends PaperRegion {
	markdown: string;
	continuesPrev?: boolean;
	images?: string[];
	children?: PaperRegion[];
}

export interface PaperLayoutIndex {
	version: 1;
	pages: PaperLayoutPage[];
	blocks: PaperLayoutBlock[];
}

export interface PaperParagraphSnapshotPage {
	page: number;
	markdown: string;
}

export function isPaperRegion(value: unknown): value is PaperRegion {
	if (!value || typeof value !== "object") return false;
	const r = value as PaperRegion;
	return Number.isInteger(r.page) && r.page > 0 && Number.isInteger(r.blockIndex) && r.blockIndex >= 0
		&& typeof r.blockType === "string" && r.blockType.length > 0
		&& Array.isArray(r.bbox) && r.bbox.length === 4
		&& r.bbox.every(v => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1)
		&& r.bbox[0] < r.bbox[2] && r.bbox[1] < r.bbox[3];
}

/** Invalid optional indexes degrade to the legacy text layer without breaking an archive. */
export function parsePaperLayoutIndex(value: unknown): PaperLayoutIndex | null {
	if (!value || typeof value !== "object") return null;
	const index = value as PaperLayoutIndex;
	if (index.version !== 1 || !Array.isArray(index.pages) || !index.pages.length || !Array.isArray(index.blocks) || !index.blocks.length) return null;
	const pages = new Set<number>();
	for (const p of index.pages) {
		if (!Number.isInteger(p.page) || p.page < 1 || pages.has(p.page) || !Number.isFinite(p.width) || p.width <= 0 || !Number.isFinite(p.height) || p.height <= 0) return null;
		pages.add(p.page);
	}
	let previousPage = 0;
	let previousBlock = -1;
	for (const b of index.blocks) {
		if (!isPaperRegion(b) || !pages.has(b.page) || typeof b.markdown !== "string" || !b.markdown.trim()) return null;
		if (b.page < previousPage || (b.page === previousPage && b.blockIndex <= previousBlock)) return null;
		previousPage = b.page;
		previousBlock = b.blockIndex;
		if (b.continuesPrev !== undefined && typeof b.continuesPrev !== "boolean") return null;
		if (b.images !== undefined && (!Array.isArray(b.images) || b.images.some(v => typeof v !== "string" || v.includes("\\") || v.startsWith("/") || v.split("/").includes("..")))) return null;
		if (b.children !== undefined && (!Array.isArray(b.children) || b.children.some(c => !isPaperRegion(c) || c.page !== b.page))) return null;
	}
	return index;
}

export function regionsForLayoutBlock(block: PaperLayoutBlock): PaperRegion[] {
	const { page, bbox, blockType, blockIndex } = block;
	return [{ page, bbox, blockType, blockIndex }, ...(block.children ?? [])];
}

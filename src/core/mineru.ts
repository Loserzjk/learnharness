/**
 * MinerU document preprocessing contracts, format classification, and settings
 * sanitization (browser-safe: pure types + helpers only, no Node builtins).
 */

/** MinerU inference tiers for PDF and raster image inputs. */
export const MINERU_TIERS = ["flash", "basic", "standard", "advanced"] as const;
export type MineruTier = (typeof MINERU_TIERS)[number];

export const MINERU_PREPARSE_CONCURRENCY_MIN = 1;
export const MINERU_PREPARSE_CONCURRENCY_MAX = 4;

export type MineruPreparseStatus = "queued" | "running" | "completed" | "failed" | "aborted";
export type MineruFileChipStatus = "idle" | "queued" | "running" | "cached" | "failed";

export type MineruProgressStage =
	| "queued"
	| "preflight"
	| "connecting"
	| "parsing"
	| "fetching"
	| "images"
	| "finalizing";

export interface MineruProgress {
	stage: MineruProgressStage;
	label: string;
	percent?: number;
	completed?: number;
	total?: number;
	unit?: "pages" | "images";
	detail?: string;
}

export function formatMineruProgressActivity(tier: MineruTier, progress: MineruProgress): string {
	const detailSuffix = progress.detail && !progress.label.includes(progress.detail) ? ` · ${progress.detail}` : "";
	return `mineru (${tier}): ${progress.label}${detailSuffix}`;
}

export function formatMineruProgressLabel(progress: MineruProgress): string {
	const pctSuffix =
		progress.percent !== undefined && !progress.label.includes("%")
			? ` (${progress.percent}%)`
			: "";
	const detailSuffix =
		progress.detail && !progress.label.includes(progress.detail)
			? ` · ${progress.detail}`
			: "";
	return `${progress.label}${pctSuffix}${detailSuffix}`;
}

export interface MineruPreparseJobSnapshot {
	id: string;
	sourcePath: string;
	displayName: string;
	tier: MineruTier;
	source: "manual" | "auto";
	upload: boolean;
	status: MineruPreparseStatus;
	createdAt: string;
	startedAt?: string;
	finishedAt?: string;
	hit?: boolean;
	cacheKey?: string;
	pageCount?: number;
	backend?: "doclib" | "local";
	error?: string;
	activity?: string;
	archiveTitle?: string;
	archiveDir?: string;
	progress?: MineruProgress;
}

export type MineruArchiveOrigin = "local" | "upload";

export interface MineruCacheEntrySummary {
	cacheKey: string;
	sha256: string;
	tier: MineruTier;
	backend: "doclib" | "local";
	pageCount: number;
	sourcePaths: string[];
	imageCount: number;
	createdAt: string;
	updatedAt: string;
	title?: string;
	dirName?: string;
	archiveDir?: string;
	markdownFile?: string;
	originalFile?: string;
	hasOriginal?: boolean;
	hasLayoutIndex?: boolean;
	origin?: MineruArchiveOrigin;
	submittedName?: string;
}

export interface MineruPreparseAvailability {
	enabled: boolean;
	available: boolean;
	tier: MineruTier;
	autoPreparse: boolean;
	preparseConcurrency: number;
	reason?: string;
}

export interface MineruPreparseSnapshot {
	availability: MineruPreparseAvailability;
	jobs: MineruPreparseJobSnapshot[];
	cache: MineruCacheEntrySummary[];
}

export interface MineruPathStatusEntry {
	path: string;
	status: MineruFileChipStatus;
	cacheKey?: string;
	tier?: MineruTier;
	pageCount?: number;
	error?: string;
	activity?: string;
	progress?: MineruProgress;
}

export const MINERU_CACHE_KEY_RE = /^[0-9a-f]{64}_(?:flash|basic|standard|advanced)$/i;

export function isValidMineruCacheKey(key: string): boolean {
	return MINERU_CACHE_KEY_RE.test(key);
}

/** Extensions that honor the configured MinerU tier (`flash`..`advanced`). */
export const MINERU_PDF_EXTENSIONS = ["pdf"] as const;
export const MINERU_IMAGE_EXTENSIONS = [
	"png",
	"jpg",
	"jpeg",
	"webp",
	"gif",
	"bmp",
	"tiff",
	"jp2",
] as const;
export const MINERU_TIERED_EXTENSIONS = [
	...MINERU_PDF_EXTENSIONS,
	...MINERU_IMAGE_EXTENSIONS,
] as const;

/** Native document formats parsed at MinerU's `flash` tier (never tiered VLM). */
export const MINERU_FLASH_DOCUMENT_EXTENSIONS = [
	"ppt",
	"pptx",
	"doc",
	"docx",
	"xls",
	"xlsx",
	"rtf",
	"odp",
	"odt",
	"ods",
	"epub",
	"ofd",
	"html",
	"htm",
	"shtml",
	"mhtml",
	"mht",
] as const;

export const MINERU_CSV_EXTENSIONS = ["csv", "tsv"] as const;

export const MINERU_FLASH_EXTENSIONS = [
	...MINERU_FLASH_DOCUMENT_EXTENSIONS,
	...MINERU_CSV_EXTENSIONS,
] as const;

/** All document + image extensions MinerU can preprocess. */
export const MINERU_ALL_EXTENSIONS = [
	...MINERU_TIERED_EXTENSIONS,
	...MINERU_FLASH_EXTENSIONS,
] as const;

const PDF_EXT_SET = new Set<string>(MINERU_PDF_EXTENSIONS);
const IMAGE_EXT_SET = new Set<string>(MINERU_IMAGE_EXTENSIONS);
const FLASH_DOC_EXT_SET = new Set<string>(MINERU_FLASH_DOCUMENT_EXTENSIONS);
const FLASH_EXT_SET = new Set<string>(MINERU_FLASH_EXTENSIONS);
const ALL_EXT_SET = new Set<string>(MINERU_ALL_EXTENSIONS);

export interface MineruSettings {
	/** Enable MinerU preprocessing for supported documents (default true). */
	enabled?: boolean;
	/** Default quality tier for PDF & raster image inputs (default "standard"). */
	tier?: MineruTier;
	/** Automatically run `mineru server start` on demand when doclib is offline (default true). */
	autoStartServer?: boolean;
	/** Automatically background pre-parse supported files attached/dropped into the composer (default true). */
	autoPreparse?: boolean;
	/** Maximum concurrent background pre-parse jobs (1–4, default 1). */
	preparseConcurrency?: number;
	/** Optional override path to the `mineru` CLI binary. */
	executablePath?: string;
	/** Optional override path to the Python interpreter hosting `mineru`. */
	pythonPath?: string;
}

export interface EffectiveMineruSettings {
	enabled: boolean;
	tier: MineruTier;
	autoStartServer: boolean;
	autoPreparse: boolean;
	preparseConcurrency: number;
	executablePath?: string;
	pythonPath?: string;
}

export const DEFAULT_MINERU_SETTINGS: Readonly<
	Required<Pick<MineruSettings, "enabled" | "tier" | "autoStartServer" | "autoPreparse" | "preparseConcurrency">>
> = {
	enabled: true,
	tier: "standard",
	autoStartServer: true,
	autoPreparse: true,
	preparseConcurrency: 1,
};

export function isMineruTier(value: unknown): value is MineruTier {
	return typeof value === "string" && (MINERU_TIERS as readonly string[]).includes(value);
}

export function isMineruPreparseConcurrency(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value >= MINERU_PREPARSE_CONCURRENCY_MIN &&
		value <= MINERU_PREPARSE_CONCURRENCY_MAX
	);
}

/** Extract the normalized lowercase extension without a leading dot, or "". */
export function pathExtension(filePath: string): string {
	const trimmed = filePath.trim();
	const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
	const dot = base.lastIndexOf(".");
	if (dot <= 0 || dot >= base.length - 1) return "";
	return base.slice(dot + 1).toLowerCase();
}

export function isMineruPdfPath(filePath: string): boolean {
	return PDF_EXT_SET.has(pathExtension(filePath));
}

export function isMineruImagePath(filePath: string): boolean {
	return IMAGE_EXT_SET.has(pathExtension(filePath));
}

export function isMineruFlashDocumentPath(filePath: string): boolean {
	return FLASH_DOC_EXT_SET.has(pathExtension(filePath));
}

export function isMineruFlashOnlyPath(filePath: string): boolean {
	return FLASH_EXT_SET.has(pathExtension(filePath));
}

export function isMineruSupportedPath(filePath: string): boolean {
	return ALL_EXT_SET.has(pathExtension(filePath));
}

/** Resolve the effective MinerU tier for a given file path (Flash-only formats always run `flash`). */
export function effectiveMineruTierForPath(
	filePath: string,
	configuredTier: MineruTier = DEFAULT_MINERU_SETTINGS.tier,
): MineruTier {
	return isMineruFlashOnlyPath(filePath) ? "flash" : configuredTier;
}

export function isSafeArchiveFilename(name: unknown): name is string {
	return (
		typeof name === "string" &&
		name.length > 0 &&
		name !== "." &&
		name !== ".." &&
		!name.includes("/") &&
		!name.includes("\\") &&
		!name.includes("\0")
	);
}

function sanitizeOptionalPath(value: unknown): string | undefined {
	if (typeof value !== "string" || value.includes("\0")) return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Lenient read-side sanitizer for `agent.mineru` (drops bad fields, never throws). */
export function sanitizeMineruSettings(raw: unknown): MineruSettings | undefined {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const r = raw as Record<string, unknown>;
	const out: MineruSettings = {};
	if (typeof r.enabled === "boolean") out.enabled = r.enabled;
	if (isMineruTier(r.tier)) out.tier = r.tier;
	if (typeof r.autoStartServer === "boolean") out.autoStartServer = r.autoStartServer;
	if (typeof r.autoPreparse === "boolean") out.autoPreparse = r.autoPreparse;
	if (
		typeof r.preparseConcurrency === "number" &&
		Number.isFinite(r.preparseConcurrency) &&
		r.preparseConcurrency >= MINERU_PREPARSE_CONCURRENCY_MIN
	) {
		out.preparseConcurrency = Math.min(Math.floor(r.preparseConcurrency), MINERU_PREPARSE_CONCURRENCY_MAX);
	}
	const executablePath = sanitizeOptionalPath(r.executablePath);
	if (executablePath !== undefined) out.executablePath = executablePath;
	const pythonPath = sanitizeOptionalPath(r.pythonPath);
	if (pythonPath !== undefined) out.pythonPath = pythonPath;
	return out;
}

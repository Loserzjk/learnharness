/**
 * MinerU document preprocessing contracts, format classification, and settings
 * sanitization (browser-safe: pure types + helpers only, no Node builtins).
 */

/** MinerU inference tiers for PDF and raster image inputs. */
export const MINERU_TIERS = ["flash", "basic", "standard", "advanced"] as const;
export type MineruTier = (typeof MINERU_TIERS)[number];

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
	/** Optional override path to the `mineru` CLI binary. */
	executablePath?: string;
	/** Optional override path to the Python interpreter hosting `mineru`. */
	pythonPath?: string;
}

export interface EffectiveMineruSettings {
	enabled: boolean;
	tier: MineruTier;
	autoStartServer: boolean;
	executablePath?: string;
	pythonPath?: string;
}

export const DEFAULT_MINERU_SETTINGS: Readonly<Required<Pick<MineruSettings, "enabled" | "tier" | "autoStartServer">>> = {
	enabled: true,
	tier: "standard",
	autoStartServer: true,
};

export function isMineruTier(value: unknown): value is MineruTier {
	return typeof value === "string" && (MINERU_TIERS as readonly string[]).includes(value);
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
	const executablePath = sanitizeOptionalPath(r.executablePath);
	if (executablePath !== undefined) out.executablePath = executablePath;
	const pythonPath = sanitizeOptionalPath(r.pythonPath);
	if (pythonPath !== undefined) out.pythonPath = pythonPath;
	return out;
}

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { PATHS } from "../../../config.ts";
import { emit } from "../../core/events.ts";
import { invalidateArchiveFigureCalibration } from "./paper-figures.ts";
import { parsePaperLayoutIndex, type PaperLayoutIndex } from "../../core/paper-layout.ts";
import {
	DEFAULT_MINERU_SETTINGS,
	effectiveMineruTierForPath,
	isMineruPdfPath,
	formatMineruProgressActivity,
	isMineruSupportedPath,
	isMineruTier,
	isSafeArchiveFilename,
	isValidMineruCacheKey,
	type MineruArchiveOrigin,
	type MineruCacheEntrySummary,
	type MineruProgress,
	type MineruProgressStage,
	type MineruSettings,
	type MineruTier,
} from "../../core/mineru.ts";

/**
 * Local MinerU preprocessing bridge + content-addressed disk cache.
 *
 * Cache layout (`PATHS.mineruCache/<sha256>_<effectiveTier>/`):
 *   - `markdown.md`  — full document Markdown (`--- Page N ---` headers)
 *   - `pages.json`   — per-page Markdown, triage metrics, and image paths
 *   - `images/*`     — extracted figures/charts/cropped blocks
 *   - `meta.json`    — content hash, effective tier, backend, authorized sourcePaths
 *
 * Concurrency: `globalThis` single-flight deduplication per `<cacheRoot>::<cacheKey>`.
 * Testing: `mineruRunnerOverride.current` injects a fake bridge executor offline.
 */

export interface MineruPageEntry {
	page: number;
	markdown: string;
	textLength: number;
	imageCount: number;
	mathDensity: number;
	images: string[];
}

export interface MineruCacheMeta {
	version: 1;
	sha256: string;
	tier: MineruTier;
	parser: "mineru";
	backend: "doclib" | "local";
	pageCount: number;
	sourcePaths: string[];
	imageFiles: string[];
	createdAt: string;
	updatedAt: string;
	dirName?: string;
	markdownFile?: string;
	originalFile?: string;
	origin?: MineruArchiveOrigin;
	title?: string;
	submittedName?: string;
}

export interface MineruBridgeRequest {
	sourcePath: string;
	stagingDir: string;
	tier: MineruTier;
	pageRange?: string | null;
	preferServer: boolean;
	autoStartServer: boolean;
	maxPages?: number | null;
	mode?: "probe-layout" | "materialize-layout";
	sha256?: string;
	expectedPageCount?: number;
}

export type MineruBridgeResponse =
	| {
			ok: true;
			backend: "doclib" | "local";
			tier: MineruTier;
			pageCount: number;
			imageFiles: string[];
			notices?: string[];
			layoutAvailable?: boolean;
	  }
	| {
			ok: false;
			code: string;
			error: string;
			pageCount?: number;
	  };

export type MineruBridgeExecutor = (
	req: MineruBridgeRequest,
	ctx: {
		pythonPath: string;
		scriptPath: string;
		signal?: AbortSignal;
		onProgress?: (progress: MineruProgress) => void;
	},
) => Promise<MineruBridgeResponse>;

export type MineruPrepareResult =
	| {
			ok: true;
			hit: boolean;
			cacheKey: string;
			cacheDir: string;
			markdownPath: string;
			pagesJsonPath: string;
			imagesDir?: string;
			originalPath?: string;
			meta: MineruCacheMeta;
			pages: MineruPageEntry[];
			markdown: string;
			notices: string[];
	  }
	| {
			ok: false;
			reason: "disabled" | "unavailable" | "unsupported" | "too_long" | "corrupt" | "encrypted" | "aborted" | "failed";
			error: string;
			pageCount?: number;
	  };

/** Test seam — undefined in production. */
export const mineruRunnerOverride: { current?: MineruBridgeExecutor } = {};

export interface ResolvedMineruEnvironment {
	pythonPath: string;
	executablePath?: string;
}

const DEFAULT_BRIDGE_TIMEOUT_MS = 15 * 60_000;
const BRIDGE_SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "mineru-bridge.py");

interface InFlightEntry {
	promise: Promise<MineruPrepareResult>;
	waiters: number;
	controller: AbortController;
}

interface LhMineruGlobal {
	__lhMineruInFlight?: Map<string, InFlightEntry>;
}

function inFlightMap(): Map<string, InFlightEntry> {
	const g = globalThis as typeof globalThis & LhMineruGlobal;
	return (g.__lhMineruInFlight ??= new Map());
}

/** Check whether a candidate file exists and is regular. */
function isRegularFile(filePath: string): boolean {
	try {
		return fsSync.statSync(/* turbopackIgnore: true */ filePath).isFile();
	} catch {
		return false;
	}
}

/** Search PATH for an executable name (`mineru` / `mineru.exe`). */
function findInPath(names: readonly string[]): string | null {
	const rawPath = process.env.PATH ?? "";
	for (const dir of rawPath.split(path.delimiter).filter(Boolean)) {
		for (const name of names) {
			const candidate = path.join(/* turbopackIgnore: true */ dir, name);
			if (isRegularFile(candidate)) return candidate;
		}
	}
	return null;
}

/** Given a `mineru` CLI path, derive likely sibling Python interpreters. */
function pythonCandidatesFromCli(cliPath: string): string[] {
	const dir = path.dirname(cliPath);
	const pyName = process.platform === "win32" ? "python.exe" : "python3";
	const pyAlt = process.platform === "win32" ? "python.exe" : "python";
	return [
		// Standard venv: `<env>/bin/mineru` or `<env>/Scripts/mineru.exe`
		path.join(dir, pyName),
		path.join(dir, pyAlt),
		// Portable MinerU_CLI layout: `<root>/bin/mineru.exe` → `<root>/tools/mineru/Scripts/python.exe`
		path.join(dir, "..", "tools", "mineru", "Scripts", "python.exe"),
		path.join(dir, "..", "tools", "mineru", "bin", "python3"),
		path.join(dir, "..", "tools", "mineru", "bin", "python"),
	];
}

/**
 * Resolve the local Python interpreter capable of running `mineru`.
 * Under `NODE_ENV === "test"`, skips ambient machine paths unless an explicit
 * override path or env var was supplied (or `allowAmbientInTest` is true).
 */
export function resolveMineruEnvironment(
	settings: MineruSettings = {},
	opts: { allowAmbientInTest?: boolean } = {},
): ResolvedMineruEnvironment | null {
	const explicitPython = settings.pythonPath?.trim() || process.env.LH_MINERU_PYTHON?.trim();
	if (explicitPython && isRegularFile(explicitPython)) {
		return {
			pythonPath: explicitPython,
			...(settings.executablePath?.trim() ? { executablePath: settings.executablePath.trim() } : {}),
		};
	}

	const explicitCli = settings.executablePath?.trim() || process.env.LH_MINERU_CLI?.trim();
	if (explicitCli && isRegularFile(explicitCli)) {
		for (const candidate of pythonCandidatesFromCli(explicitCli)) {
			if (isRegularFile(candidate)) {
				return { pythonPath: path.resolve(candidate), executablePath: explicitCli };
			}
		}
	}

	if (process.env.NODE_ENV === "test" && !opts.allowAmbientInTest) {
		return null;
	}

	const cliNames = process.platform === "win32" ? ["mineru.exe", "mineru.cmd", "mineru"] : ["mineru"];
	const pathCli = findInPath(cliNames);
	const commonClis =
		process.platform === "win32"
			? ["D:\\MinerU_CLI\\bin\\mineru.exe", "C:\\MinerU_CLI\\bin\\mineru.exe"]
			: ["/usr/local/bin/mineru", "/opt/homebrew/bin/mineru"];
	const commonPythons =
		process.platform === "win32"
			? [
					"D:\\MinerU_CLI\\tools\\mineru\\Scripts\\python.exe",
					"C:\\MinerU_CLI\\tools\\mineru\\Scripts\\python.exe",
				]
			: [];

	for (const cli of [pathCli, ...commonClis].filter((v): v is string => Boolean(v))) {
		if (!isRegularFile(cli)) continue;
		for (const py of pythonCandidatesFromCli(cli)) {
			if (isRegularFile(py)) return { pythonPath: path.resolve(py), executablePath: cli };
		}
	}
	for (const py of commonPythons) {
		if (isRegularFile(py)) return { pythonPath: py };
	}
	return null;
}

const PROGRESS_STAGES = new Set<MineruProgressStage>([
	"queued",
	"preflight",
	"connecting",
	"parsing",
	"fetching",
	"images",
	"finalizing",
]);

function parseProgressEvent(raw: unknown): MineruProgress | null {
	if (!raw || typeof raw !== "object") return null;
	const obj = raw as Record<string, unknown>;
	if (obj.type !== "progress") return null;
	if (typeof obj.stage !== "string" || !PROGRESS_STAGES.has(obj.stage as MineruProgressStage)) return null;
	if (typeof obj.label !== "string" || !obj.label.trim()) return null;
	const progress: MineruProgress = {
		stage: obj.stage as MineruProgressStage,
		label: obj.label,
	};
	if (typeof obj.percent === "number" && Number.isFinite(obj.percent)) {
		progress.percent = Math.max(0, Math.min(100, Math.round(obj.percent)));
	}
	if (typeof obj.completed === "number" && Number.isFinite(obj.completed)) {
		progress.completed = obj.completed;
	}
	if (typeof obj.total === "number" && Number.isFinite(obj.total)) {
		progress.total = obj.total;
	}
	if (obj.unit === "pages" || obj.unit === "images") {
		progress.unit = obj.unit;
	}
	if (typeof obj.detail === "string" && obj.detail.trim()) {
		progress.detail = obj.detail;
	}
	return progress;
}

/** Default executor: spawns `mineru-bridge.py` with stdin JSON and streams NDJSON progress + final envelope. */
export const spawnMineruBridge: MineruBridgeExecutor = async (req, { pythonPath, scriptPath, signal, onProgress }) => {
	signal?.throwIfAborted();
	const timeoutMs = Number(process.env.LH_MINERU_TIMEOUT_MS) || DEFAULT_BRIDGE_TIMEOUT_MS;
	return await new Promise<MineruBridgeResponse>((resolve, reject) => {
		const child = spawn(pythonPath, ["-X", "utf8", scriptPath], {
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
		});
		let stdoutBuf = "";
		let stderr = "";
		let settled = false;
		let finalResponse: MineruBridgeResponse | null = null;

		const processStdoutLine = (rawLine: string) => {
			const trimmed = rawLine.trim();
			if (!trimmed) return;
			try {
				const parsed = JSON.parse(trimmed) as unknown;
				const progress = parseProgressEvent(parsed);
				if (progress) {
					onProgress?.(progress);
					return;
				}
				if (parsed && typeof parsed === "object" && typeof (parsed as MineruBridgeResponse).ok === "boolean") {
					finalResponse = parsed as MineruBridgeResponse;
				}
			} catch {
				/* ignore noisy non-JSON lines */
			}
		};

		const cleanup = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const killChild = () => {
			if (child.exitCode !== null) return;
			try {
				child.kill("SIGTERM");
			} catch {
				/* ignore */
			}
			setTimeout(() => {
				if (child.exitCode === null) {
					try {
						child.kill("SIGKILL");
					} catch {
						/* ignore */
					}
				}
			}, 1500).unref();
		};
		const onAbort = () => {
			if (settled) return;
			settled = true;
			cleanup();
			killChild();
			const err = new Error("MinerU preprocessing aborted");
			err.name = "AbortError";
			reject(err);
		};
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			cleanup();
			killChild();
			resolve({ ok: false, code: "failed", error: `MinerU timed out after ${Math.round(timeoutMs / 1000)}s.` });
		}, timeoutMs);
		timer.unref();

		if (signal?.aborted) {
			onAbort();
			return;
		}
		signal?.addEventListener("abort", onAbort, { once: true });

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdoutBuf += chunk;
			let newlineIdx = stdoutBuf.indexOf("\n");
			while (newlineIdx !== -1) {
				const line = stdoutBuf.slice(0, newlineIdx);
				stdoutBuf = stdoutBuf.slice(newlineIdx + 1);
				processStdoutLine(line);
				newlineIdx = stdoutBuf.indexOf("\n");
			}
		});
		child.stderr.on("data", (chunk: string) => {
			stderr = (stderr + chunk).slice(-16_384);
		});
		child.once("error", (err) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve({ ok: false, code: "failed", error: err.message });
		});
		child.once("close", (code) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (stdoutBuf.trim()) {
				processStdoutLine(stdoutBuf);
				stdoutBuf = "";
			}
			if (finalResponse) {
				resolve(finalResponse);
				return;
			}
			const cleanStderr = stderr.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
			const tail = cleanStderr.trim().split(/\r?\n/).slice(-3).join(" ").trim();
			resolve({
				ok: false,
				code: "failed",
				error: tail || `MinerU bridge exited (${code ?? "unknown"}) without a JSON result.`,
			});
		});

		child.stdin.end(JSON.stringify(req));
	});
};

/** Compute sha256 hex digest of a file on disk (streaming in 64 KiB chunks). */
export async function hashFileSha256(filePath: string, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	const hash = createHash("sha256");
	const handle = await fs.open(filePath, "r");
	try {
		const buf = Buffer.allocUnsafe(64 * 1024);
		for (;;) {
			signal?.throwIfAborted();
			const { bytesRead } = await handle.read(buf, 0, buf.length, null);
			if (bytesRead === 0) break;
			hash.update(buf.subarray(0, bytesRead));
		}
	} finally {
		await handle.close();
	}
	return hash.digest("hex");
}

function isSafeRelativeAsset(rel: string): boolean {
	if (!rel || rel.includes("\0") || rel.includes("\\") || path.isAbsolute(rel)) return false;
	const parts = rel.split("/");
	return parts.length >= 2 && parts[0] === "images" && parts.every((p) => p.length > 0 && p !== "." && p !== "..");
}

const IMAGE_REF_PATTERN = /!\[[^\]]*\]\((images\/[^)\s]+)\)|<img\b[^>]*\bsrc\s*=\s*["'](images\/[^"']+)["']/gi;

function extractImageRefs(markdown: string): string[] {
	const refs = new Set<string>();
	for (const match of markdown.matchAll(IMAGE_REF_PATTERN)) {
		const rel = match[1] ?? match[2];
		if (rel) refs.add(rel);
	}
	return [...refs];
}

async function verifyAssetFiles(baseDir: string, relPaths: readonly string[]): Promise<boolean> {
	const root = path.resolve(baseDir);
	for (const rel of relPaths) {
		if (!isSafeRelativeAsset(rel)) return false;
		const resolved = path.resolve(root, rel);
		if (!resolved.startsWith(root + path.sep)) return false;
		try {
			const stat = await fs.stat(resolved);
			if (!stat.isFile() || stat.size === 0) return false;
		} catch {
			return false;
		}
	}
	return true;
}

const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const ARCHIVE_BASE_NAME_MAX_CHARS = 100;

const TITLE_NOISE_EXACT = new Set([
	"article",
	"research article",
	"original article",
	"review",
	"review article",
	"letter",
	"letters",
	"brief communication",
	"communication",
	"technical note",
	"perspective",
	"commentary",
	"editorial",
	"erratum",
	"corrigendum",
	"preprint",
	"under review",
	"draft",
	"manuscript",
	"contents",
	"table of contents",
	"abstract",
	"introduction",
	"references",
	"acknowledgments",
	"acknowledgements",
	"appendix",
	"supplementary material",
	"supplementary information",
	"nature",
	"science",
	"nature communications",
	"pnas",
	"proceedings",
	"untitled",
	"powerpoint presentation",
	"latex",
]);

const TITLE_NOISE_PREFIX_RE = /^(?:arxiv:|doi:|https?:\/\/|issn\b|isbn\b|vol\.?\s*\d|volume\s+\d|pp\.?\s*\d|pages?\s*\d|published\s+(?:online|in|as)\b|accepted\s+(?:at|for)\b|submitted\s+to\b|copyright\b|©|microsoft\s+word\s*-)/i;

function stripInlineDecorations(raw: string): string {
	let s = raw.trim();
	// Strip leading markdown heading markers if any
	s = s.replace(/^#{1,6}\s+/, "");
	// Markdown links [label](url) -> label
	s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
	// Inline code / bold / italic
	s = s.replace(/`([^`]*)`/g, "$1");
	s = s.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/__([^_]+)__/g, "$1");
	s = s.replace(/\*([^*]+)\*/g, "$1").replace(/_([^_]+)_/g, "$1");
	// LaTeX math delimiters
	s = s.replace(/\$\$([^$]+)\$\$/g, "$1").replace(/\$([^$]+)\$/g, "$1");
	// Common LaTeX text wrappers \cmd{inner} -> inner
	for (let i = 0; i < 3; i++) {
		s = s.replace(/\\(?:text|mathrm|mathbf|textbf|textit|emph|mathsf|mathtt|mathcal|title)\{([^{}]*)\}/g, "$1");
	}
	// Remaining LaTeX commands without braces
	s = s.replace(/\\[a-zA-Z]+\s*/g, " ");
	return s;
}

export function sanitizeArchiveBaseName(raw: string): string {
	let s = stripInlineDecorations(raw);
	// Normalize colons to " - "
	s = s.replace(/\s*[:：]\s*/g, " - ");
	// Remove cross-platform illegal characters and control chars
	s = s.replace(/[\\/*?"<>|\x00-\x1f\x7f]/g, "");
	// Collapse whitespace
	s = s.replace(/\s+/g, " ").trim();
	// Strip trailing dots and spaces (Windows requirement)
	s = s.replace(/[. ]+$/, "").trim();
	// Truncate to max chars
	if (s.length > ARCHIVE_BASE_NAME_MAX_CHARS) {
		s = s.slice(0, ARCHIVE_BASE_NAME_MAX_CHARS).replace(/[. ]+$/, "").trim();
	}
	if (!s) return "Untitled";
	if (WINDOWS_RESERVED_NAME_RE.test(s)) {
		const suffix = " _";
		const maxBase = ARCHIVE_BASE_NAME_MAX_CHARS - suffix.length;
		s = `${s.slice(0, maxBase)}${suffix}`;
	}
	return s;
}

function isNoiseTitleCandidate(raw: string): boolean {
	const cleaned = stripInlineDecorations(raw).replace(/\s+/g, " ").trim();
	if (cleaned.length < 4) return true;
	const alnumCjk = cleaned.match(/[a-zA-Z0-9\u4e00-\u9fff]/g);
	if (!alnumCjk || alnumCjk.length < 2) return true;
	// Pure numbers / punctuation
	if (/^[\d\s.,\-:;()[\]/]+$/.test(cleaned)) return true;
	const lower = cleaned.toLowerCase();
	if (TITLE_NOISE_EXACT.has(lower)) return true;
	if (TITLE_NOISE_PREFIX_RE.test(cleaned)) return true;
	return false;
}

export function extractPaperTitleFromPages(
	pages: readonly MineruPageEntry[],
	sourcePath: string,
	submittedName?: string,
): string {
	const fallbackName = submittedName ?? path.basename(sourcePath);
	const stem = path.basename(fallbackName, path.extname(fallbackName));
	if (!isMineruPdfPath(sourcePath)) {
		return sanitizeArchiveBaseName(stem);
	}
	const frontPages = pages.slice(0, 2);
	const h1Candidates: string[] = [];
	const h2Candidates: string[] = [];
	for (const page of frontPages) {
		const lines = page.markdown.replace(/\r\n/g, "\n").split("\n");
		for (const line of lines) {
			const trimmed = line.trim();
			const h1 = /^#\s+(.+?)\s*$/.exec(trimmed);
			if (h1?.[1]) {
				h1Candidates.push(h1[1]);
				continue;
			}
			const h2 = /^##\s+(.+?)\s*$/.exec(trimmed);
			if (h2?.[1]) {
				h2Candidates.push(h2[1]);
			}
		}
	}
	for (const candidate of [...h1Candidates, ...h2Candidates]) {
		if (!isNoiseTitleCandidate(candidate)) {
			return sanitizeArchiveBaseName(candidate);
		}
	}
	return sanitizeArchiveBaseName(stem);
}

const ARCHIVE_INDEX_FILE = ".archive-index.json";

async function readArchiveIndex(cacheRoot: string): Promise<Record<string, string>> {
	try {
		const raw = await fs.readFile(path.join(cacheRoot, ARCHIVE_INDEX_FILE), "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
			if (isValidMineruCacheKey(k) && isSafeArchiveFilename(v) && !v.startsWith(".")) {
				out[k] = v;
			}
		}
		return out;
	} catch {
		return {};
	}
}

async function writeArchiveIndex(cacheRoot: string, index: Record<string, string>): Promise<void> {
	try {
		await fs.mkdir(cacheRoot, { recursive: true });
		const indexPath = path.join(cacheRoot, ARCHIVE_INDEX_FILE);
		const tmpPath = path.join(cacheRoot, `.archive-index.tmp-${randomUUID()}`);
		await fs.writeFile(tmpPath, JSON.stringify(index, null, 2), "utf8");
		await fs.rename(tmpPath, indexPath);
	} catch {
		/* best-effort index persistence */
	}
}

async function metaMatchesCacheKey(entryDir: string, sha256: string, tier: MineruTier): Promise<boolean> {
	try {
		const raw = await fs.readFile(path.join(entryDir, "meta.json"), "utf8");
		const parsed = JSON.parse(raw) as Partial<MineruCacheMeta>;
		return parsed?.version === 1 && parsed.sha256 === sha256 && parsed.tier === tier && parsed.parser === "mineru";
	} catch {
		return false;
	}
}

async function rebuildArchiveIndex(cacheRoot: string): Promise<Record<string, string>> {
	const index: Record<string, string> = {};
	let entries: fsSync.Dirent[];
	try {
		entries = await fs.readdir(cacheRoot, { withFileTypes: true });
	} catch {
		return index;
	}
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name.startsWith(".staging-")) continue;
		const entryDir = path.join(cacheRoot, entry.name);
		try {
			const raw = await fs.readFile(path.join(entryDir, "meta.json"), "utf8");
			const parsed = JSON.parse(raw) as Partial<MineruCacheMeta>;
			if (
				parsed?.version === 1 &&
				typeof parsed.sha256 === "string" &&
				isMineruTier(parsed.tier) &&
				parsed.parser === "mineru"
			) {
				const key = `${parsed.sha256}_${parsed.tier}`;
				if (isValidMineruCacheKey(key)) {
					index[key] = entry.name;
				}
			}
		} catch {
			/* skip invalid dirs */
		}
	}
	await writeArchiveIndex(cacheRoot, index);
	return index;
}

export async function resolveArchiveDirByCacheKey(cacheRoot: string, cacheKey: string): Promise<string | null> {
	if (!isValidMineruCacheKey(cacheKey)) return null;
	const resolvedRoot = path.resolve(cacheRoot);
	const [sha256Raw, tier] = cacheKey.split("_") as [string, string];
	const sha256 = sha256Raw.toLowerCase();
	if (!isMineruTier(tier)) return null;

	// 1. Try lightweight index
	const index = await readArchiveIndex(resolvedRoot);
	const indexedName = index[cacheKey];
	if (indexedName) {
		const candidate = path.resolve(resolvedRoot, indexedName);
		if (path.dirname(candidate) === resolvedRoot && (await metaMatchesCacheKey(candidate, sha256, tier))) {
			return candidate;
		}
	}

	// 2. Fast path for legacy <sha256>_<tier> dir
	const legacyCandidate = path.resolve(resolvedRoot, cacheKey);
	if (path.dirname(legacyCandidate) === resolvedRoot && (await metaMatchesCacheKey(legacyCandidate, sha256, tier))) {
		index[cacheKey] = cacheKey;
		await writeArchiveIndex(resolvedRoot, index);
		return legacyCandidate;
	}

	// 3. Self-healing scan across all subdirs
	const rebuilt = await rebuildArchiveIndex(resolvedRoot);
	const healedName = rebuilt[cacheKey];
	if (!healedName) return null;
	const healedDir = path.resolve(resolvedRoot, healedName);
	return path.dirname(healedDir) === resolvedRoot ? healedDir : null;
}

export async function readValidMineruCache(
	cacheDir: string,
	expectedSha256: string,
	expectedTier: MineruTier,
): Promise<{
	meta: MineruCacheMeta;
	pages: MineruPageEntry[];
	markdown: string;
	imagesDir?: string;
	markdownFile: string;
	originalFile?: string;
	layoutIndex?: PaperLayoutIndex;
} | null> {
	try {
		const metaRaw = await fs.readFile(path.join(cacheDir, "meta.json"), "utf8");
		const meta = JSON.parse(metaRaw) as MineruCacheMeta;
		if (
			meta?.version !== 1 ||
			meta.sha256 !== expectedSha256 ||
			meta.tier !== expectedTier ||
			meta.parser !== "mineru" ||
			!Number.isInteger(meta.pageCount) ||
			meta.pageCount < 0 ||
			!Array.isArray(meta.sourcePaths) ||
			!Array.isArray(meta.imageFiles)
		) {
			return null;
		}
		const markdownFile = isSafeArchiveFilename(meta.markdownFile) ? meta.markdownFile : "markdown.md";
		const markdown = await fs.readFile(path.join(cacheDir, markdownFile), "utf8");
		const pagesParsed = JSON.parse(await fs.readFile(path.join(cacheDir, "pages.json"), "utf8")) as {
			pageCount?: number;
			pages?: MineruPageEntry[];
		};
		if (!Array.isArray(pagesParsed?.pages)) return null;
		const pages = pagesParsed.pages;
		const referenced = new Set<string>([...meta.imageFiles, ...extractImageRefs(markdown)]);
		for (const page of pages) {
			if (
				!page ||
				!Number.isInteger(page.page) ||
				page.page < 1 ||
				typeof page.markdown !== "string" ||
				!Array.isArray(page.images)
			) {
				return null;
			}
			for (const img of page.images) referenced.add(img);
			for (const img of extractImageRefs(page.markdown)) referenced.add(img);
		}
		if (!(await verifyAssetFiles(cacheDir, [...referenced]))) return null;
		const imagesDirCandidate = path.join(cacheDir, "images");
		let imagesDir: string | undefined;
		try {
			const entries = await fs.readdir(imagesDirCandidate);
			if (entries.length > 0) imagesDir = imagesDirCandidate;
		} catch {
			/* no images dir */
		}
		let originalFile: string | undefined;
		if (isSafeArchiveFilename(meta.originalFile)) {
			try {
				const st = await fs.stat(path.join(cacheDir, meta.originalFile));
				if (st.isFile() && st.size > 0) originalFile = meta.originalFile;
			} catch {
				/* archived original missing */
			}
		}
		let layoutIndex: PaperLayoutIndex | null = null;
		try { layoutIndex = parsePaperLayoutIndex(JSON.parse(await fs.readFile(path.join(cacheDir, "blocks.json"), "utf8"))); }
		catch { /* An optional missing/invalid index does not invalidate a legacy archive. */ }
		return { meta, pages, markdown, imagesDir, markdownFile, ...(layoutIndex ? { layoutIndex } : {}), ...(originalFile ? { originalFile } : {}) };
	} catch {
		return null;
	}
}

async function appendSourcePathToMeta(cacheDir: string, meta: MineruCacheMeta, sourcePath: string): Promise<MineruCacheMeta> {
	if (meta.sourcePaths.includes(sourcePath)) return meta;
	const updated: MineruCacheMeta = {
		...meta,
		sourcePaths: [...meta.sourcePaths, sourcePath],
		updatedAt: new Date().toISOString(),
	};
	const metaPath = path.join(cacheDir, "meta.json");
	const tmpPath = path.join(cacheDir, `.meta.json.tmp-${randomUUID()}`);
	await fs.writeFile(tmpPath, JSON.stringify(updated, null, 2), "utf8");
	await fs.rename(tmpPath, metaPath);
	return updated;
}

async function readExistingSourcePaths(entryDir: string, sha256: string, tier: MineruTier): Promise<string[]> {
	try {
		const raw = await fs.readFile(path.join(entryDir, "meta.json"), "utf8");
		const parsed = JSON.parse(raw) as Partial<MineruCacheMeta>;
		if (
			parsed?.version === 1 &&
			parsed.sha256 === sha256 &&
			parsed.tier === tier &&
			Array.isArray(parsed.sourcePaths)
		) {
			return parsed.sourcePaths.filter((p): p is string => typeof p === "string" && p.length > 0);
		}
	} catch {
		/* ignore missing or unreadable prior meta */
	}
	return [];
}

function resolveCacheEntryDir(cacheRoot: string, cacheKey: string): string | null {
	if (!isValidMineruCacheKey(cacheKey)) return null;
	const resolvedRoot = path.resolve(cacheRoot);
	const entryDir = path.resolve(resolvedRoot, cacheKey);
	if (path.dirname(entryDir) !== resolvedRoot || !entryDir.startsWith(resolvedRoot + path.sep)) return null;
	return entryDir;
}

/** Read a single cache entry's metadata if valid on disk. */
export async function readMineruCacheEntryMeta(cacheKey: string, cacheDir?: string): Promise<MineruCacheMeta | null> {
	const resolved = await resolveMineruArchiveArtifacts(cacheKey, cacheDir);
	return resolved ? resolved.meta : null;
}

export interface ResolvedMineruArchiveArtifacts {
	cacheDir: string;
	markdownPath: string;
	pagesJsonPath: string;
	imagesDir?: string;
	originalPath?: string;
	meta: MineruCacheMeta;
}

/** Resolve a valid archive's on-disk directory and artifact paths by `cacheKey`. */
export async function resolveMineruArchiveArtifacts(
	cacheKey: string,
	cacheDir?: string,
): Promise<ResolvedMineruArchiveArtifacts | null> {
	const cacheRoot = path.resolve(cacheDir ?? PATHS.mineruCache);
	const entryDir = await resolveArchiveDirByCacheKey(cacheRoot, cacheKey);
	if (!entryDir) return null;
	const [sha256, tier] = cacheKey.split("_") as [string, string];
	if (!sha256 || !isMineruTier(tier)) return null;
	const valid = await readValidMineruCache(entryDir, sha256.toLowerCase(), tier);
	if (!valid) return null;
	return {
		cacheDir: entryDir,
		markdownPath: path.join(entryDir, valid.markdownFile),
		pagesJsonPath: path.join(entryDir, "pages.json"),
		...(valid.imagesDir ? { imagesDir: valid.imagesDir } : {}),
		...(valid.originalFile ? { originalPath: path.join(entryDir, valid.originalFile) } : {}),
		meta: valid.meta,
	};
}

export interface MineruLayoutCacheOptions {
	cacheDir?: string;
	settings?: MineruSettings;
	abortSignal?: AbortSignal;
}

async function accessMineruLayoutCache(cacheKey: string, materialize: boolean, opts: MineruLayoutCacheOptions): Promise<boolean> {
	const archive = await resolveMineruArchiveArtifacts(cacheKey, opts.cacheDir);
	if (!archive?.originalPath || !isMineruPdfPath(archive.originalPath)) return false;
	const executor = mineruRunnerOverride.current ?? spawnMineruBridge;
	const env = resolveMineruEnvironment(opts.settings ?? {});
	if (!env && !mineruRunnerOverride.current) return false;
	const signal = AbortSignal.any([AbortSignal.timeout(materialize ? 30_000 : 5_000), ...(opts.abortSignal ? [opts.abortSignal] : [])]);
	try {
		const result = await executor({
			sourcePath: archive.originalPath,
			stagingDir: archive.cacheDir,
			tier: archive.meta.tier,
			sha256: archive.meta.sha256,
			expectedPageCount: archive.meta.pageCount,
			mode: materialize ? "materialize-layout" : "probe-layout",
			preferServer: false,
			autoStartServer: false,
		}, { pythonPath: env?.pythonPath ?? "test-python", scriptPath: BRIDGE_SCRIPT_PATH, signal });
		if (!result.ok || !result.layoutAvailable) return false;
		if (!materialize) return true;
		const valid = await readValidMineruCache(archive.cacheDir, archive.meta.sha256, archive.meta.tier);
		if (valid?.layoutIndex) emit("mineru-changed", {});
		return !!valid?.layoutIndex;
	} catch { return false; }
}

/** Bounded, read-only probe; never starts a daemon or runs MinerU models. */
export function inspectMineruLayoutCache(cacheKey: string, opts: MineruLayoutCacheOptions = {}): Promise<boolean> {
	return accessMineruLayoutCache(cacheKey, false, opts);
}

/** Explicit cache-only companion publication, for the authorized upgrade service. */
export function materializeMineruLayoutFromCache(cacheKey: string, opts: MineruLayoutCacheOptions = {}): Promise<boolean> {
	return accessMineruLayoutCache(cacheKey, true, opts);
}

/** List all valid MinerU cache entries under `cacheDir` (newest updated first). */
export async function listMineruCacheEntries(cacheDir?: string): Promise<MineruCacheEntrySummary[]> {
	const cacheRoot = path.resolve(cacheDir ?? PATHS.mineruCache);
	let entries: fsSync.Dirent[];
	try {
		entries = await fs.readdir(cacheRoot, { withFileTypes: true });
	} catch {
		return [];
	}
	const results: MineruCacheEntrySummary[] = [];
	const seenKeys = new Set<string>();
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name.startsWith(".staging-")) continue;
		const entryDir = path.resolve(cacheRoot, entry.name);
		if (path.dirname(entryDir) !== cacheRoot) continue;
		let rawMeta: Partial<MineruCacheMeta>;
		try {
			rawMeta = JSON.parse(await fs.readFile(path.join(entryDir, "meta.json"), "utf8")) as Partial<MineruCacheMeta>;
		} catch {
			continue;
		}
		if (typeof rawMeta?.sha256 !== "string" || !isMineruTier(rawMeta.tier)) continue;
		const cacheKey = `${rawMeta.sha256.toLowerCase()}_${rawMeta.tier}`;
		if (!isValidMineruCacheKey(cacheKey) || seenKeys.has(cacheKey)) continue;
		const valid = await readValidMineruCache(entryDir, rawMeta.sha256.toLowerCase(), rawMeta.tier);
		if (!valid) continue;
		seenKeys.add(cacheKey);
		results.push({
			cacheKey,
			sha256: valid.meta.sha256,
			tier: valid.meta.tier,
			backend: valid.meta.backend,
			pageCount: valid.meta.pageCount,
			sourcePaths: valid.meta.sourcePaths,
			imageCount: valid.meta.imageFiles.length,
			createdAt: valid.meta.createdAt,
			updatedAt: valid.meta.updatedAt,
			...(valid.meta.title ? { title: valid.meta.title } : {}),
			dirName: entry.name,
			archiveDir: entryDir,
			markdownFile: valid.markdownFile,
			...(valid.originalFile ? { originalFile: valid.originalFile } : {}),
			hasOriginal: Boolean(valid.originalFile),
			hasLayoutIndex: Boolean(valid.layoutIndex),
			...(valid.meta.origin ? { origin: valid.meta.origin } : {}),
			...(valid.meta.submittedName ? { submittedName: valid.meta.submittedName } : {}),
		});
	}
	return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Delete a validated MinerU cache/archive directory by `cacheKey`. Returns true if removed. */
export async function deleteMineruCacheEntry(cacheKey: string, cacheDir?: string): Promise<boolean> {
	const cacheRoot = path.resolve(cacheDir ?? PATHS.mineruCache);
	const entryDir = await resolveArchiveDirByCacheKey(cacheRoot, cacheKey);
	if (!entryDir) return false;
	try {
		const stat = await fs.stat(entryDir);
		if (!stat.isDirectory()) return false;
	} catch {
		return false;
	}
	invalidateArchiveFigureCalibration(cacheKey, cacheDir);
	await fs.rm(entryDir, { recursive: true, force: true });
	const index = await readArchiveIndex(cacheRoot);
	if (index[cacheKey]) {
		delete index[cacheKey];
		await writeArchiveIndex(cacheRoot, index);
	}
	emit("mineru-changed", {});
	return true;
}

export type MineruPathCacheInspection =
	| { status: "cached"; cacheKey: string; tier: MineruTier; pageCount: number }
	| { status: "running"; cacheKey: string; tier: MineruTier }
	| { status: "idle"; cacheKey: string; tier: MineruTier }
	| { status: "unsupported" }
	| { status: "unavailable" };

/** Inspect whether a local file already has a valid cache entry or active flight without running MinerU. */
export async function inspectMineruPathCache(
	sourcePath: string,
	settings: MineruSettings = {},
	opts: { cacheDir?: string; abortSignal?: AbortSignal } = {},
): Promise<MineruPathCacheInspection> {
	if (!isMineruSupportedPath(sourcePath)) return { status: "unsupported" };
	try {
		const stat = await fs.stat(sourcePath);
		if (!stat.isFile() || stat.size === 0) return { status: "unavailable" };
	} catch {
		return { status: "unavailable" };
	}
	const configuredTier = isMineruTier(settings.tier) ? settings.tier : DEFAULT_MINERU_SETTINGS.tier;
	const effectiveTier = effectiveMineruTierForPath(sourcePath, configuredTier);
	const cacheRoot = path.resolve(opts.cacheDir ?? PATHS.mineruCache);
	const sha256 = await hashFileSha256(sourcePath, opts.abortSignal);
	const cacheKey = `${sha256}_${effectiveTier}`;
	const flightKey = `${cacheRoot}::${cacheKey}`;
	if (inFlightMap().has(flightKey)) {
		return { status: "running", cacheKey, tier: effectiveTier };
	}
	const entryDir = await resolveArchiveDirByCacheKey(cacheRoot, cacheKey);
	if (entryDir) {
		const cached = await readValidMineruCache(entryDir, sha256, effectiveTier);
		if (cached) {
			return { status: "cached", cacheKey, tier: effectiveTier, pageCount: cached.meta.pageCount };
		}
	}
	return { status: "idle", cacheKey, tier: effectiveTier };
}

export interface PrepareMineruOptions {
	cacheDir?: string;
	abortSignal?: AbortSignal;
	maxPages?: number;
	/** Skip existing valid disk cache and atomically replace it with a fresh parse. */
	force?: boolean;
	/** Record `sourcePath` in `meta.json` (true for learner filesystem paths; false for HTTP upload temp files). */
	recordSourcePath?: boolean;
	/** Additional sourcePaths to preserve (e.g. when re-parsing from an archived original at a new tier). */
	seedSourcePaths?: string[];
	/** Origin of this parse archive ("local" filesystem path or "upload" browser upload). */
	origin?: MineruArchiveOrigin;
	/** Original filename when `sourcePath` is a sanitized upload temp path. */
	submittedName?: string;
	executor?: MineruBridgeExecutor;
	onActivity?: (line: string) => void;
	onProgress?: (progress: MineruProgress) => void;
	allowAmbientInTest?: boolean;
}

function mapFailureReason(code: string): Extract<MineruPrepareResult, { ok: false }>["reason"] {
	if (code === "too_long") return "too_long";
	if (code === "encrypted") return "encrypted";
	if (code === "corrupt") return "corrupt";
	if (code === "unsupported") return "unsupported";
	return "failed";
}

async function pathExists(p: string): Promise<boolean> {
	try {
		await fs.stat(p);
		return true;
	} catch {
		return false;
	}
}

async function readMetaSha256(entryDir: string): Promise<string | null> {
	try {
		const raw = await fs.readFile(path.join(entryDir, "meta.json"), "utf8");
		const parsed = JSON.parse(raw) as Partial<MineruCacheMeta>;
		return typeof parsed?.sha256 === "string" ? parsed.sha256.toLowerCase() : null;
	} catch {
		return null;
	}
}

async function resolveTargetArchiveDirName(
	cacheRoot: string,
	baseName: string,
	sha256: string,
	tier: MineruTier,
): Promise<string> {
	const cacheKey = `${sha256}_${tier}`;
	const cleanPath = path.join(cacheRoot, baseName);
	if (!(await pathExists(cleanPath)) || (await metaMatchesCacheKey(cleanPath, sha256, tier))) {
		return baseName;
	}
	const collidingSha = await readMetaSha256(cleanPath);
	const disambiguated =
		collidingSha === sha256 ? `${baseName} (${tier})` : `${baseName} (${sha256.slice(0, 6)})`;
	const disambiguatedPath = path.join(cacheRoot, disambiguated);
	if (!(await pathExists(disambiguatedPath)) || (await metaMatchesCacheKey(disambiguatedPath, sha256, tier))) {
		return disambiguated;
	}
	for (let i = 2; i < 1000; i++) {
		const numbered = `${disambiguated} (${i})`;
		const numberedPath = path.join(cacheRoot, numbered);
		if (!(await pathExists(numberedPath)) || (await metaMatchesCacheKey(numberedPath, sha256, tier))) {
			return numbered;
		}
	}
	return cacheKey;
}

export async function prepareMineruDocument(
	sourcePath: string,
	settings: MineruSettings = {},
	opts: PrepareMineruOptions = {},
): Promise<MineruPrepareResult> {
	const enabled = settings.enabled ?? DEFAULT_MINERU_SETTINGS.enabled;
	if (!enabled) {
		return { ok: false, reason: "disabled", error: "MinerU preprocessing is disabled in Settings → Agent → Tools." };
	}
	if (!isMineruSupportedPath(sourcePath)) {
		return { ok: false, reason: "unsupported", error: `Unsupported format for MinerU: ${path.basename(sourcePath)}` };
	}
	opts.abortSignal?.throwIfAborted();

	const configuredTier = isMineruTier(settings.tier) ? settings.tier : DEFAULT_MINERU_SETTINGS.tier;
	const effectiveTier = effectiveMineruTierForPath(sourcePath, configuredTier);
	const autoStartServer = settings.autoStartServer ?? DEFAULT_MINERU_SETTINGS.autoStartServer;
	const cacheRoot = path.resolve(opts.cacheDir ?? PATHS.mineruCache);
	const sha256 = await hashFileSha256(sourcePath, opts.abortSignal);
	const cacheKey = `${sha256}_${effectiveTier}`;
	const existingDir = await resolveArchiveDirByCacheKey(cacheRoot, cacheKey);
	const recordSource = opts.recordSourcePath !== false;
	const force = opts.force === true;

	// Fast path: valid cache hit on disk (skipped when force re-parsing).
	if (!force && existingDir) {
		const cached = await readValidMineruCache(existingDir, sha256, effectiveTier);
		if (cached) {
			if (opts.maxPages !== undefined && cached.meta.pageCount > opts.maxPages) {
				return {
					ok: false,
					reason: "too_long",
					error: `Too long. Max ${opts.maxPages.toLocaleString("en-US")} pages.`,
					pageCount: cached.meta.pageCount,
				};
			}
			const meta = recordSource ? await appendSourcePathToMeta(existingDir, cached.meta, sourcePath) : cached.meta;
			return {
				ok: true,
				hit: true,
				cacheKey,
				cacheDir: existingDir,
				markdownPath: path.join(existingDir, cached.markdownFile),
				pagesJsonPath: path.join(existingDir, "pages.json"),
				...(cached.imagesDir ? { imagesDir: cached.imagesDir } : {}),
				...(cached.originalFile ? { originalPath: path.join(existingDir, cached.originalFile) } : {}),
				meta,
				pages: cached.pages,
				markdown: cached.markdown,
				notices: [],
			};
		}
	}

	const executor = opts.executor ?? mineruRunnerOverride.current;
	const env = executor ? { pythonPath: settings.pythonPath ?? "mineru-injected" } : resolveMineruEnvironment(settings, { allowAmbientInTest: opts.allowAmbientInTest });
	if (!env) {
		return {
			ok: false,
			reason: "unavailable",
			error: "MinerU is not installed or configured on this machine.",
		};
	}

	const runExec = executor ?? spawnMineruBridge;
	const flightKey = `${cacheRoot}::${cacheKey}`;
	const flights = inFlightMap();
	if (force) {
		const existing = flights.get(flightKey);
		if (existing) {
			await Promise.race([
				existing.promise.catch(() => undefined),
				...(opts.abortSignal
					? [
							new Promise<never>((_, reject) => {
								if (opts.abortSignal!.aborted) reject(opts.abortSignal!.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }));
								else opts.abortSignal!.addEventListener("abort", () => reject(opts.abortSignal!.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
							}),
						]
					: []),
			]);
		}
	}
	let flight = flights.get(flightKey);
	if (!flight) {
		const controller = new AbortController();
		const runPromise = (async (): Promise<MineruPrepareResult> => {
			// Re-check disk cache once inside single-flight in case another worker just promoted it.
			const currentExistingDir = await resolveArchiveDirByCacheKey(cacheRoot, cacheKey);
			if (!force && currentExistingDir) {
				const rechecked = await readValidMineruCache(currentExistingDir, sha256, effectiveTier);
				if (rechecked) {
					if (opts.maxPages !== undefined && rechecked.meta.pageCount > opts.maxPages) {
						return {
							ok: false,
							reason: "too_long",
							error: `Too long. Max ${opts.maxPages.toLocaleString("en-US")} pages.`,
							pageCount: rechecked.meta.pageCount,
						};
					}
					return {
						ok: true,
						hit: true,
						cacheKey,
						cacheDir: currentExistingDir,
						markdownPath: path.join(currentExistingDir, rechecked.markdownFile),
						pagesJsonPath: path.join(currentExistingDir, "pages.json"),
						...(rechecked.imagesDir ? { imagesDir: rechecked.imagesDir } : {}),
						...(rechecked.originalFile ? { originalPath: path.join(currentExistingDir, rechecked.originalFile) } : {}),
						meta: rechecked.meta,
						pages: rechecked.pages,
						markdown: rechecked.markdown,
						notices: [],
					};
				}
			}

			const priorSources = force && currentExistingDir ? await readExistingSourcePaths(currentExistingDir, sha256, effectiveTier) : [];
			await fs.mkdir(cacheRoot, { recursive: true });
			const stagingDir = path.join(cacheRoot, `.staging-${cacheKey}-${randomUUID()}`);
			await fs.mkdir(stagingDir, { recursive: true });

			try {
				const emitProgress = (progress: MineruProgress) => {
					opts.onProgress?.(progress);
					opts.onActivity?.(formatMineruProgressActivity(effectiveTier, progress));
				};
				opts.onActivity?.(`mineru (${effectiveTier}): preprocessing`);
				const bridgeResp = await runExec(
					{
						sourcePath,
						stagingDir,
						tier: effectiveTier,
						preferServer: true,
						autoStartServer,
						maxPages: opts.maxPages ?? null,
					},
					{ pythonPath: env.pythonPath, scriptPath: BRIDGE_SCRIPT_PATH, signal: controller.signal, onProgress: emitProgress },
				);

				if (!bridgeResp.ok) {
					return {
						ok: false,
						reason: mapFailureReason(bridgeResp.code),
						error: bridgeResp.error,
						...(bridgeResp.pageCount !== undefined ? { pageCount: bridgeResp.pageCount } : {}),
					};
				}

				// Extract paper title from staged pages.json and rename markdown.md -> <baseName>.md
				let stagedPages: MineruPageEntry[] = [];
				try {
					const pagesRaw = JSON.parse(await fs.readFile(path.join(stagingDir, "pages.json"), "utf8")) as {
						pages?: MineruPageEntry[];
					};
					if (Array.isArray(pagesRaw?.pages)) stagedPages = pagesRaw.pages;
				} catch {
					/* validated below */
				}
				const submittedName = opts.submittedName ?? path.basename(sourcePath);
				const baseName = extractPaperTitleFromPages(stagedPages, sourcePath, submittedName);
				const markdownFile = `${baseName}.md`;
				if (markdownFile !== "markdown.md") {
					try {
						await fs.rename(path.join(stagingDir, "markdown.md"), path.join(stagingDir, markdownFile));
					} catch {
						/* validated below */
					}
				}
				const rawExt = path.extname(submittedName) || path.extname(sourcePath);
				const safeExt = rawExt && !/[\\/\0]/.test(rawExt) ? rawExt : "";
				const originalFile = safeExt ? `${baseName}${safeExt}` : baseName;
				await fs.copyFile(sourcePath, path.join(stagingDir, originalFile));

				const isLegacyExisting = currentExistingDir ? path.basename(currentExistingDir) === cacheKey : false;
				const targetDirName =
					currentExistingDir && !isLegacyExisting
						? path.basename(currentExistingDir)
						: await resolveTargetArchiveDirName(cacheRoot, baseName, sha256, effectiveTier);
				const targetDir = path.join(cacheRoot, targetDirName);

				const now = new Date().toISOString();
				const sourcePaths = recordSource
					? Array.from(new Set([...(opts.seedSourcePaths ?? []), ...priorSources, sourcePath]))
					: Array.from(new Set([...(opts.seedSourcePaths ?? []), ...priorSources]));
				const meta: MineruCacheMeta = {
					version: 1,
					sha256,
					tier: effectiveTier,
					parser: "mineru",
					backend: bridgeResp.backend,
					pageCount: bridgeResp.pageCount,
					sourcePaths,
					imageFiles: bridgeResp.imageFiles,
					createdAt: now,
					updatedAt: now,
					dirName: targetDirName,
					markdownFile,
					originalFile,
					origin: opts.origin ?? (recordSource ? "local" : "upload"),
					title: baseName,
					submittedName,
				};
				await fs.writeFile(path.join(stagingDir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");

				const stagedValid = await readValidMineruCache(stagingDir, sha256, effectiveTier);
				if (!stagedValid || !stagedValid.originalFile) {
					return {
						ok: false,
						reason: "failed",
						error: "MinerU produced incomplete cache outputs (missing Markdown, pages, or images).",
					};
				}

				// Replace any previously corrupt/existing archive directory and promote staging atomically.
				if (force) {
					invalidateArchiveFigureCalibration(cacheKey, cacheRoot);
				}
				await fs.rm(targetDir, { recursive: true, force: true });
				try {
					await fs.rename(stagingDir, targetDir);
				} catch {
					const raced = await readValidMineruCache(targetDir, sha256, effectiveTier);
					if (!raced) throw new Error("Failed to promote MinerU cache entry.");
				}
				if (currentExistingDir && path.resolve(currentExistingDir) !== path.resolve(targetDir)) {
					await fs.rm(currentExistingDir, { recursive: true, force: true }).catch(() => undefined);
				}

				const index = await readArchiveIndex(cacheRoot);
				index[cacheKey] = targetDirName;
				await writeArchiveIndex(cacheRoot, index);

				const finalLoaded = (await readValidMineruCache(targetDir, sha256, effectiveTier)) ?? stagedValid;
				emit("mineru-changed", {});
				return {
					ok: true,
					hit: false,
					cacheKey,
					cacheDir: targetDir,
					markdownPath: path.join(targetDir, finalLoaded.markdownFile),
					pagesJsonPath: path.join(targetDir, "pages.json"),
					...(finalLoaded.imagesDir ? { imagesDir: finalLoaded.imagesDir } : {}),
					...(finalLoaded.originalFile ? { originalPath: path.join(targetDir, finalLoaded.originalFile) } : {}),
					meta: finalLoaded.meta,
					pages: finalLoaded.pages,
					markdown: finalLoaded.markdown,
					notices: bridgeResp.notices ?? [],
				};
			} catch (err) {
				if (err instanceof Error && err.name === "AbortError") {
					return { ok: false, reason: "aborted", error: "MinerU preprocessing aborted." };
				}
				return { ok: false, reason: "failed", error: err instanceof Error ? err.message : String(err) };
			} finally {
				await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
			}
		})();

		flight = { promise: runPromise, waiters: 0, controller };
		flights.set(flightKey, flight);
		void runPromise.finally(() => {
			if (flights.get(flightKey) === flight) flights.delete(flightKey);
		});
	}

	flight.waiters++;
	const signal = opts.abortSignal;
	let abortedHere = false;
	const onCallerAbort = () => {
		abortedHere = true;
		flight!.waiters = Math.max(0, flight!.waiters - 1);
		if (flight!.waiters === 0) flight!.controller.abort();
	};
	signal?.addEventListener("abort", onCallerAbort, { once: true });

	try {
		if (signal?.aborted) {
			onCallerAbort();
			signal.throwIfAborted();
		}
		const result = await Promise.race([
			flight.promise,
			...(signal
				? [
						new Promise<never>((_, reject) => {
							if (signal.aborted) reject(signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }));
							else signal.addEventListener("abort", () => reject(signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
						}),
					]
				: []),
		]);
		if (result.ok && recordSource) {
			const updatedMeta = await appendSourcePathToMeta(result.cacheDir, result.meta, sourcePath);
			return { ...result, meta: updatedMeta };
		}
		return result;
	} finally {
		signal?.removeEventListener("abort", onCallerAbort);
		if (!abortedHere) flight.waiters = Math.max(0, flight.waiters - 1);
	}
}

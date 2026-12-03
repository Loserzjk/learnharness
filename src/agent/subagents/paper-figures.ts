/**
 * Paper Figure Index vision calibration engine, dual persistence adapter, and
 * process-wide single-flight + bounded-concurrency coordinator.
 *
 * Layer boundary: lives under `src/agent/` — never imports `src/server/` or
 * `src/store/`. Server-side vision engine resolution is injected via
 * `setPaperFigureVisionEngineResolver`, and external-paper persistence uses
 * the caller-provided `ChatStore` port.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { normalizeContext, type AssistantMessage } from "@earendil-works/pi-ai";
import { PATHS } from "../../../config.ts";
import type { ChatSettings, PaperArtifacts } from "../../core/contracts.ts";
import { isMineruPdfPath, isValidMineruCacheKey } from "../../core/mineru.ts";
import {
	PAPER_FIGURE_INDEX_VERSION,
	normalizeFigureRelativePath,
	parseFigureReference,
	stableFigureId,
	type PaperFigureCalibrationSnapshot,
	type PaperFigureCalibrationStatus,
	type PaperFigureCategory,
	type PaperFigureEntry,
	type PaperFigureIndex,
	type PaperFigurePageCalibrationSnapshot,
	type PaperFigurePageRecord,
	type PaperFigureSource,
	type PaperFigureStatus,
	type PaperFigureUnavailableCode,
} from "../../core/paper-figures.ts";
import type { ChatStore } from "../../core/ports.ts";
import { detectSupportedImageMimeType, processImage } from "../image-processing/index.ts";
import type { PiEngine } from "../models.ts";
import { isWithin, realSourcePath } from "../tools/file-access.ts";
import { resolveSourcePath } from "../tools/fs-shared.ts";
import type { PaperDocumentIndex, PaperParagraph } from "../tools/paper-document.ts";
import { getHeadless } from "./headless.ts";
import { resolveMineruArchiveArtifacts } from "./mineru.ts";
import { createWorkerRequestScope } from "../worker-request-admission.ts";

export const PAPER_FIGURES_FILENAME = "figures.json";
const DEFAULT_CALIBRATION_CONCURRENCY = 2;
const MAX_CALIBRATION_CONCURRENCY = 3;
const DEFAULT_PDF_DPI = 150;
const MAX_PAGE_TEXT_CHARS = 12_000;
const MAX_NEIGHBOR_TEXT_CHARS = 1_500;
const MAX_SUMMARY_CHARS = 280;
const WINDOWS_RENAME_RETRIES = 12;

const IMAGE_MIME_BY_EXT: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".bmp": "image/bmp",
};

const VALID_CATEGORIES = new Set<PaperFigureCategory>(["figure", "table", "unnumbered", "decorative"]);
const VALID_STATUSES = new Set<PaperFigureStatus>(["verified", "uncertain", "unverified"]);
const VALID_SOURCES = new Set<PaperFigureSource>(["vision", "manual", "heuristic"]);

export type PaperFigureVisionEngineResolution =
	| { ok: true; engine: PiEngine; modelId: string; tier: "vision" | "strong" }
	| {
			ok: false;
			code: PaperFigureUnavailableCode;
			reason: string;
	  };

export type PaperFigureVisionEngineResolver = (opts: {
	chatSettings?: ChatSettings;
}) => Promise<PaperFigureVisionEngineResolution>;

export interface PaperFigureTarget {
	chatId: string;
	artifacts: PaperArtifacts;
	chatSettings?: ChatSettings;
	/** Required when persisting external papers (no valid `artifacts.cacheKey`). */
	chatStore?: Pick<ChatStore, "getChat" | "updatePaperFigureIndex">;
	/** Optional MinerU cache root override (defaults to `PATHS.mineruCache`). */
	cacheDir?: string;
}

export interface StartPaperFigureCalibrationOptions {
	/** Specific 1-based pages to calibrate. Defaults to uncalibrated image pages (or all when `force: true`). */
	pages?: number[];
	/** Force re-calibration even for pages that already have a persisted record. */
	force?: boolean;
	/** When forcing re-calibration, preserve `source === "manual"` entries (default: `true` for full paper, `false` for explicit single-page). */
	preserveManual?: boolean;
	/** Pages to prioritize at the front of the per-document calibration queue. */
	priorityPages?: number[];
	/** Bounded concurrent vision requests per document (default 2, max 3). */
	maxConcurrency?: number;
}

export interface WaitForPageCalibrationOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	/** Start background calibration if page is uncalibrated and no flight is running (default: true). */
	startIfNeeded?: boolean;
}

export interface WaitForPageCalibrationResult {
	status: "ready" | "failed" | "unavailable" | "timeout" | "aborted" | "not_applicable";
	index: PaperFigureIndex | null;
	reason?: string;
}

interface Deferred<T = void> {
	promise: Promise<T>;
	resolve: (value: T) => void;
}

function createDeferred<T = void>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

interface PageTaskSpec {
	page: number;
	overwriteManual: boolean;
}

interface DocumentCalibrationFlight {
	ownerKey: string;
	generation: number;
	modelId: string;
	engine: PiEngine;
	controller: AbortController;
	target: PaperFigureTarget;
	doc: PaperDocumentIndex;
	maxConcurrency: number;
	pending: PageTaskSpec[];
	running: Set<number>;
	completed: Set<number>;
	failed: Map<number, string>;
	pageWaiters: Map<number, Deferred<void>>;
	done: Deferred<void>;
	activeWorkers: number;
	settled: boolean;
}

interface PaperFigureCoordinatorState {
	resolver?: PaperFigureVisionEngineResolver;
	flights: Map<string, DocumentCalibrationFlight>;
	generations: Map<string, number>;
	writeLocks: Map<string, Promise<void>>;
}

const COORDINATOR_KEY = Symbol.for("lh.paper-figure-calibrator.v1");

function coordinatorState(): PaperFigureCoordinatorState {
	const g = globalThis as typeof globalThis & { [COORDINATOR_KEY]?: PaperFigureCoordinatorState };
	if (!g[COORDINATOR_KEY]) {
		g[COORDINATOR_KEY] = {
			flights: new Map(),
			generations: new Map(),
			writeLocks: new Map(),
		};
	}
	return g[COORDINATOR_KEY];
}

/** Test seam — overrides the server-wired vision engine resolver when set. */
export const paperFigureVisionEngineOverride: { current?: PaperFigureVisionEngineResolver } = {};

/** Wire the production vision engine resolver from `src/server/`. */
export function setPaperFigureVisionEngineResolver(resolver: PaperFigureVisionEngineResolver): void {
	coordinatorState().resolver = resolver;
}

export async function resolvePaperFigureVisionEngine(opts: {
	chatSettings?: ChatSettings;
}): Promise<PaperFigureVisionEngineResolution> {
	const resolver = paperFigureVisionEngineOverride.current ?? coordinatorState().resolver;
	if (!resolver) {
		return {
			ok: false,
			code: "no_vision_model",
			reason: "未配置支持图像输入的视觉模型（请在设置中配置 vision 槽位或支持图像的模型）。",
		};
	}
	return resolver(opts);
}

export function isManagedArchiveArtifacts(artifacts: PaperArtifacts): boolean {
	return Boolean(artifacts.cacheKey && isValidMineruCacheKey(artifacts.cacheKey));
}

export function archiveFigureOwnerKey(cacheKey: string, cacheDir?: string): string {
	return `archive:${path.resolve(cacheDir ?? PATHS.mineruCache)}::${cacheKey}`;
}

export function chatFigureOwnerKey(chatId: string): string {
	return `chat:${chatId}`;
}

export function paperFigureOwnerKey(target: Pick<PaperFigureTarget, "chatId" | "artifacts" | "cacheDir">): string {
	if (isManagedArchiveArtifacts(target.artifacts)) {
		return archiveFigureOwnerKey(target.artifacts.cacheKey!, target.cacheDir);
	}
	return chatFigureOwnerKey(target.chatId);
}

function currentGeneration(ownerKey: string): number {
	return coordinatorState().generations.get(ownerKey) ?? 0;
}

function bumpGeneration(ownerKey: string): number {
	const state = coordinatorState();
	const next = (state.generations.get(ownerKey) ?? 0) + 1;
	state.generations.set(ownerKey, next);
	return next;
}

function abortFlightForOwner(ownerKey: string, reason = "Paper figure calibration invalidated"): void {
	const state = coordinatorState();
	bumpGeneration(ownerKey);
	const flight = state.flights.get(ownerKey);
	if (!flight) return;
	state.flights.delete(ownerKey);
	flight.controller.abort(new Error(reason));
	flight.pending.length = 0;
	for (const waiter of flight.pageWaiters.values()) {
		waiter.resolve();
	}
	if (!flight.settled) {
		flight.settled = true;
		flight.done.resolve();
	}
}

/** Abort any in-flight calibration for a managed MinerU archive (called on delete & forced reparse). */
export function invalidateArchiveFigureCalibration(cacheKey: string, cacheDir?: string): void {
	if (!cacheKey) return;
	abortFlightForOwner(archiveFigureOwnerKey(cacheKey, cacheDir), `MinerU archive invalidated: ${cacheKey}`);
}

/** Abort any in-flight calibration for an external paper chat session (called on source replace / delete). */
export function invalidateChatFigureCalibration(chatId: string): void {
	if (!chatId) return;
	abortFlightForOwner(chatFigureOwnerKey(chatId), `Paper session invalidated: ${chatId}`);
}

/** Test cleanup helper: aborts all active flights and resets coordinator state (keeps server resolver). */
export function clearAllPaperFigureCalibrationsForTest(): void {
	const state = coordinatorState();
	for (const ownerKey of [...state.flights.keys()]) {
		abortFlightForOwner(ownerKey, "Test cleanup");
	}
	state.flights.clear();
	state.generations.clear();
}

// ─── Atomic persistence helpers (dual-track) ─────────────────────────────────

function sanitizePersistedEntry(rawPath: string, raw: unknown): PaperFigureEntry | null {
	if (!raw || typeof raw !== "object") return null;
	const obj = raw as Record<string, unknown>;
	const normPath = normalizeFigureRelativePath(typeof obj.path === "string" ? obj.path : rawPath);
	if (!normPath) return null;
	const page = typeof obj.page === "number" && Number.isInteger(obj.page) && obj.page >= 1 ? obj.page : 1;
	const category = VALID_CATEGORIES.has(obj.category as PaperFigureCategory)
		? (obj.category as PaperFigureCategory)
		: "figure";
	const status = VALID_STATUSES.has(obj.status as PaperFigureStatus)
		? (obj.status as PaperFigureStatus)
		: "unverified";
	const source = VALID_SOURCES.has(obj.source as PaperFigureSource)
		? (obj.source as PaperFigureSource)
		: "heuristic";
	const label = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : undefined;
	const parsed = label && (category === "figure" || category === "table") ? parseFigureReference(label) : null;
	const keys = Array.isArray(obj.keys)
		? obj.keys.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
		: parsed?.keys ?? [];
	const primaryKey =
		typeof obj.primaryKey === "string" && obj.primaryKey.trim()
			? obj.primaryKey.trim()
			: parsed?.primaryKey;
	const parentKey =
		typeof obj.parentKey === "string" && obj.parentKey.trim()
			? obj.parentKey.trim()
			: parsed?.parentKey;
	const summary = typeof obj.summary === "string" ? obj.summary.trim().slice(0, MAX_SUMMARY_CHARS) : "";

	return {
		id: stableFigureId(normPath),
		page,
		path: normPath,
		category,
		...(category === "figure" || category === "table" ? (label ? { label } : {}) : {}),
		...(category === "figure" || category === "table" ? (primaryKey ? { primaryKey } : {}) : {}),
		...(category === "figure" || category === "table" ? (parentKey ? { parentKey } : {}) : {}),
		keys: category === "figure" || category === "table" ? keys : [],
		summary,
		status,
		source,
		...(typeof obj.model === "string" && obj.model.trim() ? { model: obj.model.trim() } : {}),
		...(typeof obj.updatedAt === "string" && obj.updatedAt.trim() ? { updatedAt: obj.updatedAt.trim() } : {}),
	};
}

export function sanitizePersistedFigureIndex(raw: unknown): PaperFigureIndex | null {
	if (!raw || typeof raw !== "object") return null;
	const obj = raw as Record<string, unknown>;
	if (obj.version !== PAPER_FIGURE_INDEX_VERSION) return null;
	const rawEntries = obj.entries;
	const rawPages = obj.pages;
	if (!rawEntries || typeof rawEntries !== "object" || Array.isArray(rawEntries)) return null;

	const entries: Record<string, PaperFigureEntry> = {};
	for (const [key, value] of Object.entries(rawEntries as Record<string, unknown>)) {
		const sanitized = sanitizePersistedEntry(key, value);
		if (sanitized) entries[sanitized.path] = sanitized;
	}

	const pages: Record<string, PaperFigurePageRecord> = {};
	if (rawPages && typeof rawPages === "object" && !Array.isArray(rawPages)) {
		for (const [key, value] of Object.entries(rawPages as Record<string, unknown>)) {
			if (!value || typeof value !== "object") continue;
			const p = value as Record<string, unknown>;
			const pageNum = typeof p.page === "number" && Number.isInteger(p.page) && p.page >= 1
				? p.page
				: Number.parseInt(key, 10);
			if (!Number.isInteger(pageNum) || pageNum < 1) continue;
			if (p.status !== "completed" && p.status !== "failed") continue;
			pages[String(pageNum)] = {
				page: pageNum,
				status: p.status,
				...(typeof p.model === "string" && p.model.trim() ? { model: p.model.trim() } : {}),
				...(typeof p.usedPdf === "boolean" ? { usedPdf: p.usedPdf } : {}),
				updatedAt: typeof p.updatedAt === "string" ? p.updatedAt : new Date().toISOString(),
				...(typeof p.error === "string" && p.error.trim() ? { error: p.error.trim() } : {}),
			};
		}
	}

	return {
		version: PAPER_FIGURE_INDEX_VERSION,
		updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : new Date().toISOString(),
		entries,
		pages,
	};
}

async function writeFileAtomicAsync(targetPath: string, content: string): Promise<void> {
	const dir = path.dirname(targetPath);
	const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${randomUUID()}.tmp`);
	await fs.writeFile(tmpPath, content, "utf8");
	try {
		for (let attempt = 0; attempt <= WINDOWS_RENAME_RETRIES; attempt++) {
			try {
				await fs.rename(tmpPath, targetPath);
				return;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException)?.code;
				const retryable = code === "EPERM" || code === "EBUSY" || code === "EACCES";
				if (!retryable || attempt === WINDOWS_RENAME_RETRIES) throw err;
				await new Promise((r) => setTimeout(r, 10 * (attempt + 1)));
			}
		}
	} catch (err) {
		await fs.unlink(tmpPath).catch(() => undefined);
		throw err;
	}
}

async function withOwnerWriteLock<T>(ownerKey: string, fn: () => Promise<T>): Promise<T> {
	const state = coordinatorState();
	const prev = state.writeLocks.get(ownerKey) ?? Promise.resolve();
	let release!: () => void;
	const next = new Promise<void>((res) => {
		release = res;
	});
	const chained = prev.then(() => next);
	state.writeLocks.set(ownerKey, chained);
	await prev;
	try {
		return await fn();
	} finally {
		release();
		if (state.writeLocks.get(ownerKey) === chained) {
			state.writeLocks.delete(ownerKey);
		}
	}
}

/** Read the persisted `PaperFigureIndex` from managed archive `figures.json` or external `ChatRecord.paper.figureIndex`. */
export async function readPaperFigureIndex(target: PaperFigureTarget): Promise<PaperFigureIndex | null> {
	if (isManagedArchiveArtifacts(target.artifacts)) {
		const archive = await resolveMineruArchiveArtifacts(target.artifacts.cacheKey!, target.cacheDir);
		if (!archive) return null;
		try {
			const raw = await fs.readFile(path.join(archive.cacheDir, PAPER_FIGURES_FILENAME), "utf8");
			return sanitizePersistedFigureIndex(JSON.parse(raw));
		} catch {
			return null;
		}
	}
	const chat = target.chatStore?.getChat(target.chatId);
	return sanitizePersistedFigureIndex(chat?.paper?.figureIndex);
}

/** Atomically read-modify-write the persisted `PaperFigureIndex` with per-owner serialization and generation/abort guards. */
export async function mutatePaperFigureIndex(
	target: PaperFigureTarget,
	updater: (current: PaperFigureIndex | null) => PaperFigureIndex | null,
	opts?: { expectedGeneration?: number; signal?: AbortSignal },
): Promise<PaperFigureIndex | null> {
	const ownerKey = paperFigureOwnerKey(target);
	return withOwnerWriteLock(ownerKey, async () => {
		if (opts?.signal?.aborted) return null;
		if (opts?.expectedGeneration !== undefined && currentGeneration(ownerKey) !== opts.expectedGeneration) {
			return null;
		}

		if (isManagedArchiveArtifacts(target.artifacts)) {
			const archive = await resolveMineruArchiveArtifacts(target.artifacts.cacheKey!, target.cacheDir);
			if (!archive) return null;
			const dirStat = await fs.stat(archive.cacheDir).catch(() => null);
			if (!dirStat?.isDirectory()) return null;

			const filePath = path.join(archive.cacheDir, PAPER_FIGURES_FILENAME);
			let current: PaperFigureIndex | null = null;
			try {
				current = sanitizePersistedFigureIndex(JSON.parse(await fs.readFile(filePath, "utf8")));
			} catch {
				current = null;
			}

			const next = updater(current);

			// Re-check guards right before writing so a concurrent archive delete/reparse never gets clobbered.
			if (opts?.signal?.aborted) return null;
			if (opts?.expectedGeneration !== undefined && currentGeneration(ownerKey) !== opts.expectedGeneration) {
				return null;
			}
			const stillExists = await fs.stat(archive.cacheDir).then((s) => s.isDirectory()).catch(() => false);
			if (!stillExists) return null;

			if (!next) {
				await fs.unlink(filePath).catch(() => undefined);
				return null;
			}
			await writeFileAtomicAsync(filePath, JSON.stringify(next, null, 2));
			return next;
		}

		// External paper: persist ONLY on ChatRecord.paper.figureIndex — never touch external folders.
		if (!target.chatStore) return null;
		return target.chatStore.updatePaperFigureIndex(target.chatId, (current) => {
			const sanitized = sanitizePersistedFigureIndex(current);
			const next = updater(sanitized);
			return next ?? undefined;
		});
	});
}

// ─── Multimodal page calibration runner & strict JSON validator ──────────────

function hasTraversalSegment(rawPath: string): boolean {
	const normalized = rawPath.replace(/\\/g, "/");
	if (normalized.includes("\0")) return true;
	if (path.isAbsolute(rawPath) || path.win32.isAbsolute(rawPath) || normalized.startsWith("/")) return true;
	return normalized.split("/").some((seg) => seg === "..");
}

function resolvePaperImageDiskPath(
	relPath: string,
	roots: { archiveRoot: string; imagesRoot: string | null },
): string | null {
	const cleaned = normalizeFigureRelativePath(relPath);
	if (!cleaned || hasTraversalSegment(cleaned)) return null;
	const ext = path.extname(cleaned).toLowerCase();
	if (!IMAGE_MIME_BY_EXT[ext]) return null;

	const candidates: Array<{ root: string; full: string }> = [];
	if (roots.imagesRoot) {
		const relFromImages = cleaned.startsWith("images/") ? cleaned.slice("images/".length) : cleaned;
		candidates.push({ root: roots.imagesRoot, full: path.resolve(roots.imagesRoot, relFromImages) });
	}
	candidates.push({ root: roots.archiveRoot, full: path.resolve(roots.archiveRoot, cleaned) });

	for (const { root, full } of candidates) {
		const realRoot = realSourcePath(root);
		const realTarget = realSourcePath(full);
		if (!isWithin(realTarget, realRoot, process.platform === "win32")) continue;
		try {
			return resolveSourcePath(realTarget);
		} catch {
			continue;
		}
	}
	return null;
}

async function resolveCalibrationPdfPath(artifacts: PaperArtifacts, cacheDir?: string): Promise<string | null> {
	if (isManagedArchiveArtifacts(artifacts)) {
		const archive = await resolveMineruArchiveArtifacts(artifacts.cacheKey!, cacheDir).catch(() => null);
		if (archive?.originalPath && isMineruPdfPath(archive.originalPath)) {
			const realRoot = realSourcePath(archive.cacheDir);
			const realPdf = realSourcePath(archive.originalPath);
			if (isWithin(realPdf, realRoot, process.platform === "win32")) {
				try {
					const authorized = resolveSourcePath(realPdf);
					const stat = await fs.stat(authorized);
					if (stat.isFile()) return authorized;
				} catch {
					/* fall through */
				}
			}
		}
	}
	if (artifacts.pdfPath) {
		try {
			const authorized = resolveSourcePath(artifacts.pdfPath);
			if (!isMineruPdfPath(authorized)) return null;
			const stat = await fs.stat(authorized);
			if (stat.isFile()) return authorized;
		} catch {
			return null;
		}
	}
	return null;
}

function assistantTextOf(message: AssistantMessage): string {
	return message.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("")
		.trim();
}

function buildPageCalibrationSystemPrompt(usedPdf: boolean): string {
	return [
		"You are an expert scientific-paper figure calibrator.",
		"Your job is to inspect all extracted MinerU image crops on a single page and map EVERY provided crop path to its exact canonical figure/table identifier, category, concise visual summary, and verification confidence.",
		"",
		"CRITICAL ACCURACY RULES:",
		usedPdf
			? "- You are given the FULL RENDERED ORIGINAL PDF PAGE first, followed by each numbered MinerU extracted crop with its exact relative path, plus the page's Markdown/caption text. Always cross-check spatial position on the full PDF page, axis labels, legends, subpanel letters, and captions."
			: "- No original PDF page is available; rely carefully on the extracted crop images together with the page and neighboring caption text.",
		"- NEVER guess subpanel letters from Markdown or crop order: two-column MinerU crops are frequently out of order, panel letters may be clipped onto adjacent crops, and captions may be split across columns or neighboring pages.",
		"- Classify each crop into one of four categories:",
		'  * "figure": numbered figure or subpanel (e.g. "Fig. 1b", "Fig. 5d–f", "Extended Data Fig. 2a", "Supplementary Fig. 3", "图 1d"). If one crop merges adjacent subpanels, record the exact range (e.g. "Fig. 5d–f").',
		'  * "table": image-captured table (e.g. "Table 1", "Extended Data Table 1", "Supplementary Table 2", "表 2").',
		'  * "unnumbered": meaningful scientific visual without a figure/table number (e.g. Graphical Abstract, inline mechanism diagram). Set "label" to null.',
		'  * "decorative": non-content decorative graphic (journal logo, publisher icon, "Check for updates" badge, QR code, header/footer ornament). Set "label" to null.',
		'- Set "status" to "verified" ONLY when confident in both the category and (for figure/table) the exact canonical label/subpanel range.',
		'- If blurry, clipped, or ambiguous so the exact panel cannot be confirmed reliably, set "status" to "uncertain" and do NOT fabricate a guessed subpanel letter (use null or the certain parent label).',
		"",
		"OUTPUT FORMAT:",
		"Return ONLY a valid JSON object (no commentary) matching this exact schema covering EVERY provided crop path:",
		'{"figures":[{"path":"images/...","category":"figure"|"table"|"unnumbered"|"decorative","label":"Fig. 1b"|null,"summary":"concise 1-sentence visual/caption summary","status":"verified"|"uncertain"}]}',
	].join("\n");
}

function collectNeighborCaptionContext(paragraphs: readonly PaperParagraph[], page: number): string {
	const prev = paragraphs
		.filter((p) => p.page === page - 1)
		.slice(-3)
		.map((p) => p.text)
		.join("\n\n");
	const next = paragraphs
		.filter((p) => p.page === page + 1)
		.slice(0, 3)
		.map((p) => p.text)
		.join("\n\n");
	const parts: string[] = [];
	if (prev.trim()) parts.push(`[Previous page ${page - 1} excerpt]\n${prev.slice(-MAX_NEIGHBOR_TEXT_CHARS)}`);
	if (next.trim()) parts.push(`[Next page ${page + 1} excerpt]\n${next.slice(0, MAX_NEIGHBOR_TEXT_CHARS)}`);
	return parts.join("\n\n");
}

export function validatePageCalibrationResponse(
	rawText: string,
	opts: {
		page: number;
		allowedPaths: ReadonlySet<string>;
		modelId: string;
		nowIso: string;
	},
): { ok: true; entries: PaperFigureEntry[] } | { ok: false; error: string } {
	const stripped = rawText
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```$/i, "")
		.trim();

	let parsed: unknown;
	try {
		parsed = JSON.parse(stripped);
	} catch {
		return { ok: false, error: "Vision model did not return valid JSON." };
	}

	if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { figures?: unknown }).figures)) {
		return { ok: false, error: "Vision response must be a JSON object with a 'figures' array." };
	}

	const rawFigures = (parsed as { figures: unknown[] }).figures;
	if (rawFigures.length === 0) {
		return { ok: false, error: "Vision response returned an empty 'figures' array." };
	}

	const seen = new Set<string>();
	const entries: PaperFigureEntry[] = [];

	for (const item of rawFigures) {
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			return { ok: false, error: "Vision response contains a non-object figure item." };
		}
		const obj = item as Record<string, unknown>;
		if (typeof obj.path !== "string" || !obj.path.trim()) {
			return { ok: false, error: "Vision response figure item is missing a valid string 'path'." };
		}
		const normPath = normalizeFigureRelativePath(obj.path);
		if (!opts.allowedPaths.has(normPath)) {
			return { ok: false, error: `Vision response referenced unknown or fabricated path: ${obj.path}` };
		}
		if (seen.has(normPath)) {
			return { ok: false, error: `Vision response returned duplicate entry for path: ${normPath}` };
		}
		seen.add(normPath);

		if (typeof obj.category !== "string" || !VALID_CATEGORIES.has(obj.category as PaperFigureCategory)) {
			return { ok: false, error: `Invalid category for ${normPath}: ${String(obj.category)}` };
		}
		let category = obj.category as PaperFigureCategory;

		if (obj.status !== "verified" && obj.status !== "uncertain") {
			return { ok: false, error: `Invalid status for ${normPath}: ${String(obj.status)}` };
		}
		let status: PaperFigureStatus = obj.status;

		if (typeof obj.summary !== "string") {
			return { ok: false, error: `Missing string summary for ${normPath}.` };
		}
		const summary = obj.summary.trim().slice(0, MAX_SUMMARY_CHARS);

		if (obj.label !== null && obj.label !== undefined && typeof obj.label !== "string") {
			return { ok: false, error: `Invalid label type for ${normPath}.` };
		}
		const rawLabel = typeof obj.label === "string" ? obj.label.trim() : "";

		if (category === "decorative" || category === "unnumbered") {
			entries.push({
				id: stableFigureId(normPath),
				page: opts.page,
				path: normPath,
				category,
				keys: [],
				summary,
				status,
				source: "vision",
				model: opts.modelId,
				updatedAt: opts.nowIso,
			});
			continue;
		}

		// Numbered figure / table validation
		if (rawLabel) {
			const ref = parseFigureReference(rawLabel);
			if (!ref) {
				return { ok: false, error: `Unparseable canonical label for ${normPath}: "${rawLabel}"` };
			}
			// Align category with parsed kind (e.g. Table 1 -> "table", Fig. 1 -> "figure").
			category = ref.category;
			entries.push({
				id: stableFigureId(normPath),
				page: opts.page,
				path: normPath,
				category,
				label: ref.canonicalLabel,
				primaryKey: ref.primaryKey,
				...(ref.parentKey ? { parentKey: ref.parentKey } : {}),
				keys: ref.keys,
				summary,
				status,
				source: "vision",
				model: opts.modelId,
				updatedAt: opts.nowIso,
			});
		} else {
			// Numbered figure/table without a label cannot claim high-confidence "verified".
			status = "uncertain";
			entries.push({
				id: stableFigureId(normPath),
				page: opts.page,
				path: normPath,
				category,
				keys: [],
				summary,
				status,
				source: "vision",
				model: opts.modelId,
				updatedAt: opts.nowIso,
			});
		}
	}

	if (seen.size !== opts.allowedPaths.size) {
		const missing = [...opts.allowedPaths].filter((p) => !seen.has(p));
		return { ok: false, error: `Vision response omitted page crop(s): ${missing.join(", ")}` };
	}

	return { ok: true, entries };
}

async function calibrateSinglePage(
	flight: DocumentCalibrationFlight,
	task: PageTaskSpec,
): Promise<void> {
	const { target, doc, engine, modelId, controller, generation } = flight;
	const { page, overwriteManual } = task;
	const signal = controller.signal;
	const pageGroup = doc.figures.find((g) => g.page === page);
	if (!pageGroup || pageGroup.items.length === 0) return;

	const recordFailure = async (errorMessage: string, usedPdf = false): Promise<void> => {
		if (signal.aborted || currentGeneration(flight.ownerKey) !== generation) return;
		flight.failed.set(page, errorMessage);
		const nowIso = new Date().toISOString();
		await mutatePaperFigureIndex(
			target,
			(current) => {
				const base: PaperFigureIndex = current ?? {
					version: PAPER_FIGURE_INDEX_VERSION,
					updatedAt: nowIso,
					entries: {},
					pages: {},
				};
				return {
					version: PAPER_FIGURE_INDEX_VERSION,
					updatedAt: nowIso,
					entries: { ...base.entries },
					pages: {
						...base.pages,
						[String(page)]: {
							page,
							status: "failed",
							model: modelId,
							usedPdf,
							updatedAt: nowIso,
							error: errorMessage,
						},
					},
				};
			},
			{ expectedGeneration: generation, signal },
		);
	};

	let usedPdf = false;
	try {
		signal.throwIfAborted();
		const resolvedMd = resolveSourcePath(target.artifacts.markdownPath);
		const archiveRoot = path.dirname(resolvedMd);
		const imagesRoot = target.artifacts.imagesDir ? resolveSourcePath(target.artifacts.imagesDir) : null;
		const resizeOptions = engine.model.inputLimits?.images?.resize;

		// 1. Load & resize all readable extracted crops on this page.
		const loadedCrops: Array<{ path: string; data: string; mimeType: string }> = [];
		for (const item of pageGroup.items) {
			signal.throwIfAborted();
			const normPath = normalizeFigureRelativePath(item.path);
			const diskPath = resolvePaperImageDiskPath(normPath, { archiveRoot, imagesRoot });
			if (!diskPath) continue;
			let bytes: Buffer;
			try {
				bytes = await fs.readFile(diskPath);
			} catch {
				continue;
			}
			const extMime = IMAGE_MIME_BY_EXT[path.extname(diskPath).toLowerCase()] ?? "image/png";
			const detectedMime = detectSupportedImageMimeType(bytes) ?? extMime;
			const processed = await processImage(bytes, detectedMime, { resizeOptions });
			if (!processed.ok) continue;
			loadedCrops.push({ path: normPath, data: processed.data, mimeType: processed.mimeType });
		}

		if (loadedCrops.length === 0) {
			await recordFailure(`No readable extracted image files found on page ${page}.`, false);
			return;
		}

		// 2. Render full original PDF page if available.
		let renderedPdfImage: { data: string; mimeType: string } | null = null;
		const pdfPath = await resolveCalibrationPdfPath(target.artifacts, target.cacheDir);
		if (pdfPath) {
			try {
				const rendered = await getHeadless().renderPdfPages(pdfPath, [page], { dpi: DEFAULT_PDF_DPI });
				signal.throwIfAborted();
				const first = rendered[0];
				if (first?.png) {
					const processedPdf = await processImage(first.png, "image/png", { resizeOptions });
					if (processedPdf.ok) {
						renderedPdfImage = { data: processedPdf.data, mimeType: processedPdf.mimeType };
						usedPdf = true;
					}
				}
			} catch {
				// Degrade cleanly to crops + captions if headless PDF rendering fails for this page.
				usedPdf = false;
			}
		}

		signal.throwIfAborted();

		// 3. Assemble multimodal user message: full PDF page (when present) + numbered crops + page/neighbor text.
		const userParts: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
		const pageMarkdown = doc.paragraphs
			.filter((p) => p.page === page)
			.map((p) => p.text)
			.join("\n\n")
			.slice(0, MAX_PAGE_TEXT_CHARS);
		const neighborContext = collectNeighborCaptionContext(doc.paragraphs, page);

		userParts.push({
			type: "text",
			text: [
				`Paper title: ${doc.title}`,
				`Target page: ${page} of ${doc.pageCount}`,
				`Full PDF page attached: ${usedPdf ? "YES" : "NO (external/no-PDF fallback)"}`,
				`Extracted MinerU crops on page ${page} (${loadedCrops.length} total):`,
				...loadedCrops.map((c, idx) => `  ${idx + 1}. ${c.path}`),
				"",
				`=== Page ${page} Markdown & Captions ===`,
				pageMarkdown || "(empty)",
				...(neighborContext ? ["", "=== Neighboring Page Excerpts (for split captions) ===", neighborContext] : []),
			].join("\n"),
		});

		if (renderedPdfImage) {
			userParts.push({ type: "text", text: `[FULL ORIGINAL PDF PAGE ${page}]` });
			userParts.push({ type: "image", data: renderedPdfImage.data, mimeType: renderedPdfImage.mimeType });
		}

		for (let i = 0; i < loadedCrops.length; i++) {
			const crop = loadedCrops[i]!;
			userParts.push({ type: "text", text: `[MINERU CROP #${i + 1}] path="${crop.path}"` });
			userParts.push({ type: "image", data: crop.data, mimeType: crop.mimeType });
		}

		// 4. Invoke single-turn vision model call through the shared worker-request admission gate.
		const requests = createWorkerRequestScope(engine.streamFn, signal);
		let resultMessage: AssistantMessage;
		try {
			const stream = requests.streamFn(
				engine.model,
				normalizeContext({
					systemPrompt: buildPageCalibrationSystemPrompt(usedPdf),
					messages: [{ role: "user", content: userParts, timestamp: Date.now() }],
					tools: [],
				}),
				{ signal },
			);
			resultMessage = await stream.result();
		} finally {
			requests.close();
		}
		signal.throwIfAborted();

		if (resultMessage.stopReason === "aborted") return;
		if (resultMessage.stopReason === "error") {
			await recordFailure(resultMessage.errorMessage || `Vision model call failed on page ${page}.`, usedPdf);
			return;
		}

		const nowIso = new Date().toISOString();
		const allowedPaths = new Set(loadedCrops.map((c) => c.path));
		const validated = validatePageCalibrationResponse(assistantTextOf(resultMessage), {
			page,
			allowedPaths,
			modelId,
			nowIso,
		});
		if (!validated.ok) {
			await recordFailure(validated.error, usedPdf);
			return;
		}

		// 5. Atomically merge calibrated page entries (protecting manual overrides unless explicitly overwriting).
		if (signal.aborted || currentGeneration(flight.ownerKey) !== generation) return;
		await mutatePaperFigureIndex(
			target,
			(current) => {
				const base: PaperFigureIndex = current ?? {
					version: PAPER_FIGURE_INDEX_VERSION,
					updatedAt: nowIso,
					entries: {},
					pages: {},
				};
				const nextEntries: Record<string, PaperFigureEntry> = { ...base.entries };
				for (const entry of validated.entries) {
					const existing = nextEntries[entry.path];
					if (existing?.source === "manual" && !overwriteManual) {
						continue;
					}
					nextEntries[entry.path] = entry;
				}
				return {
					version: PAPER_FIGURE_INDEX_VERSION,
					updatedAt: nowIso,
					entries: nextEntries,
					pages: {
						...base.pages,
						[String(page)]: {
							page,
							status: "completed",
							model: modelId,
							usedPdf,
							updatedAt: nowIso,
						},
					},
				};
			},
			{ expectedGeneration: generation, signal },
		);
		flight.completed.add(page);
		flight.failed.delete(page);
	} catch (err) {
		if (signal.aborted || (err instanceof Error && err.name === "AbortError")) return;
		const message = err instanceof Error ? err.message : String(err);
		await recordFailure(message || `Calibration failed on page ${page}.`, usedPdf);
	}
}

// ─── Single-flight & bounded-concurrency coordinator ─────────────────────────

function ensurePageWaiter(flight: DocumentCalibrationFlight, page: number): Deferred<void> {
	let waiter = flight.pageWaiters.get(page);
	if (!waiter) {
		waiter = createDeferred<void>();
		flight.pageWaiters.set(page, waiter);
	}
	return waiter;
}

function prioritizePageInFlight(flight: DocumentCalibrationFlight, page: number): void {
	const idx = flight.pending.findIndex((t) => t.page === page);
	if (idx > 0) {
		const [task] = flight.pending.splice(idx, 1);
		if (task) flight.pending.unshift(task);
	}
}

function pumpFlightWorkers(flight: DocumentCalibrationFlight): void {
	const state = coordinatorState();

	const finishIfIdle = () => {
		if (flight.activeWorkers === 0 && flight.pending.length === 0 && !flight.settled) {
			flight.settled = true;
			if (state.flights.get(flight.ownerKey) === flight) {
				state.flights.delete(flight.ownerKey);
			}
			for (const waiter of flight.pageWaiters.values()) {
				waiter.resolve();
			}
			flight.done.resolve();
		}
	};

	while (
		flight.activeWorkers < flight.maxConcurrency &&
		flight.pending.length > 0 &&
		!flight.controller.signal.aborted
	) {
		const task = flight.pending.shift()!;
		flight.activeWorkers += 1;
		flight.running.add(task.page);
		const waiter = ensurePageWaiter(flight, task.page);

		void calibrateSinglePage(flight, task)
			.catch(() => {
				/* per-page errors are recorded inside calibrateSinglePage */
			})
			.finally(() => {
				flight.running.delete(task.page);
				flight.activeWorkers -= 1;
				waiter.resolve();
				if (flight.controller.signal.aborted) {
					flight.pending.length = 0;
				}
				pumpFlightWorkers(flight);
				finishIfIdle();
			});
	}

	finishIfIdle();
}

export function buildPaperFigureCalibrationSnapshot(opts: {
	imagePages: readonly number[];
	persistedIndex: PaperFigureIndex | null;
	activeFlight?: DocumentCalibrationFlight;
	unavailable?: { code: PaperFigureUnavailableCode; reason: string };
}): PaperFigureCalibrationSnapshot {
	const { imagePages, persistedIndex, activeFlight, unavailable } = opts;
	if (imagePages.length === 0) {
		return {
			status: "idle",
			totalPages: 0,
			completedPages: 0,
			failedPages: 0,
			inFlightPages: 0,
			pages: [],
		};
	}

	const pages: PaperFigurePageCalibrationSnapshot[] = [];
	let completedPages = 0;
	let failedPages = 0;
	let inFlightPages = 0;
	let model: string | undefined = activeFlight?.modelId;

	const pendingSet = new Set(activeFlight?.pending.map((t) => t.page) ?? []);
	const runningSet = activeFlight?.running ?? new Set<number>();

	for (const page of imagePages) {
		const persisted = persistedIndex?.pages[String(page)];
		if (!model && persisted?.model) model = persisted.model;

		if (runningSet.has(page)) {
			inFlightPages += 1;
			pages.push({ page, status: "running", ...(activeFlight?.modelId ? { model: activeFlight.modelId } : {}) });
		} else if (pendingSet.has(page)) {
			inFlightPages += 1;
			pages.push({ page, status: "pending", ...(activeFlight?.modelId ? { model: activeFlight.modelId } : {}) });
		} else if (persisted?.status === "completed") {
			completedPages += 1;
			pages.push({
				page,
				status: "completed",
				...(persisted.model ? { model: persisted.model } : {}),
				...(persisted.usedPdf !== undefined ? { usedPdf: persisted.usedPdf } : {}),
				updatedAt: persisted.updatedAt,
			});
		} else if (persisted?.status === "failed") {
			failedPages += 1;
			pages.push({
				page,
				status: "failed",
				...(persisted.model ? { model: persisted.model } : {}),
				...(persisted.usedPdf !== undefined ? { usedPdf: persisted.usedPdf } : {}),
				updatedAt: persisted.updatedAt,
				...(persisted.error ? { error: persisted.error } : {}),
			});
		} else {
			pages.push({ page, status: "pending" });
		}
	}

	let status: PaperFigureCalibrationStatus;
	if (inFlightPages > 0) {
		status = "running";
	} else if (completedPages === imagePages.length) {
		status = "completed";
	} else if (unavailable && completedPages === 0 && failedPages === 0) {
		status = "unavailable";
	} else if (completedPages > 0 || failedPages > 0) {
		status = "partial";
	} else if (unavailable) {
		status = "unavailable";
	} else {
		status = "idle";
	}

	return {
		status,
		totalPages: imagePages.length,
		completedPages,
		failedPages,
		inFlightPages,
		...(model ? { model } : {}),
		...(unavailable ? { unavailableCode: unavailable.code, unavailableReason: unavailable.reason } : {}),
		pages,
	};
}

/**
 * Start (or attach to an active single-flight) background per-page vision
 * calibration for a paper document. Returns immediately (non-blocking) with
 * the current calibration progress snapshot.
 */
export async function startPaperFigureCalibration(
	target: PaperFigureTarget,
	doc: PaperDocumentIndex,
	opts: StartPaperFigureCalibrationOptions = {},
): Promise<{
	started: boolean;
	snapshot: PaperFigureCalibrationSnapshot;
	done?: Promise<void>;
}> {
	const imagePages = doc.figures.map((g) => g.page).sort((a, b) => a - b);
	if (imagePages.length === 0) {
		return {
			started: false,
			snapshot: buildPaperFigureCalibrationSnapshot({ imagePages: [], persistedIndex: null }),
		};
	}

	const imagePageSet = new Set(imagePages);
	const ownerKey = paperFigureOwnerKey(target);
	const state = coordinatorState();
	const persistedIndex = await readPaperFigureIndex(target);

	const force = opts.force === true;
	const explicitPages = opts.pages
		? Array.from(new Set(opts.pages.filter((p) => imagePageSet.has(p)))).sort((a, b) => a - b)
		: undefined;
	const preserveManual = opts.preserveManual ?? (explicitPages ? false : true);

	const targetPages = explicitPages
		? explicitPages
		: force
			? imagePages
			: imagePages.filter((p) => !persistedIndex?.pages[String(p)]);

	const existingFlight = state.flights.get(ownerKey);

	// Deduplicate onto an already-running flight when not forcing a re-run.
	if (!force && existingFlight && !existingFlight.settled) {
		const scheduled = new Set<number>([
			...existingFlight.running,
			...existingFlight.pending.map((t) => t.page),
			...existingFlight.completed,
		]);
		for (const page of targetPages) {
			if (!scheduled.has(page)) {
				existingFlight.pending.push({ page, overwriteManual: !preserveManual });
				ensurePageWaiter(existingFlight, page);
			}
		}
		if (opts.priorityPages) {
			for (let i = opts.priorityPages.length - 1; i >= 0; i--) {
				prioritizePageInFlight(existingFlight, opts.priorityPages[i]!);
			}
		}
		pumpFlightWorkers(existingFlight);
		return {
			started: false,
			snapshot: buildPaperFigureCalibrationSnapshot({
				imagePages,
				persistedIndex,
				activeFlight: existingFlight,
			}),
			done: existingFlight.done.promise,
		};
	}

	// Everything already persisted (and no active flight) -> zero work, zero model probes.
	if (targetPages.length === 0) {
		return {
			started: false,
			snapshot: buildPaperFigureCalibrationSnapshot({
				imagePages,
				persistedIndex,
				activeFlight: existingFlight,
			}),
		};
	}

	// Resolve vision model before starting a new flight.
	const resolved = await resolvePaperFigureVisionEngine({ chatSettings: target.chatSettings });
	if (!resolved.ok) {
		return {
			started: false,
			snapshot: buildPaperFigureCalibrationSnapshot({
				imagePages,
				persistedIndex,
				activeFlight: existingFlight,
				unavailable: { code: resolved.code, reason: resolved.reason },
			}),
		};
	}

	// Re-check single-flight after the async engine resolution in case another concurrent request won the race.
	const racedFlight = state.flights.get(ownerKey);
	if (!force && racedFlight && !racedFlight.settled) {
		if (opts.priorityPages) {
			for (let i = opts.priorityPages.length - 1; i >= 0; i--) {
				prioritizePageInFlight(racedFlight, opts.priorityPages[i]!);
			}
		}
		return {
			started: false,
			snapshot: buildPaperFigureCalibrationSnapshot({
				imagePages,
				persistedIndex,
				activeFlight: racedFlight,
			}),
			done: racedFlight.done.promise,
		};
	}

	if (force && racedFlight) {
		abortFlightForOwner(ownerKey, "Superseded by forced paper figure recalibration");
	}

	const prioritySet = new Set(opts.priorityPages ?? []);
	const orderedPages = [
		...targetPages.filter((p) => prioritySet.has(p)),
		...targetPages.filter((p) => !prioritySet.has(p)),
	];

	const generation = currentGeneration(ownerKey);
	const maxConcurrency = Math.max(
		1,
		Math.min(MAX_CALIBRATION_CONCURRENCY, opts.maxConcurrency ?? DEFAULT_CALIBRATION_CONCURRENCY),
	);
	const flight: DocumentCalibrationFlight = {
		ownerKey,
		generation,
		modelId: resolved.modelId,
		engine: resolved.engine,
		controller: new AbortController(),
		target,
		doc,
		maxConcurrency,
		pending: orderedPages.map((page) => ({ page, overwriteManual: !preserveManual })),
		running: new Set(),
		completed: new Set(),
		failed: new Map(),
		pageWaiters: new Map(),
		done: createDeferred<void>(),
		activeWorkers: 0,
		settled: false,
	};
	for (const p of orderedPages) {
		ensurePageWaiter(flight, p);
	}
	state.flights.set(ownerKey, flight);

	// Schedule worker pumping asynchronously so startPaperFigureCalibration returns immediately
	// with snapshot.status === "running", even if a fake test engine resolves synchronously!
	queueMicrotask(() => {
		if (state.flights.get(ownerKey) === flight && !flight.controller.signal.aborted) {
			pumpFlightWorkers(flight);
		}
	});

	return {
		started: true,
		snapshot: buildPaperFigureCalibrationSnapshot({
			imagePages,
			persistedIndex,
			activeFlight: flight,
		}),
		done: flight.done.promise,
	};
}

function awaitWithSignalAndTimeout(
	promise: Promise<void>,
	signal?: AbortSignal,
	timeoutMs?: number,
): Promise<"done" | "aborted" | "timeout"> {
	if (signal?.aborted) return Promise.resolve("aborted");

	return new Promise((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cleanup = () => {
			if (timer !== undefined) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const finish = (status: "done" | "aborted" | "timeout") => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(status);
		};
		const onAbort = () => finish("aborted");

		signal?.addEventListener("abort", onAbort, { once: true });
		if (timeoutMs !== undefined && timeoutMs > 0) {
			timer = setTimeout(() => finish("timeout"), timeoutMs);
			timer.unref?.();
		}
		void promise.then(() => finish("done"), () => finish("done"));
	});
}

/**
 * Priority-wait for ONE specific image-bearing page's calibration to finish
 * (used by downstream Paper Agent tools `paper_read` and `show_image`), without
 * blocking on unrelated pages of a long paper.
 */
export async function waitForPageCalibration(
	target: PaperFigureTarget,
	doc: PaperDocumentIndex,
	page: number,
	opts: WaitForPageCalibrationOptions = {},
): Promise<WaitForPageCalibrationResult> {
	const hasImagesOnPage = doc.figures.some((g) => g.page === page && g.items.length > 0);
	if (!hasImagesOnPage) {
		return { status: "not_applicable", index: await readPaperFigureIndex(target) };
	}

	const ownerKey = paperFigureOwnerKey(target);
	const state = coordinatorState();

	let flight = state.flights.get(ownerKey);
	if (flight && !flight.settled) {
		const isScheduled = flight.running.has(page) || flight.pending.some((t) => t.page === page);
		if (isScheduled) {
			prioritizePageInFlight(flight, page);
			const waiter = ensurePageWaiter(flight, page);
			const outcome = await awaitWithSignalAndTimeout(waiter.promise, opts.signal, opts.timeoutMs);
			const index = await readPaperFigureIndex(target);
			if (outcome === "aborted") return { status: "aborted", index };
			if (outcome === "timeout") return { status: "timeout", index };
			const rec = index?.pages[String(page)];
			return {
				status: rec?.status === "completed" ? "ready" : "failed",
				index,
				...(rec?.error ? { reason: rec.error } : {}),
			};
		}
	}

	const existingIndex = await readPaperFigureIndex(target);
	const existingPage = existingIndex?.pages[String(page)];
	if (existingPage) {
		return {
			status: existingPage.status === "completed" ? "ready" : "failed",
			index: existingIndex,
			...(existingPage.error ? { reason: existingPage.error } : {}),
		};
	}

	if (opts.startIfNeeded === false) {
		return { status: "unavailable", index: existingIndex };
	}

	const started = await startPaperFigureCalibration(target, doc, { priorityPages: [page] });
	if (started.snapshot.status === "unavailable") {
		return {
			status: "unavailable",
			index: existingIndex,
			...(started.snapshot.unavailableReason ? { reason: started.snapshot.unavailableReason } : {}),
		};
	}

	flight = state.flights.get(ownerKey);
	if (flight && !flight.settled) {
		prioritizePageInFlight(flight, page);
		const waiter = flight.pageWaiters.get(page);
		if (waiter) {
			const outcome = await awaitWithSignalAndTimeout(waiter.promise, opts.signal, opts.timeoutMs);
			const index = await readPaperFigureIndex(target);
			if (outcome === "aborted") return { status: "aborted", index };
			if (outcome === "timeout") return { status: "timeout", index };
			const rec = index?.pages[String(page)];
			return {
				status: rec?.status === "completed" ? "ready" : "failed",
				index,
				...(rec?.error ? { reason: rec.error } : {}),
			};
		}
	}

	const finalIndex = await readPaperFigureIndex(target);
	const finalRec = finalIndex?.pages[String(page)];
	return {
		status: finalRec?.status === "completed" ? "ready" : finalRec?.status === "failed" ? "failed" : "unavailable",
		index: finalIndex,
		...(finalRec?.error ? { reason: finalRec.error } : {}),
	};
}

/** Await full completion of any currently active calibration flight for this paper target. */
export async function waitForPaperFigureCalibrationIdle(
	target: Pick<PaperFigureTarget, "chatId" | "artifacts" | "cacheDir">,
): Promise<void> {
	const flight = coordinatorState().flights.get(paperFigureOwnerKey(target));
	if (!flight || flight.settled) return;
	await flight.done.promise;
}

/** Snapshot of calibration progress without triggering a new run. */
export async function getPaperFigureCalibrationSnapshot(
	target: PaperFigureTarget,
	doc: PaperDocumentIndex,
): Promise<PaperFigureCalibrationSnapshot> {
	const imagePages = doc.figures.map((g) => g.page).sort((a, b) => a - b);
	const persistedIndex = await readPaperFigureIndex(target);
	const activeFlight = coordinatorState().flights.get(paperFigureOwnerKey(target));
	return buildPaperFigureCalibrationSnapshot({ imagePages, persistedIndex, activeFlight });
}

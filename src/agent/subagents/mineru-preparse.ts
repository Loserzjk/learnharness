import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PATHS } from "../../../config.ts";
import { emit } from "../../core/events.ts";
import { isDirectoryReference } from "../../core/file-paths.ts";
import {
	DEFAULT_MINERU_SETTINGS,
	effectiveMineruTierForPath,
	formatMineruProgressActivity,
	isMineruSupportedPath,
	isMineruTier,
	MINERU_PREPARSE_CONCURRENCY_MAX,
	MINERU_PREPARSE_CONCURRENCY_MIN,
	type EffectiveMineruSettings,
	type MineruPathStatusEntry,
	type MineruPreparseAvailability,
	type MineruPreparseJobSnapshot,
	type MineruPreparseSnapshot,
	type MineruPreparseStatus,
	type MineruProgress,
	type MineruTier,
} from "../../core/mineru.ts";
import { isWithin, resolvePolicy, type ResolvedFileAccessPolicy } from "../tools/file-access.ts";
import { resolveSourcePath, walkFiles } from "../tools/fs-shared.ts";
import {
	inspectMineruPathCache,
	hashFileSha256,
	listMineruCacheEntries,
	mineruRunnerOverride,
	prepareMineruDocument,
	resolveMineruArchiveArtifacts,
	resolveMineruEnvironment,
	type MineruBridgeExecutor,
} from "./mineru.ts";

export const MAX_PREPARSE_SCAN_FILES = 500;
const MAX_FINISHED_HISTORY = 100;

export interface ActivePreparseActivity {
	id: string;
	title: string;
	sourcePath: string;
	tier: MineruTier;
	status: "queued" | "running";
	source: "manual" | "auto";
	activity: string;
	progress?: MineruProgress;
	startedAt: number;
}

export interface EnqueuePathsInput {
	paths: readonly string[];
	tier?: MineruTier;
	allowDirectories?: boolean;
	force?: boolean;
	source?: "manual" | "auto";
}

export interface EnqueueUploadFile {
	name: string;
	bytes: Uint8Array;
}

export interface EnqueueSkippedEntry {
	path: string;
	reason: string;
}

export interface EnqueueErrorEntry {
	path: string;
	error: string;
}

export type EnqueuePreparseResult =
	| {
			ok: true;
			enqueued: MineruPreparseJobSnapshot[];
			deduplicated: MineruPreparseJobSnapshot[];
			skipped: EnqueueSkippedEntry[];
			errors: EnqueueErrorEntry[];
			truncated?: boolean;
	  }
	| {
			ok: false;
			reason: "disabled" | "unavailable" | "invalid";
			error: string;
	  };

interface InternalPreparseJob {
	id: string;
	sourcePath: string;
	execPath: string;
	displayName: string;
	tier: MineruTier;
	source: "manual" | "auto";
	upload: boolean;
	force: boolean;
	recordSourcePath: boolean;
	seedSourcePaths?: string[];
	tempDir?: string;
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
	submittedName?: string;
	progress?: MineruProgress;
	progressTimer?: ReturnType<typeof setTimeout>;
	lastProgressNotifyAt?: number;
	controller: AbortController;
}

export interface MineruPreparseManagerDeps {
	getSettings?: () => EffectiveMineruSettings;
	getPolicy?: () => ResolvedFileAccessPolicy;
	cacheDir?: string;
	executor?: MineruBridgeExecutor;
	allowAmbientInTest?: boolean;
}

let defaultSettingsProvider: () => EffectiveMineruSettings = () => ({ ...DEFAULT_MINERU_SETTINGS });

export function setMineruPreparseSettingsProvider(provider: () => EffectiveMineruSettings): void {
	defaultSettingsProvider = provider;
}

function clampConcurrency(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MINERU_SETTINGS.preparseConcurrency;
	return Math.min(Math.max(Math.floor(value), MINERU_PREPARSE_CONCURRENCY_MIN), MINERU_PREPARSE_CONCURRENCY_MAX);
}

function toSnapshot(job: InternalPreparseJob): MineruPreparseJobSnapshot {
	return {
		id: job.id,
		sourcePath: job.sourcePath,
		displayName: job.displayName,
		tier: job.tier,
		source: job.source,
		upload: job.upload,
		status: job.status,
		createdAt: job.createdAt,
		...(job.startedAt !== undefined ? { startedAt: job.startedAt } : {}),
		...(job.finishedAt !== undefined ? { finishedAt: job.finishedAt } : {}),
		...(job.hit !== undefined ? { hit: job.hit } : {}),
		...(job.cacheKey !== undefined ? { cacheKey: job.cacheKey } : {}),
		...(job.pageCount !== undefined ? { pageCount: job.pageCount } : {}),
		...(job.backend !== undefined ? { backend: job.backend } : {}),
		...(job.error !== undefined ? { error: job.error } : {}),
		...(job.activity !== undefined ? { activity: job.activity } : {}),
		...(job.archiveTitle !== undefined ? { archiveTitle: job.archiveTitle } : {}),
		...(job.archiveDir !== undefined ? { archiveDir: job.archiveDir } : {}),
		...(job.progress !== undefined ? { progress: job.progress } : {}),
	};
}

function isSameProgress(a: MineruProgress | undefined, b: MineruProgress): boolean {
	if (!a) return false;
	return (
		a.stage === b.stage &&
		a.label === b.label &&
		a.percent === b.percent &&
		a.completed === b.completed &&
		a.total === b.total &&
		a.unit === b.unit &&
		a.detail === b.detail
	);
}

function clearProgressTimer(job: InternalPreparseJob): void {
	if (job.progressTimer) {
		clearTimeout(job.progressTimer);
		job.progressTimer = undefined;
	}
}

function isFinishedStatus(status: MineruPreparseStatus): boolean {
	return status === "completed" || status === "failed" || status === "aborted";
}

function displayNameOf(targetPath: string): string {
	return path.basename(targetPath) || targetPath;
}

export function createMineruPreparseManager(deps: MineruPreparseManagerDeps = {}) {
	const getSettings = () => deps.getSettings?.() ?? defaultSettingsProvider();
	const getPolicy = () => deps.getPolicy?.() ?? resolvePolicy();
	const cacheRoot = () => path.resolve(deps.cacheDir ?? PATHS.mineruCache);

	const jobs: InternalPreparseJob[] = [];
	const queue: string[] = [];
	const runningIds = new Set<string>();

	function notifyChange() {
		emit("activity-changed", {});
		emit("mineru-changed", {});
	}

	function pruneHistory() {
		let finishedCount = 0;
		for (const job of jobs) {
			if (isFinishedStatus(job.status)) finishedCount++;
		}
		if (finishedCount <= MAX_FINISHED_HISTORY) return;
		let toDrop = finishedCount - MAX_FINISHED_HISTORY;
		for (let i = 0; i < jobs.length && toDrop > 0; ) {
			if (isFinishedStatus(jobs[i]!.status)) {
				jobs.splice(i, 1);
				toDrop--;
			} else {
				i++;
			}
		}
	}

	function getAvailability(): MineruPreparseAvailability {
		const settings = getSettings();
		const tier = isMineruTier(settings.tier) ? settings.tier : DEFAULT_MINERU_SETTINGS.tier;
		const autoPreparse = settings.autoPreparse ?? DEFAULT_MINERU_SETTINGS.autoPreparse;
		const preparseConcurrency = clampConcurrency(settings.preparseConcurrency);
		if (!settings.enabled) {
			return {
				enabled: false,
				available: false,
				tier,
				autoPreparse,
				preparseConcurrency,
				reason: "MinerU preprocessing is disabled in Settings → Agent → Tools.",
			};
		}
		const hasExecutor = Boolean(deps.executor ?? mineruRunnerOverride.current);
		const env = hasExecutor
			? { pythonPath: settings.pythonPath ?? "mineru-injected" }
			: resolveMineruEnvironment(settings, { allowAmbientInTest: deps.allowAmbientInTest });
		if (!env) {
			return {
				enabled: true,
				available: false,
				tier,
				autoPreparse,
				preparseConcurrency,
				reason: "MinerU is not installed or configured on this machine.",
			};
		}
		return {
			enabled: true,
			available: true,
			tier,
			autoPreparse,
			preparseConcurrency,
		};
	}

	async function runJob(job: InternalPreparseJob): Promise<void> {
		const settings = getSettings();
		const runSettings: EffectiveMineruSettings = { ...settings, tier: job.tier };
		try {
			const result = await prepareMineruDocument(job.execPath, runSettings, {
				cacheDir: deps.cacheDir,
				abortSignal: job.controller.signal,
				force: job.force,
				recordSourcePath: job.recordSourcePath,
				...(job.seedSourcePaths ? { seedSourcePaths: job.seedSourcePaths } : {}),
				origin: job.upload ? "upload" : "local",
				...(job.submittedName ? { submittedName: job.submittedName } : {}),
				executor: deps.executor,
				allowAmbientInTest: deps.allowAmbientInTest,
				onProgress: (progress) => {
					if (job.status !== "running" || job.controller.signal.aborted) return;
					if (isSameProgress(job.progress, progress)) return;
					const prevStage = job.progress?.stage;
					job.progress = progress;
					job.activity = formatMineruProgressActivity(job.tier, progress);
					const now = Date.now();
					if (
						prevStage !== progress.stage ||
						progress.percent === 100 ||
						!job.lastProgressNotifyAt ||
						now - job.lastProgressNotifyAt >= 100
					) {
						clearProgressTimer(job);
						job.lastProgressNotifyAt = now;
						notifyChange();
					} else if (!job.progressTimer) {
						const wait = Math.max(10, 100 - (now - job.lastProgressNotifyAt));
						job.progressTimer = setTimeout(() => {
							job.progressTimer = undefined;
							if (job.status === "running" && !job.controller.signal.aborted) {
								job.lastProgressNotifyAt = Date.now();
								notifyChange();
							}
						}, wait);
						job.progressTimer.unref?.();
					}
				},
			});

			clearProgressTimer(job);
			if (job.status === "aborted" || job.controller.signal.aborted) {
				job.status = "aborted";
				job.finishedAt ??= new Date().toISOString();
				job.error ??= "Pre-parse aborted.";
				job.activity = undefined;
				job.progress = undefined;
				return;
			}

			job.finishedAt = new Date().toISOString();
			job.activity = undefined;
			job.progress = undefined;
			if (result.ok) {
				job.status = "completed";
				job.hit = result.hit;
				job.cacheKey = result.cacheKey;
				job.pageCount = result.meta.pageCount;
				job.backend = result.meta.backend;
				if (result.meta.title) job.archiveTitle = result.meta.title;
				job.archiveDir = result.cacheDir;
				job.error = undefined;
			} else if (result.reason === "aborted") {
				job.status = "aborted";
				job.error = result.error;
			} else {
				job.status = "failed";
				job.error = result.error;
				if (result.pageCount !== undefined) job.pageCount = result.pageCount;
			}
		} catch (err) {
			clearProgressTimer(job);
			if (job.status === "aborted" || (err instanceof Error && err.name === "AbortError")) {
				job.status = "aborted";
				job.finishedAt ??= new Date().toISOString();
				job.error ??= "Pre-parse aborted.";
			} else {
				job.status = "failed";
				job.finishedAt = new Date().toISOString();
				job.error = err instanceof Error ? err.message : String(err);
			}
			job.activity = undefined;
			job.progress = undefined;
		} finally {
			clearProgressTimer(job);
			runningIds.delete(job.id);
			if (job.tempDir) {
				await fs.rm(job.tempDir, { recursive: true, force: true }).catch(() => undefined);
			}
			pruneHistory();
			notifyChange();
			pumpQueue();
		}
	}

	function pumpQueue(): void {
		const concurrency = clampConcurrency(getSettings().preparseConcurrency);
		let started = false;
		while (runningIds.size < concurrency && queue.length > 0) {
			const nextId = queue.shift()!;
			const job = jobs.find((j) => j.id === nextId);
			if (!job || job.status !== "queued" || job.controller.signal.aborted) continue;
			job.status = "running";
			job.startedAt = new Date().toISOString();
			job.progress = { stage: "preflight", label: "Preparing document" };
			job.activity = formatMineruProgressActivity(job.tier, job.progress);
			job.lastProgressNotifyAt = Date.now();
			runningIds.add(job.id);
			started = true;
			void runJob(job);
		}
		if (started) notifyChange();
	}

	function findActiveJob(sourcePath: string, tier: MineruTier): InternalPreparseJob | undefined {
		return jobs.find(
			(job) =>
				job.recordSourcePath &&
				job.sourcePath === sourcePath &&
				job.tier === tier &&
				(job.status === "queued" || job.status === "running"),
		);
	}

	async function enqueuePaths(input: EnqueuePathsInput): Promise<EnqueuePreparseResult> {
		const source = input.source ?? "manual";
		const settings = getSettings();
		if (source === "auto" && !(settings.autoPreparse ?? DEFAULT_MINERU_SETTINGS.autoPreparse)) {
			return {
				ok: true,
				enqueued: [],
				deduplicated: [],
				skipped: input.paths.map((p) => ({ path: p, reason: "auto_disabled" })),
				errors: [],
			};
		}

		const availability = getAvailability();
		if (!availability.enabled) {
			return { ok: false, reason: "disabled", error: availability.reason! };
		}
		if (!availability.available) {
			return { ok: false, reason: "unavailable", error: availability.reason! };
		}

		const requestedTier = input.tier !== undefined ? (isMineruTier(input.tier) ? input.tier : null) : settings.tier;
		if (requestedTier === null) {
			return { ok: false, reason: "invalid", error: "Invalid MinerU quality tier." };
		}

		let policy: ResolvedFileAccessPolicy;
		try {
			policy = getPolicy();
		} catch (err) {
			return { ok: false, reason: "invalid", error: err instanceof Error ? err.message : String(err) };
		}

		const allowDirectories = source === "manual" && input.allowDirectories === true;
		const force = input.force === true;
		const rootCache = cacheRoot();
		const ignoreCase = process.platform === "win32";

		const candidateFiles: string[] = [];
		const seenCandidates = new Set<string>();
		const skipped: EnqueueSkippedEntry[] = [];
		const errors: EnqueueErrorEntry[] = [];
		let truncated = false;

		const addCandidate = (filePath: string) => {
			if (seenCandidates.has(filePath)) return;
			seenCandidates.add(filePath);
			candidateFiles.push(filePath);
		};

		for (const raw of input.paths) {
			const trimmed = raw.trim();
			if (!trimmed) continue;
			if (!allowDirectories && isDirectoryReference(trimmed)) {
				skipped.push({ path: raw, reason: "directory_skipped" });
				continue;
			}
			let resolved: string;
			try {
				resolved = resolveSourcePath(trimmed, policy);
			} catch (err) {
				errors.push({ path: raw, error: err instanceof Error ? err.message : String(err) });
				continue;
			}
			if (isWithin(resolved, rootCache, ignoreCase)) {
				skipped.push({ path: raw, reason: "cache_path" });
				continue;
			}
			let stat: Awaited<ReturnType<typeof fs.stat>>;
			try {
				stat = await fs.stat(resolved);
			} catch {
				errors.push({ path: raw, error: "File or folder not found." });
				continue;
			}

			if (stat.isDirectory()) {
				if (!allowDirectories) {
					skipped.push({ path: raw, reason: "directory_skipped" });
					continue;
				}
				let foundInDir = 0;
				try {
					await walkFiles(
						resolved,
						async (walkedPath) => {
							if (isWithin(walkedPath, rootCache, ignoreCase)) return false;
							if (!isMineruSupportedPath(walkedPath)) return false;
							try {
								const fileStat = await fs.stat(walkedPath);
								if (!fileStat.isFile() || fileStat.size === 0) return false;
							} catch {
								return false;
							}
							if (candidateFiles.length >= MAX_PREPARSE_SCAN_FILES) {
								truncated = true;
								return true;
							}
							addCandidate(walkedPath);
							foundInDir++;
							return false;
						},
						undefined,
						{ policy },
					);
				} catch (err) {
					errors.push({ path: raw, error: err instanceof Error ? err.message : String(err) });
					continue;
				}
				if (foundInDir === 0) {
					skipped.push({ path: raw, reason: "no_supported_files" });
				}
				continue;
			}

			if (!stat.isFile()) {
				skipped.push({ path: raw, reason: "not_a_file" });
				continue;
			}
			if (!isMineruSupportedPath(resolved)) {
				skipped.push({ path: raw, reason: "unsupported" });
				continue;
			}
			if (stat.size === 0) {
				errors.push({ path: raw, error: "File is empty." });
				continue;
			}
			if (candidateFiles.length >= MAX_PREPARSE_SCAN_FILES) {
				truncated = true;
				break;
			}
			addCandidate(resolved);
		}

		const enqueued: MineruPreparseJobSnapshot[] = [];
		const deduplicated: MineruPreparseJobSnapshot[] = [];
		const now = new Date().toISOString();

		for (const filePath of candidateFiles) {
			const effectiveTier = effectiveMineruTierForPath(filePath, requestedTier);
			const existing = findActiveJob(filePath, effectiveTier);
			if (existing) {
				if (force && existing.status === "queued") existing.force = true;
				deduplicated.push(toSnapshot(existing));
				continue;
			}
			const job: InternalPreparseJob = {
				id: `preparse_${randomUUID()}`,
				sourcePath: filePath,
				execPath: filePath,
				displayName: displayNameOf(filePath),
				tier: effectiveTier,
				source,
				upload: false,
				force,
				recordSourcePath: true,
				status: "queued",
				createdAt: now,
				activity: `queued (${effectiveTier})`,
				progress: { stage: "queued", label: "Queued" },
				controller: new AbortController(),
			};
			jobs.push(job);
			queue.push(job.id);
			enqueued.push(toSnapshot(job));
		}

		if (enqueued.length > 0) {
			notifyChange();
			pumpQueue();
		}

		return {
			ok: true,
			enqueued,
			deduplicated,
			skipped,
			errors,
			...(truncated ? { truncated: true } : {}),
		};
	}

	async function enqueueUploadedFiles(
		files: readonly EnqueueUploadFile[],
		opts: { tier?: MineruTier; force?: boolean } = {},
	): Promise<EnqueuePreparseResult> {
		const settings = getSettings();
		const availability = getAvailability();
		if (!availability.enabled) {
			return { ok: false, reason: "disabled", error: availability.reason! };
		}
		if (!availability.available) {
			return { ok: false, reason: "unavailable", error: availability.reason! };
		}
		const requestedTier = opts.tier !== undefined ? (isMineruTier(opts.tier) ? opts.tier : null) : settings.tier;
		if (requestedTier === null) {
			return { ok: false, reason: "invalid", error: "Invalid MinerU quality tier." };
		}

		const enqueued: MineruPreparseJobSnapshot[] = [];
		const skipped: EnqueueSkippedEntry[] = [];
		const errors: EnqueueErrorEntry[] = [];
		const now = new Date().toISOString();

		for (const file of files) {
			if (!isMineruSupportedPath(file.name)) {
				skipped.push({ path: file.name, reason: "unsupported" });
				continue;
			}
			if (file.bytes.byteLength === 0) {
				errors.push({ path: file.name, error: "File is empty." });
				continue;
			}
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "lh-mineru-preparse-"));
			const safeBase = path.basename(file.name).replace(/[^a-zA-Z0-9._-]/g, "_") || "document.bin";
			const tmpPath = path.join(tempDir, safeBase);
			try {
				await fs.writeFile(tmpPath, file.bytes);
			} catch (err) {
				await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
				errors.push({ path: file.name, error: err instanceof Error ? err.message : String(err) });
				continue;
			}
			const effectiveTier = effectiveMineruTierForPath(file.name, requestedTier);
			const job: InternalPreparseJob = {
				id: `preparse_${randomUUID()}`,
				sourcePath: file.name,
				execPath: tmpPath,
				displayName: displayNameOf(file.name),
				tier: effectiveTier,
				source: "manual",
				upload: true,
				force: opts.force === true,
				recordSourcePath: false,
				submittedName: file.name,
				tempDir,
				status: "queued",
				createdAt: now,
				activity: `queued (${effectiveTier})`,
				progress: { stage: "queued", label: "Queued" },
				controller: new AbortController(),
			};
			jobs.push(job);
			queue.push(job.id);
			enqueued.push(toSnapshot(job));
		}

		if (enqueued.length > 0) {
			notifyChange();
			pumpQueue();
		}

		return { ok: true, enqueued, deduplicated: [], skipped, errors };
	}

	async function reparseCacheEntry(cacheKey: string, tier?: MineruTier, options?: { archivedOriginalOnly: true }): Promise<EnqueuePreparseResult> {
		const resolvedArchive = await resolveMineruArchiveArtifacts(cacheKey, deps.cacheDir);
		if (!resolvedArchive) {
			return { ok: false, reason: "invalid", error: "Cache entry not found." };
		}
		const { meta, originalPath } = resolvedArchive;
		const settings = getSettings();
		const availability = getAvailability();
		if (!availability.enabled) {
			return { ok: false, reason: "disabled", error: availability.reason! };
		}
		if (!availability.available) {
			return { ok: false, reason: "unavailable", error: availability.reason! };
		}
		const requestedTier = tier !== undefined ? (isMineruTier(tier) ? tier : null) : meta.tier;
		if (requestedTier === null) {
			return { ok: false, reason: "invalid", error: "Invalid MinerU quality tier." };
		}

		// Prefer the self-contained archived original so uploads and moved/deleted local files can re-parse directly.
		if (originalPath && isMineruSupportedPath(originalPath)) {
			try {
				if (options?.archivedOriginalOnly) {
					const real = await fs.realpath(originalPath);
					const archive = await fs.realpath(resolvedArchive.cacheDir);
					if (!isWithin(real, archive)) throw new Error("Archived original is outside the archive");
					resolveSourcePath(real, getPolicy());
					if (await hashFileSha256(real) !== meta.sha256) throw new Error("Archived original hash does not match the archive");
				}
				const st = await fs.stat(originalPath);
				if (st.isFile() && st.size > 0) {
					const submittedName = meta.submittedName ?? path.basename(originalPath);
					const effectiveTier = effectiveMineruTierForPath(submittedName, requestedTier);
					const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "lh-mineru-preparse-"));
					const safeBase = path.basename(submittedName).replace(/[^a-zA-Z0-9._-]/g, "_") || "document.bin";
					const tmpPath = path.join(tempDir, safeBase);
					try {
						await fs.copyFile(originalPath, tmpPath);
						if (options?.archivedOriginalOnly && await hashFileSha256(tmpPath) !== meta.sha256) {
							throw new Error("Archived original changed while copying");
						}
					} catch (err) {
						await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
						return { ok: false, reason: "invalid", error: err instanceof Error ? err.message : String(err) };
					}
					const isUpload = meta.origin === "upload" || (meta.origin !== "local" && meta.sourcePaths.length === 0);
					const now = new Date().toISOString();
					const job: InternalPreparseJob = {
						id: `preparse_${randomUUID()}`,
						sourcePath: isUpload ? submittedName : (meta.sourcePaths[0] ?? submittedName),
						execPath: tmpPath,
						displayName: meta.title ?? displayNameOf(submittedName),
						tier: effectiveTier,
						source: "manual",
						upload: isUpload,
						force: true,
						recordSourcePath: false,
						...(!isUpload && meta.sourcePaths.length > 0 ? { seedSourcePaths: meta.sourcePaths } : {}),
						submittedName,
						tempDir,
						status: "queued",
						createdAt: now,
						activity: `queued (${effectiveTier})`,
						progress: { stage: "queued", label: "Queued" },
						controller: new AbortController(),
					};
					jobs.push(job);
					queue.push(job.id);
					notifyChange();
					pumpQueue();
					return { ok: true, enqueued: [toSnapshot(job)], deduplicated: [], skipped: [], errors: [] };
				}
			} catch (error) {
				if (options?.archivedOriginalOnly) return { ok: false, reason: "invalid", error: error instanceof Error ? error.message : String(error) };
				/* fall back to external sourcePaths below */
			}
		}
		if (options?.archivedOriginalOnly) return { ok: false, reason: "invalid", error: "Archived original is unavailable" };

		let policy: ResolvedFileAccessPolicy;
		try {
			policy = getPolicy();
		} catch (err) {
			return { ok: false, reason: "invalid", error: err instanceof Error ? err.message : String(err) };
		}
		for (const candidate of meta.sourcePaths) {
			try {
				const resolved = resolveSourcePath(candidate, policy);
				const stat = await fs.stat(resolved);
				if (stat.isFile() && stat.size > 0 && isMineruSupportedPath(resolved)) {
					return await enqueuePaths({
						paths: [resolved],
						tier: requestedTier,
						allowDirectories: false,
						force: true,
						source: "manual",
					});
				}
			} catch {
				/* try next sourcePath */
			}
		}
		return {
			ok: false,
			reason: "invalid",
			error: "Original source file is unavailable or outside allowed folders. Select the file again to re-parse.",
		};
	}

	function abortJob(jobId: string): { ok: true } | { ok: false; reason: "not_found" | "not_running" } {
		const job = jobs.find((j) => j.id === jobId);
		if (!job) return { ok: false, reason: "not_found" };
		if (job.status !== "queued" && job.status !== "running") {
			return { ok: false, reason: "not_running" };
		}
		const queueIndex = queue.indexOf(jobId);
		if (queueIndex !== -1) queue.splice(queueIndex, 1);
		clearProgressTimer(job);
		job.status = "aborted";
		job.finishedAt = new Date().toISOString();
		job.error = "Pre-parse aborted.";
		job.activity = undefined;
		job.progress = undefined;
		job.controller.abort();
		if (job.tempDir && !runningIds.has(job.id)) {
			void fs.rm(job.tempDir, { recursive: true, force: true }).catch(() => undefined);
		}
		pruneHistory();
		notifyChange();
		return { ok: true };
	}

	function clearFinished(): number {
		let removed = 0;
		for (let i = jobs.length - 1; i >= 0; i--) {
			if (isFinishedStatus(jobs[i]!.status)) {
				jobs.splice(i, 1);
				removed++;
			}
		}
		if (removed > 0) emit("mineru-changed", {});
		return removed;
	}

	function listJobs(): MineruPreparseJobSnapshot[] {
		return [...jobs].reverse().map(toSnapshot);
	}

	function activeActivities(): ActivePreparseActivity[] {
		const active: ActivePreparseActivity[] = [];
		for (const job of jobs) {
			if (job.status !== "queued" && job.status !== "running") continue;
			active.push({
				id: job.id,
				title: job.displayName,
				sourcePath: job.sourcePath,
				tier: job.tier,
				status: job.status,
				source: job.source,
				activity: job.activity ?? (job.status === "queued" ? `queued (${job.tier})` : `mineru (${job.tier}): preprocessing`),
				...(job.progress ? { progress: job.progress } : {}),
				startedAt: Date.parse(job.startedAt ?? job.createdAt) || Date.now(),
			});
		}
		return active.sort((a, b) => a.startedAt - b.startedAt);
	}

	async function getStatuses(rawPaths: readonly string[]): Promise<MineruPathStatusEntry[]> {
		const settings = getSettings();
		if (!settings.enabled) {
			return rawPaths.map((p) => ({ path: p, status: "idle" }));
		}
		let policy: ResolvedFileAccessPolicy;
		try {
			policy = getPolicy();
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return rawPaths.map((p) => ({ path: p, status: "failed", error: msg }));
		}

		const configuredTier = isMineruTier(settings.tier) ? settings.tier : DEFAULT_MINERU_SETTINGS.tier;
		const unique = [...new Set(rawPaths)];
		const byPath = new Map<string, MineruPathStatusEntry>();

		for (const rawPath of unique) {
			const trimmed = rawPath.trim();
			if (!trimmed || isDirectoryReference(trimmed) || !isMineruSupportedPath(trimmed)) {
				byPath.set(rawPath, { path: rawPath, status: "idle" });
				continue;
			}
			let resolved: string;
			try {
				resolved = resolveSourcePath(trimmed, policy);
			} catch (err) {
				byPath.set(rawPath, {
					path: rawPath,
					status: "failed",
					error: err instanceof Error ? err.message : String(err),
				});
				continue;
			}
			const effectiveTier = effectiveMineruTierForPath(resolved, configuredTier);
			let matchedActive: InternalPreparseJob | undefined;
			let latestFinished: InternalPreparseJob | undefined;
			for (let i = jobs.length - 1; i >= 0; i--) {
				const job = jobs[i]!;
				if (!job.recordSourcePath || job.sourcePath !== resolved || job.tier !== effectiveTier) continue;
				if (job.status === "running" || job.status === "queued") {
					matchedActive = job;
					break;
				}
				if (!latestFinished) latestFinished = job;
			}
			if (matchedActive) {
				byPath.set(rawPath, {
					path: rawPath,
					status: matchedActive.status === "running" ? "running" : "queued",
					tier: effectiveTier,
					...(matchedActive.activity ? { activity: matchedActive.activity } : {}),
					...(matchedActive.progress ? { progress: matchedActive.progress } : {}),
				});
				continue;
			}
			const inspected = await inspectMineruPathCache(
				resolved,
				{ ...settings, tier: effectiveTier },
				{ cacheDir: deps.cacheDir },
			);
			if (inspected.status === "cached") {
				byPath.set(rawPath, {
					path: rawPath,
					status: "cached",
					cacheKey: inspected.cacheKey,
					tier: inspected.tier,
					pageCount: inspected.pageCount,
				});
			} else if (inspected.status === "running") {
				byPath.set(rawPath, {
					path: rawPath,
					status: "running",
					tier: inspected.tier,
				});
			} else if (inspected.status === "unavailable") {
				byPath.set(rawPath, {
					path: rawPath,
					status: "failed",
					tier: effectiveTier,
					error: "File not found or empty.",
				});
			} else if (latestFinished?.status === "failed") {
				byPath.set(rawPath, {
					path: rawPath,
					status: "failed",
					tier: effectiveTier,
					error: latestFinished.error,
				});
			} else {
				byPath.set(rawPath, {
					path: rawPath,
					status: "idle",
					tier: effectiveTier,
				});
			}
		}

		return rawPaths.map((rawPath) => byPath.get(rawPath) ?? { path: rawPath, status: "idle" });
	}

	async function snapshot(): Promise<MineruPreparseSnapshot> {
		return {
			availability: getAvailability(),
			jobs: listJobs(),
			cache: await listMineruCacheEntries(deps.cacheDir),
		};
	}

	function refreshQueue(): void {
		pumpQueue();
	}

	return {
		getAvailability,
		snapshot,
		listJobs,
		activeActivities,
		enqueuePaths,
		enqueueUploadedFiles,
		reparseCacheEntry,
		getStatuses,
		abortJob,
		clearFinished,
		refreshQueue,
	};
}

export type MineruPreparseManager = ReturnType<typeof createMineruPreparseManager>;

interface LhMineruPreparseGlobal {
	__lhMineruPreparse?: MineruPreparseManager;
}

export function getMineruPreparseManager(): MineruPreparseManager {
	const g = globalThis as typeof globalThis & LhMineruPreparseGlobal;
	return (g.__lhMineruPreparse ??= createMineruPreparseManager());
}

export function activePreparseActivities(): ActivePreparseActivity[] {
	return getMineruPreparseManager().activeActivities();
}

export function abortPreparseJob(jobId: string): { ok: true } | { ok: false; reason: "not_found" | "not_running" } {
	return getMineruPreparseManager().abortJob(jobId);
}

export function refreshMineruPreparseQueue(): void {
	getMineruPreparseManager().refreshQueue();
}

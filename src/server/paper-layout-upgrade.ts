import * as fs from "node:fs/promises";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import { hashFileSha256, inspectMineruLayoutCache, materializeMineruLayoutFromCache, resolveMineruArchiveArtifacts, resolveMineruEnvironment } from "../agent/subagents/mineru.ts";
import { capturePaperParagraphSnapshot, loadPaperDocument, relocatePaperArtifactsIfStale } from "../agent/tools/paper-document.ts";
import { isWithin } from "../agent/tools/file-access.ts";
import { resolveSourcePath } from "../agent/tools/fs-shared.ts";
import type { PaperSessionState } from "../core/contracts.ts";
import { isValidMineruCacheKey } from "../core/mineru.ts";
import { paperErrorResponse } from "./paper-errors.ts";
import { effectiveSettings, stores } from "./stores.ts";
import { getMineruPreparseManager } from "./mineru-preparse.ts";
import type { MineruProgress } from "../core/mineru.ts";

interface UpgradeOperation {
    status: "running" | "ready" | "error";
    source?: "cache" | "reparse";
    jobId?: string;
    error?: string;
    progress?: MineruProgress;
}
const operations = new Map<string, UpgradeOperation>();
const starts = new Map<string, Promise<UpgradeOperation>>();
const pollBindings = new Map<string, { expected: string; cacheKey: string }>();

class UpgradeError extends Error {
    constructor(message: string, readonly status: number) { super(message); }
}
function readyPaper(chatId: string) {
    const chat = stores.chatStore.getChat(chatId);
    if (!chat) throw new UpgradeError("Chat not found", 404);
    if (chat.kind !== "paper" || chat.paper?.status !== "ready" || !chat.paper.artifacts) {
        throw new UpgradeError("Paper document is not ready for this session", 409);
    }
    return chat.paper as PaperSessionState & { artifacts: NonNullable<PaperSessionState["artifacts"]> };
}
function binding(paper: PaperSessionState) {
    return JSON.stringify([paper.source, paper.artifacts?.cacheKey, paper.artifacts?.markdownPath]);
}
function requireBinding(chatId: string, expected: string) {
    const paper = readyPaper(chatId);
    if (binding(paper) !== expected) throw new UpgradeError("Paper archive binding changed; retry in the current session", 409);
    return paper;
}
async function authorizedArchive(chatId: string) {
    const paper = readyPaper(chatId);
    const expected = binding(paper);
    const cacheKey = paper.artifacts.cacheKey;
    if (!cacheKey || !isValidMineruCacheKey(cacheKey) || !isWithin(path.resolve(paper.artifacts.markdownPath), path.resolve(PATHS.mineruCache))) {
        throw new UpgradeError("Only this session's managed archive can be upgraded", 403);
    }
    const archive = await resolveMineruArchiveArtifacts(cacheKey);
    if (!archive?.originalPath) throw new UpgradeError("Archived original is unavailable", 409);
    const root = await fs.realpath(PATHS.mineruCache);
    const directory = await fs.realpath(archive.cacheDir);
    if (path.dirname(directory) !== root) throw new UpgradeError("Archive is outside the managed directory", 403);
    for (const file of [archive.markdownPath, archive.pagesJsonPath, archive.originalPath]) {
        const real = await fs.realpath(file);
        if (!isWithin(real, directory)) throw new UpgradeError("Archive companion is outside the managed archive", 403);
        resolveSourcePath(real);
    }
    const artifacts = await relocatePaperArtifactsIfStale(paper.artifacts);
    if (await fs.realpath(artifacts.markdownPath) !== await fs.realpath(archive.markdownPath)) {
        throw new UpgradeError("Session does not reference this managed archive", 403);
    }
    try {
        const blocks = await fs.realpath(path.join(directory, "blocks.json"));
        if (!isWithin(blocks, directory)) throw new UpgradeError("Layout index is outside the managed archive", 403);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (await hashFileSha256(archive.originalPath) !== archive.meta.sha256) {
        throw new UpgradeError("Archived original hash does not match the archive", 409);
    }
    requireBinding(chatId, expected);
    return { paper, archive, cacheKey, expected, artifacts };
}
function errorResponse(error: unknown) {
    if (error instanceof UpgradeError) return Response.json({ error: error.message }, { status: error.status });
    return paperErrorResponse(error, "Archive not found");
}

/** Read-only capability uses the same authorization as the mutation. */
export async function getPaperLayoutUpgradeCapability(chatId: string) {
    try {
        const target = await authorizedArchive(chatId);
        const settings = effectiveSettings().agent.mineru;
        const fromCache = await inspectMineruLayoutCache(target.cacheKey, { settings });
        requireBinding(chatId, target.expected);
        return { canUpgradeLayoutIndex: fromCache || (settings.enabled !== false && !!resolveMineruEnvironment(settings)), canUpgradeLayoutIndexFromCache: fromCache };
    } catch { return { canUpgradeLayoutIndex: false, canUpgradeLayoutIndexFromCache: false }; }
}

async function snapshotSharedSessions(cacheKey: string) {
    for (const summary of stores.chatStore.listChats()) {
        const paper = stores.chatStore.getChat(summary.id)?.paper;
        if (paper?.artifacts?.cacheKey !== cacheKey || paper.artifacts.paragraphSnapshot) continue;
        const expected = binding(paper);
        const snapshot = await capturePaperParagraphSnapshot(paper.artifacts);
        // The capture can await I/O. Merge only into the fresh, still-bound paper.
        const fresh = stores.chatStore.getChat(summary.id)?.paper;
        if (!fresh?.artifacts || binding(fresh) !== expected) continue;
        stores.chatStore.savePaperState(summary.id, {
            ...fresh, artifacts: { ...fresh.artifacts, paragraphSnapshot: fresh.artifacts.paragraphSnapshot ?? snapshot },
        });
    }
}

async function refreshSharedSessions(cacheKey: string) {
    for (const summary of stores.chatStore.listChats()) {
        const paper = stores.chatStore.getChat(summary.id)?.paper;
        if (paper?.artifacts?.cacheKey !== cacheKey) continue;
        const expected = binding(paper);
        const relocated = await relocatePaperArtifactsIfStale(paper.artifacts);
        const fresh = stores.chatStore.getChat(summary.id)?.paper;
        if (!fresh?.artifacts || binding(fresh) !== expected) continue;
        stores.chatStore.savePaperState(summary.id, {
            ...fresh, artifacts: { ...fresh.artifacts, markdownPath: relocated.markdownPath,
                pagesJsonPath: relocated.pagesJsonPath, imagesDir: relocated.imagesDir, pdfPath: relocated.pdfPath },
        });
    }
}

async function readOperation(cacheKey: string): Promise<UpgradeOperation | undefined> {
    const operation = operations.get(cacheKey);
    if (!operation?.jobId || operation.status !== "running") return operation;
    const job = getMineruPreparseManager().listJobs().find(job => job.id === operation.jobId);
    if (!job) return { ...operation, status: "error", error: "Upgrade task is no longer available; retry the upgrade" };
    operation.progress = job.progress;
    if (job.status === "failed" || job.status === "aborted") {
        operation.status = "error";
        operation.error = job.error || "Archive upgrade failed";
    } else if (job.status === "completed") {
        if (job.cacheKey !== cacheKey) {
            operation.status = "error";
            operation.error = "Reparsed document identity does not match the bound archive";
        } else {
            const archive = await resolveMineruArchiveArtifacts(cacheKey);
            const doc = archive && await loadPaperDocument({ markdownPath: archive.markdownPath, pagesJsonPath: archive.pagesJsonPath });
            if (!doc?.hasLayoutIndex) {
                operation.status = "error";
                operation.error = "Reparse finished without a layout index; the paper remains readable";
            } else {
                await refreshSharedSessions(cacheKey);
                operation.status = "ready";
            }
        }
    }
    return operation;
}

async function startUpgrade(chatId: string, target: Awaited<ReturnType<typeof authorizedArchive>>): Promise<UpgradeOperation> {
    if ((await loadPaperDocument(target.artifacts)).hasLayoutIndex) return { status: "ready" };
    requireBinding(chatId, target.expected);
    const hit = await materializeMineruLayoutFromCache(target.cacheKey, { settings: effectiveSettings().agent.mineru });
    requireBinding(chatId, target.expected);
    await authorizedArchive(chatId);
    if (hit) return { status: "ready", source: "cache" };
    await snapshotSharedSessions(target.cacheKey);
    await authorizedArchive(chatId);
    requireBinding(chatId, target.expected);
    const manager = getMineruPreparseManager();
    const result = await manager.reparseCacheEntry(target.cacheKey, target.archive.meta.tier, { archivedOriginalOnly: true });
    if (!result.ok) throw new UpgradeError(result.error, 409);
    const job = result.enqueued[0] ?? result.deduplicated[0];
    if (!job) throw new UpgradeError(result.errors[0]?.error ?? "Unable to enqueue archive upgrade", 409);
    try { requireBinding(chatId, target.expected); }
    catch (error) { manager.abortJob(job.id); throw error; }
    return { status: "running", source: "reparse", jobId: job.id, progress: job.progress };
}

/** Session-scoped entry point: no caller-supplied file path, tier or archive key. */
export async function upgradePaperLayoutResponse(chatId: string): Promise<Response> {
    try {
        const target = await authorizedArchive(chatId);
        pollBindings.set(chatId, { expected: target.expected, cacheKey: target.cacheKey });
        const current = await readOperation(target.cacheKey);
        if (current?.status === "running") return Response.json(current);
        let pending = starts.get(target.cacheKey);
        if (!pending) {
            pending = startUpgrade(chatId, target);
            starts.set(target.cacheKey, pending);
        }
        let operation: UpgradeOperation;
        try { operation = await pending; }
        finally { if (starts.get(target.cacheKey) === pending) starts.delete(target.cacheKey); }
        requireBinding(chatId, target.expected);
        operations.set(target.cacheKey, operation);
        return Response.json(operation);
    } catch (error) { return errorResponse(error); }
}
export async function getPaperLayoutUpgradeResponse(chatId: string): Promise<Response> {
    try {
        // Standard reparse replaces the archive directory atomically after staging.
        // A previously authorized poll can report progress across that brief gap.
        const poll = pollBindings.get(chatId);
        if (poll && binding(readyPaper(chatId)) === poll.expected && operations.get(poll.cacheKey)?.status === "running") {
            const running = await readOperation(poll.cacheKey);
            if (running?.status === "running") return Response.json(running);
        }
        const target = await authorizedArchive(chatId);
        const operation = await readOperation(target.cacheKey);
        if (operation) {
            // Refresh may legitimately relocate the same archive after standard reparse.
            const paper = readyPaper(chatId);
            if (paper.artifacts.cacheKey !== target.cacheKey || JSON.stringify(paper.source) !== JSON.stringify(target.paper.source)) throw new UpgradeError("Paper archive binding changed", 409);
            return Response.json(operation);
        }
        const document = await loadPaperDocument(target.artifacts);
        requireBinding(chatId, target.expected);
        return Response.json({ status: document.hasLayoutIndex ? "ready" : "idle" });
    } catch (error) { return errorResponse(error); }
}

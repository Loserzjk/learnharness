import * as fs from "node:fs/promises";
import * as path from "node:path";
import { emit } from "../core/events.ts";
import { PATHS } from "../../config.ts";
import {
	PAPER_OVERVIEW_SECTION_ID,
	initPaperSectionThreads,
	isMineruPdfPath,
	isPaperSectionThreadsEnabled,
	isValidMineruCacheKey,
	isValidPaperSectionId,
	type ChatRecord,
	type PaperArtifacts,
	type PaperSessionState,
	type PaperSourceSpec,
} from "../core/index.ts";
import { inspectMineruPathCache, resolveMineruArchiveArtifacts } from "../agent/subagents/mineru.ts";
import { abortPreparseJob, getMineruPreparseManager } from "../agent/subagents/mineru-preparse.ts";
import { resolveSourcePath } from "../agent/tools/fs-shared.ts";
import { loadPaperDocument, relocatePaperArtifactsIfStale, resolveMarkdownImageCandidates } from "../agent/tools/paper-document.ts";
import { effectiveSettings, stores } from "./stores.ts";
import { isTurnRunning } from "./turn-liveness.ts";
import { runningSectionId } from "./turn-runs.ts";

export type PaperCreationResolution =
	| { ok: true; paper: PaperSessionState; defaultTitle: string }
	| { ok: false; status: number; error: string; code?: string };

function detectTitleFromMarkdown(markdown: string): string | undefined {
	for (const line of markdown.replace(/\r\n/g, "\n").split("\n").slice(0, 60)) {
		const m = /^#\s+(.+?)\s*$/.exec(line.trim());
		if (m?.[1]) return m[1].trim();
	}
	return undefined;
}

async function initialPaperArtifacts(artifacts: PaperArtifacts): Promise<PaperArtifacts> {
	// Freeze the same document that determines the initial paragraph source. A
	// resolved selection can be bound after a concurrent archive replacement.
	const document = await loadPaperDocument({ ...artifacts, paragraphSource: "layout" });
	return {
		...artifacts,
		paragraphSource: document.hasLayoutIndex ? "layout" : "pages",
		paragraphSnapshot: document.paragraphs.map(p => ({ page: p.page, markdown: p.text })),
	};
}

async function resolveCacheKeyCreation(
	cacheKey: string,
	sourceOverride?: PaperSourceSpec,
): Promise<PaperCreationResolution> {
	if (!isValidMineruCacheKey(cacheKey)) {
		return { ok: false, status: 400, error: "Invalid MinerU cache key." };
	}
	const archive = await resolveMineruArchiveArtifacts(cacheKey);
	if (!archive) {
		return { ok: false, status: 400, error: "Selected MinerU cache entry is missing or invalid." };
	}

	const { meta, markdownPath, pagesJsonPath, imagesDir, originalPath } = archive;

	let resolvedMdPath: string;
	try {
		resolvedMdPath = resolveSourcePath(markdownPath);
	} catch (error) {
		return { ok: false, status: 403, error: error instanceof Error ? error.message : String(error) };
	}

	let detectedTitle: string | undefined;
	try {
		const md = await fs.readFile(resolvedMdPath, "utf8");
		detectedTitle = detectTitleFromMarkdown(md);
	} catch {
		/* fallback to metadata/filename */
	}

	const firstSource = sourceOverride?.sourcePath ?? meta.sourcePaths[0];
	const archivedPdf = originalPath && isMineruPdfPath(originalPath) ? originalPath : undefined;
	const preferredPdfPath = archivedPdf ?? firstSource;
	const baseName = firstSource ? path.basename(firstSource, path.extname(firstSource)) : undefined;
	const title = detectedTitle || meta.title;
	const defaultTitle = title || baseName || "Untitled paper";

	return {
		ok: true,
		defaultTitle,
		paper: {
			source: sourceOverride ?? {
				kind: "mineru-cache",
				cacheKey,
				...(firstSource ? { sourcePath: firstSource } : {}),
				label: firstSource ? path.basename(firstSource) : defaultTitle,
			},
			status: "ready",
			artifacts: await initialPaperArtifacts({
				markdownPath,
				pagesJsonPath,
				...(imagesDir ? { imagesDir } : {}),
				...(preferredPdfPath ? { pdfPath: preferredPdfPath } : {}),
				pageCount: meta.pageCount,
				...(title ? { title } : {}),
				tier: meta.tier,
				cacheKey,
			}),
		},
	};
}

const PREFERRED_MD_NAMES = ["full.md", "markdown.md", "main.md", "index.md"];

async function validateMarkdownImageRefs(markdown: string, markdownDir: string, imagesDir?: string): Promise<void> {
	for (const candidate of resolveMarkdownImageCandidates(markdown, { markdownDir, imagesDir })) {
		resolveSourcePath(candidate);
	}
}

async function isExistingDir(dirPath: string): Promise<boolean> {
	try {
		return (await fs.stat(dirPath)).isDirectory();
	} catch {
		return false;
	}
}

async function isExistingFile(filePath: string): Promise<boolean> {
	try {
		return (await fs.stat(filePath)).isFile();
	} catch {
		return false;
	}
}

async function resolveExternalMarkdownCreation(
	resolvedMdPath: string,
	sourceKind: "mineru-md" | "mineru-dir",
	label: string,
	originalSourcePath: string,
	pdfPath?: string,
): Promise<PaperCreationResolution> {
	let markdown: string;
	try {
		markdown = await fs.readFile(resolvedMdPath, "utf8");
	} catch {
		return { ok: false, status: 400, error: `Could not read Markdown file: ${resolvedMdPath}` };
	}
	if (!markdown.trim()) {
		return { ok: false, status: 400, error: "Selected Markdown file is empty." };
	}

	const mdDir = path.dirname(resolvedMdPath);
	const candidateImagesDir = path.join(mdDir, "images");
	let imagesDir: string | undefined;
	if (await isExistingDir(candidateImagesDir)) {
		try {
			imagesDir = resolveSourcePath(candidateImagesDir);
		} catch (error) {
			return { ok: false, status: 403, error: error instanceof Error ? error.message : String(error) };
		}
	}

	const candidatePagesJson = path.join(mdDir, "pages.json");
	let pagesJsonPath: string | undefined;
	if (await isExistingFile(candidatePagesJson)) {
		try {
			pagesJsonPath = resolveSourcePath(candidatePagesJson);
		} catch (error) {
			return { ok: false, status: 403, error: error instanceof Error ? error.message : String(error) };
		}
	}

	try {
		await validateMarkdownImageRefs(markdown, mdDir, imagesDir);
	} catch (error) {
		return { ok: false, status: 403, error: error instanceof Error ? error.message : String(error) };
	}

	const detectedTitle = detectTitleFromMarkdown(markdown);
	const baseName = path.basename(resolvedMdPath, path.extname(resolvedMdPath));
	const defaultTitle = detectedTitle || (sourceKind === "mineru-dir" ? label : baseName) || "Untitled paper";

	return {
		ok: true,
		defaultTitle,
		paper: {
			source: {
				kind: sourceKind,
				sourcePath: originalSourcePath,
				label,
			},
			status: "ready",
			artifacts: await initialPaperArtifacts({
				markdownPath: resolvedMdPath,
				...(pagesJsonPath ? { pagesJsonPath } : {}),
				...(imagesDir ? { imagesDir } : {}),
				...(pdfPath ? { pdfPath } : {}),
				...(detectedTitle ? { title: detectedTitle } : {}),
			}),
		},
	};
}

async function pickMainMarkdownInDir(dirPath: string): Promise<string | null> {
	const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
	const mdFiles: Array<{ name: string; fullPath: string; size: number }> = [];
	for (const entry of entries) {
		if (!entry.isFile() || entry.name.startsWith(".")) continue;
		const ext = path.extname(entry.name).toLowerCase();
		if (ext !== ".md" && ext !== ".markdown") continue;
		const fullPath = path.join(dirPath, entry.name);
		const stat = await fs.stat(fullPath).catch(() => null);
		if (stat && stat.size > 0) {
			mdFiles.push({ name: entry.name, fullPath, size: stat.size });
		}
	}
	if (mdFiles.length === 0) return null;

	const dirMd = `${path.basename(dirPath).toLowerCase()}.md`;
	for (const preferred of [...PREFERRED_MD_NAMES, dirMd]) {
		const hit = mdFiles.find((f) => f.name.toLowerCase() === preferred);
		if (hit) return hit.fullPath;
	}

	const nonReadme = mdFiles.filter((f) => f.name.toLowerCase() !== "readme.md");
	const pool = nonReadme.length > 0 ? nonReadme : mdFiles;
	pool.sort((a, b) => b.size - a.size || a.name.localeCompare(b.name));
	return pool[0]?.fullPath ?? null;
}

async function resolveExternalDirCreation(resolvedDir: string): Promise<PaperCreationResolution> {
	let mainMd = await pickMainMarkdownInDir(resolvedDir);
	if (!mainMd) {
		for (const sub of ["auto", "ocr", "vlm"]) {
			const subDir = path.join(resolvedDir, sub);
			if (await isExistingDir(subDir)) {
				mainMd = await pickMainMarkdownInDir(subDir);
				if (mainMd) break;
			}
		}
	}
	if (!mainMd) {
		return {
			ok: false,
			status: 400,
			error: "No valid Markdown (.md) file found in the selected MinerU output directory.",
		};
	}

	let resolvedMdPath: string;
	try {
		resolvedMdPath = resolveSourcePath(mainMd);
	} catch (error) {
		return { ok: false, status: 403, error: error instanceof Error ? error.message : String(error) };
	}

	// Detect optional original PDF in the same directory if present.
	let pdfPath: string | undefined;
	const entries = await fs.readdir(resolvedDir, { withFileTypes: true }).catch(() => []);
	const pdfs = entries.filter((e) => e.isFile() && path.extname(e.name).toLowerCase() === ".pdf");
	if (pdfs.length === 1) {
		try {
			pdfPath = resolveSourcePath(path.join(resolvedDir, pdfs[0]!.name));
		} catch {
			pdfPath = undefined;
		}
	}

	return resolveExternalMarkdownCreation(
		resolvedMdPath,
		"mineru-dir",
		path.basename(resolvedDir),
		resolvedDir,
		pdfPath,
	);
}

function withInitialSectionThreads(res: PaperCreationResolution): PaperCreationResolution {
	if (!res.ok) return res;
	return {
		...res,
		paper: {
			...res.paper,
			sectionMode: "threads",
			activeSectionId: PAPER_OVERVIEW_SECTION_ID,
			sections: initPaperSectionThreads(),
		},
	};
}

export async function resolvePaperCreation(rawPaper: unknown): Promise<PaperCreationResolution> {
	return withInitialSectionThreads(await resolvePaperCreationInner(rawPaper));
}

async function resolvePaperCreationInner(rawPaper: unknown): Promise<PaperCreationResolution> {
	if (!rawPaper || typeof rawPaper !== "object") {
		return { ok: false, status: 400, error: "A paper session requires a main paper selection." };
	}
	const input = rawPaper as { cacheKey?: unknown; sourcePath?: unknown; kind?: unknown };
	const cacheKey = typeof input.cacheKey === "string" ? input.cacheKey.trim() : "";
	if (cacheKey) {
		return resolveCacheKeyCreation(cacheKey);
	}

	const rawSourcePath = typeof input.sourcePath === "string" ? input.sourcePath.trim() : "";
	if (!rawSourcePath) {
		return { ok: false, status: 400, error: "A paper session requires a MinerU cacheKey or a local sourcePath." };
	}

	let resolvedPath: string;
	try {
		resolvedPath = resolveSourcePath(rawSourcePath);
	} catch (error) {
		return { ok: false, status: 403, error: error instanceof Error ? error.message : String(error) };
	}

	let stat: Awaited<ReturnType<typeof fs.stat>>;
	try {
		stat = await fs.stat(resolvedPath);
	} catch {
		return { ok: false, status: 400, error: `Main paper path not found: ${rawSourcePath}` };
	}

	if (stat.isFile() && path.extname(resolvedPath).toLowerCase() === ".pdf") {
		const mineruSettings = effectiveSettings().agent.mineru;
		const inspection = await inspectMineruPathCache(resolvedPath, mineruSettings);
		const label = path.basename(resolvedPath);
		const baseName = path.basename(resolvedPath, path.extname(resolvedPath)) || label;

		if (inspection.status === "cached") {
			return resolveCacheKeyCreation(inspection.cacheKey, {
				kind: "pdf",
				sourcePath: resolvedPath,
				label,
			});
		}

		const manager = getMineruPreparseManager();
		const enqueueResult = await manager.enqueuePaths({
			paths: [resolvedPath],
			source: "manual",
		});

		if (!enqueueResult.ok) {
			if (enqueueResult.reason === "disabled") {
				return {
					ok: false,
					status: 409,
					code: "mineru_disabled",
					error: "MinerU preprocessing is disabled. Enable MinerU in Settings → Agent → Tools → MinerU to parse raw PDFs (no pdfjs fallback).",
				};
			}
			if (enqueueResult.reason === "unavailable") {
				return {
					ok: false,
					status: 503,
					code: "mineru_unavailable",
					error: "MinerU is not installed or configured on this machine. Configure MinerU in Settings → Agent → Tools → MinerU to parse raw PDFs.",
				};
			}
			return { ok: false, status: 400, error: enqueueResult.error };
		}

		if (enqueueResult.errors.length > 0) {
			return { ok: false, status: 400, error: enqueueResult.errors[0]!.error };
		}

		const job = enqueueResult.enqueued[0] ?? enqueueResult.deduplicated[0];
		if (!job) {
			return { ok: false, status: 400, error: "Could not start MinerU parsing for the selected PDF." };
		}

		return {
			ok: true,
			defaultTitle: baseName,
			paper: {
				source: {
					kind: "pdf",
					sourcePath: resolvedPath,
					label,
				},
				status: "parsing",
				jobId: job.id,
			},
		};
	}

	if (stat.isFile()) {
		const ext = path.extname(resolvedPath).toLowerCase();
		if (ext === ".md" || ext === ".markdown") {
			return resolveExternalMarkdownCreation(
				resolvedPath,
				"mineru-md",
				path.basename(resolvedPath),
				resolvedPath,
			);
		}
	}

	if (stat.isDirectory()) {
		return resolveExternalDirCreation(resolvedPath);
	}

	return {
		ok: false,
		status: 400,
		error: "Unsupported main paper format. Expected a .pdf, .md file, or MinerU output directory.",
	};
}

export async function syncPaperSessionState(chatId: string): Promise<ChatRecord | null> {
	const record = stores.chatStore.getChat(chatId);
	if (!record || record.kind !== "paper" || !record.paper) return record;
	if (record.paper.status === "ready") {
		const artifacts = record.paper.artifacts;
		if (artifacts) {
			const relocated = await relocatePaperArtifactsIfStale(artifacts);
			if (relocated !== artifacts) {
				stores.chatStore.savePaperState(chatId, {
					...record.paper,
					artifacts: relocated,
				});
				return stores.chatStore.getChat(chatId);
			}
		}
		return record;
	}
	if (record.paper.status !== "parsing") return record;

	const jobId = record.paper.jobId;
	const job = jobId ? getMineruPreparseManager().listJobs().find((j) => j.id === jobId) : undefined;

	if (job?.status === "completed" && job.cacheKey) {
		const resolved = await resolveCacheKeyCreation(job.cacheKey, record.paper.source);
		if (resolved.ok) {
			stores.chatStore.savePaperState(chatId, {
				...resolved.paper,
				jobId: job.id,
				...(record.paper.sectionMode ? { sectionMode: record.paper.sectionMode } : {}),
				...(record.paper.activeSectionId ? { activeSectionId: record.paper.activeSectionId } : {}),
				...(record.paper.sections ? { sections: record.paper.sections } : {}),
			});
			return stores.chatStore.getChat(chatId);
		}
		stores.chatStore.savePaperState(chatId, {
			...record.paper,
			status: "error",
			error: resolved.error,
		});
		return stores.chatStore.getChat(chatId);
	}

	if (job?.status === "failed" || job?.status === "aborted") {
		stores.chatStore.savePaperState(chatId, {
			...record.paper,
			status: "error",
			error: job.error ?? (job.status === "aborted" ? "MinerU parsing was cancelled." : "MinerU parsing failed."),
		});
		return stores.chatStore.getChat(chatId);
	}

	if (!job && record.paper.source.kind === "pdf" && record.paper.source.sourcePath) {
		const inspection = await inspectMineruPathCache(record.paper.source.sourcePath, effectiveSettings().agent.mineru);
		if (inspection.status === "cached") {
			const resolved = await resolveCacheKeyCreation(inspection.cacheKey, record.paper.source);
			if (resolved.ok) {
				stores.chatStore.savePaperState(chatId, resolved.paper);
				return stores.chatStore.getChat(chatId);
			}
		} else if (inspection.status !== "running") {
			stores.chatStore.savePaperState(chatId, {
				...record.paper,
				status: "error",
				error: "MinerU parsing job was interrupted. Please retry.",
			});
			return stores.chatStore.getChat(chatId);
		}
	}

	return record;
}

export type PaperActionResult =
	| { ok: true; paper: PaperSessionState; title?: string }
	| { ok: false; status: number; error: string; code?: string };

export async function cancelPaperPreparse(chatId: string): Promise<PaperActionResult> {
	const record = stores.chatStore.getChat(chatId);
	if (!record || record.kind !== "paper" || !record.paper) {
		return { ok: false, status: 404, error: "Paper session not found." };
	}
	if (record.paper.status !== "parsing") {
		return { ok: false, status: 409, error: "Main paper is not currently parsing." };
	}
	if (record.paper.jobId) {
		abortPreparseJob(record.paper.jobId);
	}
	const nextPaper: PaperSessionState = {
		...record.paper,
		status: "error",
		error: "MinerU parsing was cancelled by user.",
	};
	stores.chatStore.savePaperState(chatId, nextPaper);
	return { ok: true, paper: nextPaper };
}

export async function retryPaperPreparse(chatId: string): Promise<PaperActionResult> {
	const record = stores.chatStore.getChat(chatId);
	if (!record || record.kind !== "paper" || !record.paper) {
		return { ok: false, status: 404, error: "Paper session not found." };
	}
	if (record.paper.status !== "error") {
		return { ok: false, status: 409, error: "Main paper is not in a failed state." };
	}
	const src = record.paper.source;
	const resolved = await resolvePaperCreation(
		src.cacheKey ? { cacheKey: src.cacheKey } : { sourcePath: src.sourcePath },
	);
	if (!resolved.ok) return resolved;
	stores.chatStore.savePaperState(chatId, resolved.paper);
	return { ok: true, paper: resolved.paper };
}

export async function replacePaperSource(chatId: string, rawPaper: unknown): Promise<PaperActionResult> {
	const record = stores.chatStore.getChat(chatId);
	if (!record || record.kind !== "paper" || !record.paper) {
		return { ok: false, status: 404, error: "Paper session not found." };
	}
	if (record.messages.some((m) => m.role === "assistant" || m.role === "user")) {
		return { ok: false, status: 409, error: "Cannot replace the main paper after formal reading has started." };
	}
	if (record.paper.status === "parsing" && record.paper.jobId) {
		abortPreparseJob(record.paper.jobId);
	}
	const resolved = await resolvePaperCreation(rawPaper);
	if (!resolved.ok) return resolved;
	stores.chatStore.savePaperState(chatId, resolved.paper);
	stores.chatStore.renameChat(chatId, resolved.defaultTitle);
	return { ok: true, paper: resolved.paper, title: resolved.defaultTitle };
}

export function resetPaperSection(chatId: string, sectionId: string): PaperActionResult {
	const record = stores.chatStore.getChat(chatId);
	if (!record || record.kind !== "paper" || !record.paper) {
		return { ok: false, status: 404, error: "Paper session not found." };
	}
	if (!isPaperSectionThreadsEnabled(record.paper)) {
		return { ok: false, status: 400, error: "Section threads are not enabled on this session." };
	}
	if (!sectionId || !isValidPaperSectionId(record.paper, sectionId)) {
		return { ok: false, status: 400, error: `Invalid paper sectionId: ${sectionId || "(empty)"}` };
	}
	const existingThread = record.paper.sections?.[sectionId];
	if (existingThread?.archived) {
		return { ok: false, status: 400, error: "Archived sections are read-only and cannot be reset." };
	}
	const activeRunning = runningSectionId(chatId);
	if (isTurnRunning(chatId) && activeRunning === sectionId) {
		return {
			ok: false,
			status: 409,
			code: "section_running",
			error: "Cannot reset a section while it is generating.",
		};
	}

	const clearedMessageIds = new Set((existingThread?.messages ?? []).map((m) => m.id));
	const now = new Date().toISOString();
	const nextThread = existingThread
		? (() => {
				const { digest: _digest, ...rest } = existingThread;
				return { ...rest, messages: [], updatedAt: now };
			})()
		: { sectionId, messages: [], updatedAt: now };

	const nextPaper: PaperSessionState = {
		...record.paper,
		sections: {
			...(record.paper.sections ?? {}),
			[sectionId]: nextThread,
		},
	};
	stores.chatStore.savePaperState(chatId, nextPaper);

	if (record.sideChats?.length) {
		stores.chatStore.updateSideChats(chatId, (threads) =>
			threads.filter(
				(t) =>
					t.anchor.sourceType === "paper" ||
					(t.sectionId ? t.sectionId !== sectionId : !clearedMessageIds.has(t.anchor.messageId)),
			),
		);
		emit("side-chats-changed", { chatId });
	}

	return { ok: true, paper: nextPaper };
}


import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isValidMineruCacheKey } from "../core/index.ts";
import { resolveMineruArchiveArtifacts } from "../agent/subagents/mineru.ts";
import { resolveSourcePath } from "../agent/tools/fs-shared.ts";
import { browserOnlyMode, desktopAPIAuthorized } from "./desktop-access.ts";
import { stores } from "./stores.ts";

export type FolderOpener = (dirPath: string) => Promise<void> | void;

/** Single test seam at the outermost OS process spawn boundary for opening archive folders. */
export const folderOpenerOverride: { current?: FolderOpener } = {};

export function spawnOsFolderOpener(dirPath: string): Promise<void> {
	if (folderOpenerOverride.current) {
		return Promise.resolve(folderOpenerOverride.current(dirPath));
	}
	const command =
		process.platform === "win32"
			? "explorer.exe"
			: process.platform === "darwin"
				? "open"
				: "xdg-open";
	return new Promise<void>((resolve, reject) => {
		const child = spawn(command, [dirPath], {
			shell: false,
			detached: true,
			stdio: "ignore",
		});
		let settled = false;
		child.once("error", (err) => {
			if (settled) return;
			settled = true;
			reject(err);
		});
		child.once("spawn", () => {
			if (settled) return;
			settled = true;
			child.unref();
			resolve();
		});
	});
}

function isLoopbackHost(hostHeader: string | null, requestUrl: string): boolean {
	let hostname: string;
	try {
		const rawHost = hostHeader ?? new URL(requestUrl).host;
		hostname = new URL(`http://${rawHost}`).hostname.toLowerCase();
	} catch {
		return false;
	}
	const bare = hostname.replace(/^\[|\]$/g, "");
	return bare === "localhost" || bare === "127.0.0.1" || bare === "::1";
}

function hasNonLoopbackForwardedIp(headers: Headers): boolean {
	const forwarded = headers.get("x-forwarded-for");
	const realIp = headers.get("x-real-ip");
	const candidates = [
		...(forwarded ? forwarded.split(",").map((s) => s.trim()) : []),
		...(realIp ? [realIp.trim()] : []),
	].filter(Boolean);
	for (const ip of candidates) {
		const normalized = ip.replace(/^\[|\]$/g, "").replace(/^::ffff:/i, "").toLowerCase();
		if (normalized !== "127.0.0.1" && normalized !== "::1" && normalized !== "localhost") {
			return true;
		}
	}
	return false;
}

export function isLocalFolderOpenRequest(
	request: Request,
	env: Record<string, string | undefined> = process.env,
): boolean {
	if (!browserOnlyMode(env)) {
		return desktopAPIAuthorized(request.headers, env);
	}
	if (desktopAPIAuthorized(request.headers, env) && env.LH_DESKTOP_API_SECRET) {
		return true;
	}
	if (hasNonLoopbackForwardedIp(request.headers)) {
		return false;
	}
	return isLoopbackHost(request.headers.get("host"), request.url);
}

async function resolveTargetDir(
	target: { cacheKey: string } | { chatId: string },
): Promise<{ ok: true; dirPath: string } | { ok: false; status: number; error: string }> {
	if ("cacheKey" in target) {
		if (!isValidMineruCacheKey(target.cacheKey)) {
			return { ok: false, status: 400, error: "Invalid MinerU cache key." };
		}
		const archive = await resolveMineruArchiveArtifacts(target.cacheKey);
		if (!archive) {
			return { ok: false, status: 404, error: "Parse archive not found." };
		}
		return { ok: true, dirPath: archive.cacheDir };
	}

	const chat = stores.chatStore.getChat(target.chatId);
	if (!chat || chat.kind !== "paper" || !chat.paper) {
		return { ok: false, status: 404, error: "Paper session not found." };
	}
	const { paper } = chat;
	const cacheKey = paper.artifacts?.cacheKey ?? (paper.source.kind === "mineru-cache" ? paper.source.cacheKey : undefined);
	let rawDir: string | undefined;
	if (cacheKey && isValidMineruCacheKey(cacheKey)) {
		const archive = await resolveMineruArchiveArtifacts(cacheKey);
		if (archive) rawDir = archive.cacheDir;
	}
	if (!rawDir && paper.artifacts?.markdownPath) {
		rawDir = path.dirname(paper.artifacts.markdownPath);
	} else if (!rawDir && paper.source.kind === "mineru-dir" && paper.source.sourcePath) {
		rawDir = paper.source.sourcePath;
	} else if (!rawDir && paper.source.kind === "mineru-md" && paper.source.sourcePath) {
		rawDir = path.dirname(paper.source.sourcePath);
	}
	if (!rawDir) {
		return { ok: false, status: 404, error: "Paper session has no local directory." };
	}
	return { ok: true, dirPath: rawDir };
}

export async function handleOpenMineruFolder(
	request: Request,
	body: unknown,
): Promise<{ status: number; payload: Record<string, unknown> }> {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return { status: 400, payload: { ok: false, error: "Request body must be a JSON object." } };
	}
	const record = body as Record<string, unknown>;
	const keys = Object.keys(record);
	if (keys.length !== 1 || (keys[0] !== "cacheKey" && keys[0] !== "chatId")) {
		return {
			status: 400,
			payload: { ok: false, error: "Request must provide strictly one of { cacheKey } or { chatId }." },
		};
	}
	const key = keys[0];
	const value = record[key];
	if (typeof value !== "string" || !value.trim()) {
		return { status: 400, payload: { ok: false, error: `${key} must be a non-empty string.` } };
	}
	const target = key === "cacheKey" ? { cacheKey: value.trim() } : { chatId: value.trim() };

	const resolved = await resolveTargetDir(target);
	if (!resolved.ok) {
		return { status: resolved.status, payload: { ok: false, error: resolved.error } };
	}

	let allowedDir: string;
	try {
		allowedDir = resolveSourcePath(resolved.dirPath);
	} catch (err) {
		return {
			status: 403,
			payload: { ok: false, error: err instanceof Error ? err.message : "Folder access denied by policy." },
		};
	}

	try {
		const stat = await fs.stat(allowedDir);
		if (!stat.isDirectory()) {
			return { status: 404, payload: { ok: false, error: "Target path is not a directory." } };
		}
	} catch {
		return { status: 404, payload: { ok: false, error: "Target directory does not exist." } };
	}

	if (!isLocalFolderOpenRequest(request)) {
		return {
			status: 403,
			payload: {
				ok: false,
				fallbackCopy: true,
				dirPath: allowedDir,
				error: "Opening folders is only available on the local machine.",
			},
		};
	}

	try {
		await spawnOsFolderOpener(allowedDir);
		return { status: 200, payload: { ok: true, dirPath: allowedDir } };
	} catch (err) {
		return {
			status: 500,
			payload: {
				ok: false,
				fallbackCopy: true,
				dirPath: allowedDir,
				error: err instanceof Error ? err.message : "Failed to open folder in OS file manager.",
			},
		};
	}
}

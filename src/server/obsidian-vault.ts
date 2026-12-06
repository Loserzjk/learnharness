import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { AUTH_FILE, PATHS } from "../../config.ts";
import { normalizeObsidianRootFolder } from "../core/settings.ts";
import { isSensitivePath, sensitiveHomeLocations } from "../agent/tools/fs-shared.ts";
import { comparisonPath, isWithin, realSourcePath } from "../agent/tools/file-access.ts";
import { isLocalFolderOpenRequest, spawnOsFolderOpener } from "./mineru-open-folder.ts";
import { effectiveSettings } from "./stores.ts";

export interface ObsidianVaultValidationResult {
	ok: true;
	vaultPath: string;
	rootFolder: string;
	targetDir: string;
	vaultName: string;
}

export interface ObsidianVaultValidationError {
	ok: false;
	status: 400 | 403;
	code: "invalid_path" | "sensitive_path" | "not_found" | "not_directory" | "not_writable";
	error: string;
}

export type ObsidianVaultValidation = ObsidianVaultValidationResult | ObsidianVaultValidationError;

function expandHome(rawPath: string): string {
	const home = os.homedir();
	if (rawPath === "~") return home;
	if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
		return path.join(home, rawPath.slice(2));
	}
	return rawPath;
}

function isSensitiveVaultTarget(candidate: string): boolean {
	const home = os.homedir();
	if (isSensitivePath(candidate, home, AUTH_FILE)) return true;
	const sensitiveDirs = sensitiveHomeLocations(home);
	if (sensitiveDirs.some((dir) => isWithin(comparisonPath(candidate), comparisonPath(dir), true))) {
		return true;
	}
	// Reject pointing directly at LearnHarness internal data directory or auth file parent/self.
	if (isWithin(comparisonPath(candidate), comparisonPath(PATHS.data))) return true;
	return false;
}

/**
 * 校验本地 Obsidian Vault 根路径与托管子目录：
 * 1. 拒绝空路径、控制字符、路径穿越与非绝对路径；
 * 2. 拒绝敏感目录、凭证文件与 LearnHarness 内部数据目录（含 symlink 解析后校验）；
 * 3. 验证 Vault 根目录存在、为文件夹且可写。
 */
export function validateObsidianVaultPath(
	rawVaultPath: unknown,
	rawRootFolder: unknown = "LearnHarness",
): ObsidianVaultValidation {
	if (typeof rawVaultPath !== "string" || !rawVaultPath.trim() || /[\0\r\n]/.test(rawVaultPath)) {
		return {
			ok: false,
			status: 400,
			code: "invalid_path",
			error: "请提供有效的本地 Obsidian 同步库路径。",
		};
	}

	const normalizedRootFolder =
		rawRootFolder === undefined
			? "LearnHarness"
			: typeof rawRootFolder === "string"
				? normalizeObsidianRootFolder(rawRootFolder)
				: null;
	if (normalizedRootFolder === null) {
		return {
			ok: false,
			status: 403,
			code: "invalid_path",
			error: "托管子目录名包含非法字符或路径穿越。",
		};
	}

	const expanded = expandHome(rawVaultPath.trim());
	if (!path.isAbsolute(expanded)) {
		return {
			ok: false,
			status: 400,
			code: "invalid_path",
			error: "Obsidian 同步库路径必须是绝对路径（或以 ~/ 开头）。",
		};
	}

	const resolvedVault = path.resolve(expanded);
	if (isSensitiveVaultTarget(resolvedVault)) {
		return {
			ok: false,
			status: 403,
			code: "sensitive_path",
			error: "拒绝使用敏感目录或凭证路径作为 Obsidian 同步库。",
		};
	}

	let canonicalVault: string;
	try {
		canonicalVault = realSourcePath(resolvedVault);
	} catch {
		canonicalVault = resolvedVault;
	}
	if (isSensitiveVaultTarget(canonicalVault)) {
		return {
			ok: false,
			status: 403,
			code: "sensitive_path",
			error: "拒绝使用敏感目录或凭证路径作为 Obsidian 同步库。",
		};
	}

	let stat: fs.Stats;
	try {
		stat = fs.statSync(canonicalVault);
	} catch {
		return {
			ok: false,
			status: 400,
			code: "not_found",
			error: "指定的 Obsidian 同步库目录不存在。",
		};
	}

	if (!stat.isDirectory()) {
		return {
			ok: false,
			status: 400,
			code: "not_directory",
			error: "指定的路径不是文件夹。",
		};
	}

	const targetDir = normalizedRootFolder ? path.resolve(canonicalVault, normalizedRootFolder) : canonicalVault;
	if (!isWithin(comparisonPath(targetDir), comparisonPath(canonicalVault))) {
		return {
			ok: false,
			status: 403,
			code: "invalid_path",
			error: "托管子目录超出 Obsidian 同步库根目录范围。",
		};
	}
	if (isSensitiveVaultTarget(targetDir)) {
		return {
			ok: false,
			status: 403,
			code: "sensitive_path",
			error: "托管子目录命中受保护的敏感路径。",
		};
	}

	// Verify real write permission via probe file so Windows ACLs / read-only mounts are caught accurately.
	const probeFile = path.join(canonicalVault, `.lh-write-probe-${randomUUID()}.tmp`);
	try {
		fs.writeFileSync(probeFile, "", "utf-8");
		fs.unlinkSync(probeFile);
	} catch {
		try {
			fs.unlinkSync(probeFile);
		} catch {
			// ignore cleanup failure
		}
		return {
			ok: false,
			status: 400,
			code: "not_writable",
			error: "指定的 Obsidian 同步库目录不可写，请检查目录权限。",
		};
	}

	return {
		ok: true,
		vaultPath: canonicalVault,
		rootFolder: normalizedRootFolder,
		targetDir,
		vaultName: path.basename(canonicalVault) || "Obsidian",
	};
}

export async function handleOpenObsidianTarget(
	request: Request,
	body: unknown,
): Promise<{ status: number; payload: Record<string, unknown> }> {
	if (!isLocalFolderOpenRequest(request)) {
		return {
			status: 403,
			payload: { ok: false, error: "仅允许本机或已鉴权的桌面端打开 Obsidian 同步目录。" },
		};
	}

	const raw = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
	const action = raw.action === undefined ? "folder" : raw.action;
	if (action !== "folder" && action !== "obsidian") {
		return { status: 400, payload: { ok: false, error: "action must be 'folder' or 'obsidian'." } };
	}
	if (raw.relativePath !== undefined && typeof raw.relativePath !== "string") {
		return { status: 400, payload: { ok: false, error: "relativePath must be a string." } };
	}

	const { obsidian } = effectiveSettings();
	const validated = validateObsidianVaultPath(obsidian.vaultPath, obsidian.rootFolder);
	if (!validated.ok) {
		return { status: validated.status, payload: { ok: false, code: validated.code, error: validated.error } };
	}

	let relative = typeof raw.relativePath === "string" ? raw.relativePath.trim().replace(/\\/g, "/").replace(/^\/+/, "") : "";
	if (relative) {
		const segments = relative.split("/");
		if (segments.some((s) => !s || s === "." || s === "..")) {
			return { status: 403, payload: { ok: false, error: "relativePath contains invalid traversal." } };
		}
		const resolvedTarget = path.resolve(validated.targetDir, relative);
		if (!isWithin(comparisonPath(resolvedTarget), comparisonPath(validated.targetDir))) {
			return { status: 403, payload: { ok: false, error: "relativePath escapes sync root." } };
		}
		relative = segments.join("/");
	}

	if (action === "folder") {
		const dirToOpen = relative ? path.dirname(path.resolve(validated.targetDir, relative)) : validated.targetDir;
		fs.mkdirSync(dirToOpen, { recursive: true });
		await spawnOsFolderOpener(dirToOpen);
		return { status: 200, payload: { ok: true, target: dirToOpen } };
	}

	const vaultFileParts = [validated.rootFolder, relative].filter(Boolean);
	const vaultFile = vaultFileParts.join("/");
	const uri = vaultFile
		? `obsidian://open?vault=${encodeURIComponent(validated.vaultName)}&file=${encodeURIComponent(vaultFile)}`
		: `obsidian://open?vault=${encodeURIComponent(validated.vaultName)}`;
	await spawnOsFolderOpener(uri);
	return { status: 200, payload: { ok: true, target: uri } };
}

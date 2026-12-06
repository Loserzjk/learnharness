import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	renderObsidianLearningRecord,
	type ObsidianAssetFile,
} from "../core/obsidian-record.ts";
import {
	composeObsidianNote,
	markObsidianNoteArchived,
	normalizeLineEndings,
	OBSIDIAN_UNCATEGORIZED_FOLDER,
	parseObsidianMarkdown,
	sanitizeObsidianSegment,
	type ObsidianSyncConflict,
	type ObsidianSyncItem,
	type ObsidianSyncReport,
} from "../core/obsidian-sync.ts";
import type { ChatKind, ChatRecord } from "../core/contracts/chat.ts";
import type { SourceFolder, SourceOrganization } from "../core/source-organization.ts";
import { comparisonPath, isWithin } from "../agent/tools/file-access.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { readObsidianManifest, writeObsidianManifest } from "../store/obsidian-manifest.ts";
import { resolveOfflineKitBundles } from "../visual-engine/kits.ts";
import { validateObsidianVaultPath } from "./obsidian-vault.ts";
import { effectiveSettings, stores } from "./stores.ts";

function sha256(text: string): string {
	return createHash("sha256").update(normalizeLineEndings(text).trim(), "utf-8").digest("hex");
}

function toPosixRel(targetDir: string, absPath: string): string {
	return path.relative(targetDir, absPath).split(path.sep).join("/");
}

function fromPosixRel(targetDir: string, relPath: string): string {
	return path.join(targetDir, ...relPath.split("/"));
}

interface VaultMarkdownIndex {
	diskByLhId: Map<string, string>;
	diskLhIdByPath: Map<string, string>;
	allDiskMdPaths: Set<string>;
}

/** 扫描同步根目录内所有 .md 文件，建立 lh_id <-> 相对路径 索引以识别 Obsidian 侧改名/移动与碰撞。 */
function scanVaultMarkdownFiles(targetDir: string): VaultMarkdownIndex {
	const diskByLhId = new Map<string, string>();
	const diskLhIdByPath = new Map<string, string>();
	const allDiskMdPaths = new Set<string>();

	function walk(dir: string): void {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.name === ".obsidian" || entry.name === ".git" || entry.name === "node_modules") {
				continue;
			}
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
				const rel = toPosixRel(targetDir, full);
				allDiskMdPaths.add(rel);
				try {
					const raw = fs.readFileSync(full, "utf-8");
					const parsed = parseObsidianMarkdown(raw);
					const lhId = typeof parsed.frontmatter.lh_id === "string" ? parsed.frontmatter.lh_id.trim() : "";
					if (lhId) {
						if (!diskByLhId.has(lhId)) {
							diskByLhId.set(lhId, rel);
						}
						diskLhIdByPath.set(rel, lhId);
					}
				} catch {
					// ignore unreadable markdown file
				}
			}
		}
	}

	walk(targetDir);
	return { diskByLhId, diskLhIdByPath, allDiskMdPaths };
}

function resolveDeterministicRelPath(
	segments: string[],
	baseName: string,
	chatId: string,
	lhId: string,
	usedPaths: Set<string>,
	index: VaultMarkdownIndex,
): string {
	const isAvailable = (rel: string): boolean => {
		if (usedPaths.has(rel)) return false;
		if (!index.allDiskMdPaths.has(rel)) return true;
		return index.diskLhIdByPath.get(rel) === lhId;
	};

	const primary = [...segments, `${baseName}.md`].join("/");
	if (isAvailable(primary)) return primary;

	const shortBase = `${baseName}-${chatId.slice(0, 6)}`;
	const withShortId = [...segments, `${shortBase}.md`].join("/");
	if (isAvailable(withShortId)) return withShortId;

	let counter = 2;
	while (true) {
		const candidate = [...segments, `${shortBase}-${counter}.md`].join("/");
		if (isAvailable(candidate)) return candidate;
		counter++;
	}
}

/** 仅清理真正为空的旧目录，保留任何包含用户非托管文件的目录，且绝不删除同步根目录本身。 */
function cleanupEmptyDirs(startDir: string, stopRoot: string): void {
	const stopCmp = comparisonPath(stopRoot);
	let current = path.resolve(startDir);
	while (comparisonPath(current) !== stopCmp && isWithin(comparisonPath(current), stopCmp)) {
		try {
			const entries = fs.readdirSync(current);
			if (entries.length > 0) break;
			fs.rmdirSync(current);
			current = path.dirname(current);
		} catch {
			break;
		}
	}
}

function collectFolderSubtreeIds(org: SourceOrganization, rootFolderId: string): Set<string> | null {
	const exists = org.folders.some((f) => f.id === rootFolderId);
	if (!exists) return null;
	const ids = new Set<string>([rootFolderId]);
	let added = true;
	while (added) {
		added = false;
		for (const folder of org.folders) {
			if (folder.parentId && ids.has(folder.parentId) && !ids.has(folder.id)) {
				ids.add(folder.id);
				added = true;
			}
		}
	}
	return ids;
}

function resolveFolderSegments(org: SourceOrganization, chatId: string): { folderId: string | null; segments: string[] } {
	const placement = org.placements[chatId];
	if (!placement?.folderId) {
		return { folderId: null, segments: [OBSIDIAN_UNCATEGORIZED_FOLDER] };
	}
	const byId = new Map<string, SourceFolder>(org.folders.map((f) => [f.id, f]));
	const segments: string[] = [];
	const visited = new Set<string>();
	let curId: string | null = placement.folderId;
	while (curId && !visited.has(curId)) {
		visited.add(curId);
		const folder = byId.get(curId);
		if (!folder) break;
		segments.unshift(sanitizeObsidianSegment(folder.name, folder.id));
		curId = folder.parentId;
	}
	if (segments.length === 0) {
		return { folderId: null, segments: [OBSIDIAN_UNCATEGORIZED_FOLDER] };
	}
	return { folderId: placement.folderId, segments };
}

function materializeAssets(targetDir: string, assets: readonly ObsidianAssetFile[]): void {
	if (assets.length === 0) return;
	const assetsDir = path.join(targetDir, "资源");
	fs.mkdirSync(assetsDir, { recursive: true });
	for (const asset of assets) {
		const dest = path.join(assetsDir, asset.filename);
		if (fs.existsSync(dest)) continue;
		if (asset.encoding === "base64") {
			const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
			fs.writeFileSync(tmp, Buffer.from(asset.content, "base64"));
			fs.renameSync(tmp, dest);
		} else {
			writeFileAtomicSync(dest, asset.content);
		}
	}
}

export interface RunObsidianSyncOptions {
	scope?: "all" | "folder" | "chat";
	targetId?: string;
	forceRefreshIds?: string[];
}

export type RunObsidianSyncResult =
	| ObsidianSyncReport
	| { ok: false; status: number; code: string; error: string };

export function runObsidianSync(options: RunObsidianSyncOptions = {}): RunObsidianSyncResult {
	const scope = options.scope ?? "all";
	const { obsidian } = effectiveSettings();
	const validated = validateObsidianVaultPath(obsidian.vaultPath, obsidian.rootFolder);
	if (!validated.ok) {
		return { ok: false, status: validated.status, code: validated.code, error: validated.error };
	}

	const org = stores.sourceOrganizationStore.read();
	const allSummaries = stores.chatStore.listChats();
	let targetSummaries = allSummaries;

	if (scope === "chat") {
		if (!options.targetId) {
			return { ok: false, status: 400, code: "missing_target_id", error: "缺少目标会话 ID。" };
		}
		const match = allSummaries.find((s) => s.id === options.targetId);
		if (!match) {
			return { ok: false, status: 404, code: "chat_not_found", error: "未找到指定的学习会话。" };
		}
		targetSummaries = [match];
	} else if (scope === "folder") {
		if (!options.targetId) {
			return { ok: false, status: 400, code: "missing_target_id", error: "缺少目标文件夹 ID。" };
		}
		const folderIds = collectFolderSubtreeIds(org, options.targetId);
		if (!folderIds) {
			return { ok: false, status: 404, code: "folder_not_found", error: "未找到指定的文件夹。" };
		}
		targetSummaries = allSummaries.filter((s) => {
			const fid = org.placements[s.id]?.folderId;
			return Boolean(fid && folderIds.has(fid));
		});
	}

	const forceSet = new Set(options.forceRefreshIds ?? []);
	const manifest = readObsidianManifest();

	const created: ObsidianSyncItem[] = [];
	const updated: ObsidianSyncItem[] = [];
	const skipped: ObsidianSyncItem[] = [];
	const conflicts: ObsidianSyncConflict[] = [];
	const archived: ObsidianSyncItem[] = [];

	fs.mkdirSync(validated.targetDir, { recursive: true });
	const vaultIndex = scanVaultMarkdownFiles(validated.targetDir);
	const usedPaths = new Set<string>();
	const vacatedDirs = new Set<string>();
	let manifestChanged = false;
	const syncedAt = new Date().toISOString();

	for (const summary of targetSummaries) {
		const chat = stores.chatStore.getChat(summary.id);
		if (!chat) continue;
		const lhId = `chat:${chat.id}`;
		const title = org.placements[chat.id]?.name || chat.title || chat.id;
		const { folderId, segments } = resolveFolderSegments(org, chat.id);
		const baseName = sanitizeObsidianSegment(title, chat.id);

		const desiredMirrorRelPath = resolveDeterministicRelPath(
			segments,
			baseName,
			chat.id,
			lhId,
			usedPaths,
			vaultIndex,
		);

		const manifestEntry = manifest.entries[lhId];
		let actualRelPath = vaultIndex.diskByLhId.get(lhId);
		if (!actualRelPath && manifestEntry) {
			const candidateAbs = fromPosixRel(validated.targetDir, manifestEntry.relativePath);
			if (fs.existsSync(candidateAbs)) {
				actualRelPath = manifestEntry.relativePath;
			}
		}

		const prevLhMirrorPath = manifestEntry?.lhMirrorPath ?? manifestEntry?.relativePath;
		const lhSideChanged =
			!manifestEntry ||
			manifestEntry.folderId !== folderId ||
			prevLhMirrorPath !== desiredMirrorRelPath;

		let targetRelPath: string;
		if (!lhSideChanged && actualRelPath) {
			// LearnHarness 侧归属未变：尊重用户在 Obsidian 内的移动/重命名，原地更新
			targetRelPath = actualRelPath;
		} else {
			targetRelPath = desiredMirrorRelPath;
		}
		usedPaths.add(targetRelPath);

		const targetAbsPath = fromPosixRel(validated.targetDir, targetRelPath);
		const folderLabel = segments.join("/");
		const rendered = renderObsidianLearningRecord(chat, {
			title,
			folderPath: folderLabel,
			resolveDemoKits: resolveOfflineKitBundles,
		});
		const managedBody = rendered.markdown;
		const newManagedHash = sha256(managedBody);
		const tags = rendered.tags;

		const actualAbsPath = actualRelPath ? fromPosixRel(validated.targetDir, actualRelPath) : null;
		const existsOnDisk = Boolean(actualAbsPath && fs.existsSync(actualAbsPath));

		if (existsOnDisk && actualAbsPath && actualRelPath) {
			const rawDisk = fs.readFileSync(actualAbsPath, "utf-8");
			const parsed = parseObsidianMarkdown(rawDisk);
			const diskManagedHash = parsed.managedBody !== null ? sha256(parsed.managedBody) : null;

			if (
				manifestEntry &&
				diskManagedHash !== null &&
				diskManagedHash !== manifestEntry.managedHash &&
				!forceSet.has(lhId)
			) {
				if (lhSideChanged && actualRelPath !== targetRelPath) {
					fs.mkdirSync(path.dirname(targetAbsPath), { recursive: true });
					writeFileAtomicSync(targetAbsPath, rawDisk);
					fs.unlinkSync(actualAbsPath);
					vacatedDirs.add(path.dirname(actualAbsPath));
					vaultIndex.allDiskMdPaths.delete(actualRelPath);
					vaultIndex.allDiskMdPaths.add(targetRelPath);
					vaultIndex.diskLhIdByPath.delete(actualRelPath);
					vaultIndex.diskLhIdByPath.set(targetRelPath, lhId);
					vaultIndex.diskByLhId.set(lhId, targetRelPath);
					manifest.entries[lhId] = {
						...manifestEntry,
						relativePath: targetRelPath,
						lhMirrorPath: desiredMirrorRelPath,
						folderId,
					};
					manifestChanged = true;
				}
				conflicts.push({
					lhId,
					title,
					relativePath: targetRelPath,
					reason: "检测到托管区内容在 Obsidian 中被手动修改",
				});
				continue;
			}

			if (
				!forceSet.has(lhId) &&
				diskManagedHash === newManagedHash &&
				actualRelPath === targetRelPath &&
				manifestEntry?.lhMirrorPath === desiredMirrorRelPath &&
				manifestEntry?.relativePath === targetRelPath
			) {
				skipped.push({ lhId, title, relativePath: targetRelPath });
				continue;
			}

			const nextContent = composeObsidianNote({
				controlledFrontmatter: {
					lh_id: lhId,
					lh_type: (chat.kind ?? "teach") as ChatKind,
					lh_title: title,
					lh_folder: folderLabel,
					lh_updated_at: chat.updatedAt,
					lh_managed_hash: newManagedHash,
					tags,
				},
				managedBody,
				existing: parsed,
			});

			fs.mkdirSync(path.dirname(targetAbsPath), { recursive: true });
			writeFileAtomicSync(targetAbsPath, nextContent);
			materializeAssets(validated.targetDir, rendered.assets);
			if (actualRelPath !== targetRelPath) {
				fs.unlinkSync(actualAbsPath);
				vacatedDirs.add(path.dirname(actualAbsPath));
				vaultIndex.allDiskMdPaths.delete(actualRelPath);
				vaultIndex.diskLhIdByPath.delete(actualRelPath);
			}
			vaultIndex.allDiskMdPaths.add(targetRelPath);
			vaultIndex.diskLhIdByPath.set(targetRelPath, lhId);
			vaultIndex.diskByLhId.set(lhId, targetRelPath);
			manifest.entries[lhId] = {
				lhId,
				relativePath: targetRelPath,
				lhMirrorPath: desiredMirrorRelPath,
				managedHash: newManagedHash,
				folderId,
				updatedAt: chat.updatedAt,
			};
			manifestChanged = true;
			updated.push({ lhId, title, relativePath: targetRelPath });
		} else {
			const nextContent = composeObsidianNote({
				controlledFrontmatter: {
					lh_id: lhId,
					lh_type: (chat.kind ?? "teach") as ChatKind,
					lh_title: title,
					lh_folder: folderLabel,
					lh_updated_at: chat.updatedAt,
					lh_managed_hash: newManagedHash,
					tags,
				},
				managedBody,
				existing: null,
			});

			fs.mkdirSync(path.dirname(targetAbsPath), { recursive: true });
			writeFileAtomicSync(targetAbsPath, nextContent);
			materializeAssets(validated.targetDir, rendered.assets);
			vaultIndex.allDiskMdPaths.add(targetRelPath);
			vaultIndex.diskLhIdByPath.set(targetRelPath, lhId);
			vaultIndex.diskByLhId.set(lhId, targetRelPath);
			manifest.entries[lhId] = {
				lhId,
				relativePath: targetRelPath,
				lhMirrorPath: desiredMirrorRelPath,
				managedHash: newManagedHash,
				folderId,
				updatedAt: chat.updatedAt,
			};
			manifestChanged = true;
			created.push({ lhId, title, relativePath: targetRelPath });
		}
	}

	for (const vacated of vacatedDirs) {
		cleanupEmptyDirs(vacated, validated.targetDir);
	}

	// 非破坏性归档：LearnHarness 中已删除的会话绝不物理删除 Vault 文件，仅报告并标记归档元数据
	if (scope === "all") {
		const activeChatIds = new Set(allSummaries.map((s) => `chat:${s.id}`));
		for (const entry of Object.values(manifest.entries)) {
			if (!entry.lhId.startsWith("chat:") || activeChatIds.has(entry.lhId)) continue;
			const relPath = vaultIndex.diskByLhId.get(entry.lhId) ?? entry.relativePath;
			const absPath = fromPosixRel(validated.targetDir, relPath);
			if (!fs.existsSync(absPath)) continue;

			const raw = fs.readFileSync(absPath, "utf-8");
			const parsed = parseObsidianMarkdown(raw);
			const title =
				typeof parsed.frontmatter.lh_title === "string" && parsed.frontmatter.lh_title.trim()
					? parsed.frontmatter.lh_title.trim()
					: path.basename(relPath, ".md");

			if (parsed.frontmatter.lh_archived !== true) {
				const archivedContent = markObsidianNoteArchived(raw, syncedAt);
				writeFileAtomicSync(absPath, archivedContent);
				entry.archivedAt = syncedAt;
				entry.relativePath = relPath;
				manifestChanged = true;
			}
			archived.push({ lhId: entry.lhId, title, relativePath: relPath });
		}
	}

	if (manifestChanged || Object.keys(manifest.entries).length === 0) {
		writeObsidianManifest(manifest);
	}

	return {
		ok: true,
		targetDir: validated.targetDir,
		vaultName: validated.vaultName,
		created,
		updated,
		skipped,
		conflicts,
		archived,
		syncedAt,
	};
}

// ─── Single-flight lock & non-blocking auto-sync ────────────────────────────

const syncGlobals = globalThis as typeof globalThis & {
	__lhObsidianSyncLock?: Promise<void>;
	__lhObsidianAutoInFlight?: Set<string>;
	__lhObsidianAutoPending?: Set<string>;
};

function withObsidianSyncLock<T>(fn: () => Promise<T> | T): Promise<T> {
	const prev = syncGlobals.__lhObsidianSyncLock ?? Promise.resolve();
	const run = prev.then(fn, fn);
	syncGlobals.__lhObsidianSyncLock = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

/** 串行化执行同步，防止并发写盘或损坏同步清单。 */
export function runObsidianSyncExclusive(options: RunObsidianSyncOptions = {}): Promise<RunObsidianSyncResult> {
	return withObsidianSyncLock(() => runObsidianSync(options));
}

/**
 * 会话回合或知识提取沉淀后的非阻塞单会话自动增量同步：
 * - autoSync 关闭或未配置有效 Vault 路径时直接返回，绝不写盘；
 * - 单飞去重 + 尾随合并，防止同一会话并发写冲突。
 */
export function triggerAutoObsidianSync(chatId: string): Promise<void> | null {
	const { obsidian } = effectiveSettings();
	if (!obsidian.autoSync || !obsidian.vaultPath.trim()) {
		return null;
	}

	const inFlight = (syncGlobals.__lhObsidianAutoInFlight ??= new Set<string>());
	const pending = (syncGlobals.__lhObsidianAutoPending ??= new Set<string>());

	if (inFlight.has(chatId)) {
		pending.add(chatId);
		return null;
	}

	inFlight.add(chatId);
	const task = (async () => {
		try {
			do {
				pending.delete(chatId);
				await runObsidianSyncExclusive({ scope: "chat", targetId: chatId });
			} while (pending.has(chatId));
		} catch (err) {
			console.error(`[obsidian] auto-sync failed for ${chatId}:`, err);
		} finally {
			inFlight.delete(chatId);
			pending.delete(chatId);
		}
	})();

	return task;
}

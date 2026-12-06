import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	renderObsidianLearningRecord,
	type ObsidianAssetFile,
} from "../core/obsidian-record.ts";
import {
	composeObsidianNote,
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
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { readObsidianManifest, writeObsidianManifest } from "../store/obsidian-manifest.ts";
import { resolveOfflineKitBundles } from "../visual-engine/kits.ts";
import { validateObsidianVaultPath } from "./obsidian-vault.ts";
import { effectiveSettings, stores } from "./stores.ts";

function sha256(text: string): string {
	return createHash("sha256").update(normalizeLineEndings(text).trim(), "utf-8").digest("hex");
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
	const { obsidian } = effectiveSettings();
	const validated = validateObsidianVaultPath(obsidian.vaultPath, obsidian.rootFolder);
	if (!validated.ok) {
		return { ok: false, status: validated.status, code: validated.code, error: validated.error };
	}

	const forceSet = new Set(options.forceRefreshIds ?? []);
	const org = stores.sourceOrganizationStore.read();
	const summaries = stores.chatStore.listChats();
	const manifest = readObsidianManifest();

	const created: ObsidianSyncItem[] = [];
	const updated: ObsidianSyncItem[] = [];
	const skipped: ObsidianSyncItem[] = [];
	const conflicts: ObsidianSyncConflict[] = [];

	// Track used relative paths per directory to avoid filename collisions
	const usedPaths = new Set<string>();
	let manifestChanged = false;

	fs.mkdirSync(validated.targetDir, { recursive: true });

	for (const summary of summaries) {
		const chat = stores.chatStore.getChat(summary.id);
		if (!chat) continue;
		const lhId = `chat:${chat.id}`;
		const title = org.placements[chat.id]?.name || chat.title || chat.id;
		const { folderId, segments } = resolveFolderSegments(org, chat.id);
		const baseName = sanitizeObsidianSegment(title, chat.id);

		let fileName = `${baseName}.md`;
		let relPath = [...segments, fileName].join("/");
		if (usedPaths.has(relPath)) {
			fileName = `${baseName}-${chat.id.slice(0, 6)}.md`;
			relPath = [...segments, fileName].join("/");
		}
		usedPaths.add(relPath);

		const absPath = path.join(validated.targetDir, ...segments, fileName);
		const folderLabel = segments.join("/");
		const rendered = renderObsidianLearningRecord(chat, {
			title,
			folderPath: folderLabel,
			resolveDemoKits: resolveOfflineKitBundles,
		});
		const managedBody = rendered.markdown;
		const newManagedHash = sha256(managedBody);
		const tags = rendered.tags;

		const manifestEntry = manifest.entries[lhId];
		const existsOnDisk = fs.existsSync(absPath);

		if (existsOnDisk) {
			const rawDisk = fs.readFileSync(absPath, "utf-8");
			const parsed = parseObsidianMarkdown(rawDisk);
			const diskManagedHash = parsed.managedBody !== null ? sha256(parsed.managedBody) : null;

			if (
				manifestEntry &&
				diskManagedHash !== null &&
				diskManagedHash !== manifestEntry.managedHash &&
				!forceSet.has(lhId)
			) {
				conflicts.push({
					lhId,
					title,
					relativePath: relPath,
					reason: "检测到托管区内容在 Obsidian 中被手动修改",
				});
				continue;
			}

			if (
				!forceSet.has(lhId) &&
				diskManagedHash === newManagedHash &&
				manifestEntry?.relativePath === relPath
			) {
				skipped.push({ lhId, title, relativePath: relPath });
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

			fs.mkdirSync(path.dirname(absPath), { recursive: true });
			writeFileAtomicSync(absPath, nextContent);
			materializeAssets(validated.targetDir, rendered.assets);
			manifest.entries[lhId] = {
				lhId,
				relativePath: relPath,
				managedHash: newManagedHash,
				folderId,
				updatedAt: chat.updatedAt,
			};
			manifestChanged = true;
			updated.push({ lhId, title, relativePath: relPath });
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

			fs.mkdirSync(path.dirname(absPath), { recursive: true });
			writeFileAtomicSync(absPath, nextContent);
			materializeAssets(validated.targetDir, rendered.assets);
			manifest.entries[lhId] = {
				lhId,
				relativePath: relPath,
				managedHash: newManagedHash,
				folderId,
				updatedAt: chat.updatedAt,
			};
			manifestChanged = true;
			created.push({ lhId, title, relativePath: relPath });
		}
	}

	if (manifestChanged || !fs.existsSync(path.join(path.dirname(validated.targetDir), ".git"))) {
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
		syncedAt: new Date().toISOString(),
	};
}

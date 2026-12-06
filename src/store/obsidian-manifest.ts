import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

export interface ObsidianSyncManifestEntry {
	lhId: string;
	relativePath: string;
	managedHash: string;
	folderId: string | null;
	updatedAt: string;
	/** LearnHarness 侧上次同步推导出的镜像路径，用于区分双端移动意图。 */
	lhMirrorPath?: string;
	/** LearnHarness 侧删除后在 Vault 中标记归档的时间戳。 */
	archivedAt?: string;
}

export interface ObsidianSyncManifest {
	version: 1;
	entries: Record<string, ObsidianSyncManifestEntry>;
}

const MANIFEST_FILE = path.join(/* turbopackIgnore: true */ PATHS.data, "obsidian-sync-manifest.json");

export function readObsidianManifest(): ObsidianSyncManifest {
	try {
		const raw = fs.readFileSync(MANIFEST_FILE, "utf-8");
		const parsed = JSON.parse(raw) as Partial<ObsidianSyncManifest>;
		if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === "object") {
			return {
				version: 1,
				entries: parsed.entries,
			};
		}
	} catch {
		// absent or unreadable -> start fresh
	}
	return { version: 1, entries: {} };
}

export function writeObsidianManifest(manifest: ObsidianSyncManifest): void {
	fs.mkdirSync(path.dirname(MANIFEST_FILE), { recursive: true });
	writeFileAtomicSync(MANIFEST_FILE, JSON.stringify(manifest, null, "\t"));
}

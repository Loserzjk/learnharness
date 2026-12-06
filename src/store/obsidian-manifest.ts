import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import type { ObsidianNoteType } from "../core/obsidian-sync.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

export interface ObsidianManifestWeakPoint {
	anchorId: string;
	label: string;
	reason: string;
}

export interface ObsidianManifestPracticeLink {
	nodeId: string;
	problemCallId: string;
	problemAnchor: string;
	statement: string;
	mode?: string;
	outcome?: string;
	verdict?: string;
	weakAnchor?: string;
	isDirectTarget: boolean;
}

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
	/** 笔记类型与轻量缓存元数据：供局部同步增量刷新索引与跨会话练习关联使用，避免重扫无关会话。 */
	lhType?: ObsidianNoteType;
	title?: string;
	weakPoints?: ObsidianManifestWeakPoint[];
	atomicNodeIds?: string[];
	practiceLinks?: ObsidianManifestPracticeLink[];
	sectionCount?: number;
	hasWeakPoint?: boolean;
}

export interface ObsidianSyncCanvasManifestEntry {
	lhId: string;
	relativePath: string;
	contentHash: string;
	folderId: string | null;
	lhMirrorPath?: string;
}

export interface ObsidianSyncManifest {
	version: 1;
	entries: Record<string, ObsidianSyncManifestEntry>;
	canvases?: Record<string, ObsidianSyncCanvasManifestEntry>;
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
				...(parsed.canvases && typeof parsed.canvases === "object" ? { canvases: parsed.canvases } : {}),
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

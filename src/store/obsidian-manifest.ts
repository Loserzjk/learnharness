import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import type {
	ObsidianManifestPracticeLink,
	ObsidianManifestStore,
	ObsidianManifestWeakPoint,
	ObsidianSyncCanvasManifestEntry,
	ObsidianSyncManifest,
	ObsidianSyncManifestEntry,
} from "../core/ports.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

export type {
	ObsidianManifestPracticeLink,
	ObsidianManifestStore,
	ObsidianManifestWeakPoint,
	ObsidianSyncCanvasManifestEntry,
	ObsidianSyncManifest,
	ObsidianSyncManifestEntry,
};

export const CURRENT_OBSIDIAN_MANIFEST_VERSION = 1;

function assertCompatibleManifestVersion(parsed: unknown): void {
	if (!parsed || typeof parsed !== "object") return;
	const version = (parsed as { version?: unknown }).version;
	if (typeof version === "number" && version > CURRENT_OBSIDIAN_MANIFEST_VERSION) {
		throw new Error(
			`Obsidian sync manifest is stamped with schema version ${version}, ` +
				`but this build understands only ${CURRENT_OBSIDIAN_MANIFEST_VERSION}. Upgrade the app before reading or writing sync metadata.`,
		);
	}
}

function readManifestFromPath(filePath: string): ObsidianSyncManifest {
	let parsed: Partial<ObsidianSyncManifest> | undefined;
	try {
		if (!fs.existsSync(filePath)) {
			return { version: CURRENT_OBSIDIAN_MANIFEST_VERSION, entries: {} };
		}
		const raw = fs.readFileSync(filePath, "utf-8");
		parsed = JSON.parse(raw) as Partial<ObsidianSyncManifest>;
	} catch {
		return { version: CURRENT_OBSIDIAN_MANIFEST_VERSION, entries: {} };
	}

	assertCompatibleManifestVersion(parsed);

	if (parsed && parsed.version === CURRENT_OBSIDIAN_MANIFEST_VERSION && parsed.entries && typeof parsed.entries === "object") {
		return {
			version: CURRENT_OBSIDIAN_MANIFEST_VERSION,
			entries: parsed.entries,
			...(parsed.canvases && typeof parsed.canvases === "object" ? { canvases: parsed.canvases } : {}),
		};
	}
	return { version: CURRENT_OBSIDIAN_MANIFEST_VERSION, entries: {} };
}

function writeManifestToPath(filePath: string, manifest: ObsidianSyncManifest): void {
	assertCompatibleManifestVersion(manifest);
	if (fs.existsSync(filePath)) {
		let existing: unknown;
		try {
			existing = JSON.parse(fs.readFileSync(filePath, "utf-8"));
		} catch {
			existing = undefined;
		}
		assertCompatibleManifestVersion(existing);
	}
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	writeFileAtomicSync(
		filePath,
		JSON.stringify({ ...manifest, version: CURRENT_OBSIDIAN_MANIFEST_VERSION }, null, "\t"),
	);
}

export function createObsidianManifestStore(explicitPath?: string): ObsidianManifestStore {
	const resolvePath = () => explicitPath ?? path.join(/* turbopackIgnore: true */ PATHS.data, "obsidian-sync-manifest.json");
	return {
		read(): ObsidianSyncManifest {
			return readManifestFromPath(resolvePath());
		},
		write(manifest: ObsidianSyncManifest): void {
			writeManifestToPath(resolvePath(), manifest);
		},
	};
}

export const obsidianManifestStore = createObsidianManifestStore();

export function readObsidianManifest(): ObsidianSyncManifest {
	return obsidianManifestStore.read();
}

export function writeObsidianManifest(manifest: ObsidianSyncManifest): void {
	obsidianManifestStore.write(manifest);
}

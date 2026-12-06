import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import type { AtomicDeepeningRecord } from "../core/obsidian-deepening.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

interface DeepeningStoreDiskPayload {
	version: 1;
	records: Record<string, AtomicDeepeningRecord>;
}

export interface ObsidianDeepeningStore {
	readAllDeepenings(): Record<string, AtomicDeepeningRecord>;
	readDeepening(nodeId: string): AtomicDeepeningRecord | undefined;
	upsertDeepening(record: AtomicDeepeningRecord): Promise<AtomicDeepeningRecord>;
	removeDeepening(nodeId: string): Promise<boolean>;
}

const DEEPENING_FILENAME = "obsidian-atomic-deepening.json";
const writeQueues = new Map<string, Promise<void>>();

function isValidRecord(value: unknown): value is AtomicDeepeningRecord {
	if (!value || typeof value !== "object") return false;
	const rec = value as Record<string, unknown>;
	return (
		typeof rec.nodeId === "string" &&
		typeof rec.deepenedAt === "string" &&
		typeof rec.model === "string" &&
		typeof rec.sourceFingerprint === "string" &&
		typeof rec.significantSourceKey === "string" &&
		typeof rec.intuition === "string" &&
		typeof rec.conditionsAndBoundaries === "string" &&
		typeof rec.pitfallsAndCounterexamples === "string" &&
		Array.isArray(rec.selfCheckQuestions)
	);
}

function readRecordsFromDisk(filePath: string): Record<string, AtomicDeepeningRecord> {
	try {
		if (!fs.existsSync(filePath)) return {};
		const raw = fs.readFileSync(filePath, "utf-8");
		const parsed = JSON.parse(raw) as Partial<DeepeningStoreDiskPayload>;
		if (!parsed || typeof parsed !== "object" || !parsed.records || typeof parsed.records !== "object") {
			return {};
		}
		const clean: Record<string, AtomicDeepeningRecord> = {};
		for (const [id, entry] of Object.entries(parsed.records)) {
			if (isValidRecord(entry)) {
				clean[id] = entry;
			}
		}
		return clean;
	} catch {
		return {};
	}
}

function enqueueFileWrite<T>(filePath: string, task: () => T): Promise<T> {
	const resolved = path.resolve(filePath);
	const prev = writeQueues.get(resolved) ?? Promise.resolve();
	const run = prev.then(task, task);
	const settled = run.then(
		() => undefined,
		() => undefined,
	);
	writeQueues.set(resolved, settled);
	return run;
}

export function createObsidianDeepeningStore(explicitPath?: string): ObsidianDeepeningStore {
	const resolvePath = () => explicitPath ?? path.join(PATHS.data, DEEPENING_FILENAME);

	return {
		readAllDeepenings(): Record<string, AtomicDeepeningRecord> {
			return readRecordsFromDisk(resolvePath());
		},

		readDeepening(nodeId: string): AtomicDeepeningRecord | undefined {
			const all = readRecordsFromDisk(resolvePath());
			return all[nodeId];
		},

		upsertDeepening(record: AtomicDeepeningRecord): Promise<AtomicDeepeningRecord> {
			const filePath = resolvePath();
			return enqueueFileWrite(filePath, () => {
				const records = readRecordsFromDisk(filePath);
				records[record.nodeId] = record;
				const payload: DeepeningStoreDiskPayload = { version: 1, records };
				fs.mkdirSync(path.dirname(filePath), { recursive: true });
				writeFileAtomicSync(filePath, `${JSON.stringify(payload, null, 2)}\n`);
				return record;
			});
		},

		removeDeepening(nodeId: string): Promise<boolean> {
			const filePath = resolvePath();
			return enqueueFileWrite(filePath, () => {
				const records = readRecordsFromDisk(filePath);
				if (!(nodeId in records)) return false;
				delete records[nodeId];
				const payload: DeepeningStoreDiskPayload = { version: 1, records };
				fs.mkdirSync(path.dirname(filePath), { recursive: true });
				writeFileAtomicSync(filePath, `${JSON.stringify(payload, null, 2)}\n`);
				return true;
			});
		},
	};
}

export const obsidianDeepeningStore = createObsidianDeepeningStore();

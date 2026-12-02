import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, describe, it } from "node:test";
import type { MineruBridgeExecutor } from "../src/agent/subagents/mineru.ts";
import { DEFAULT_MINERU_SETTINGS } from "../src/core/mineru.ts";
import { subscribe } from "../src/core/events.ts";

// Isolate PATHS.mineruCache, settings, and home/credential roots before importing runtime modules.
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lh-mineru-preparse-")));
const home = path.join(root, "home");
const auth = path.join(root, "private", "custom-keys.json");
const dataDir = path.join(root, "data");
const previous = Object.fromEntries(["HOME", "USERPROFILE", "LH_AUTH_FILE", "LH_DATA_DIR"].map((k) => [k, process.env[k]]));
Object.assign(process.env, { HOME: home, USERPROFILE: home, LH_AUTH_FILE: auth, LH_DATA_DIR: dataDir });

await fs.mkdir(path.join(home, "allowed", "nested", "node_modules"), { recursive: true });
await fs.mkdir(path.join(home, "forbidden"), { recursive: true });
await fs.mkdir(path.join(home, ".ssh"), { recursive: true });
await fs.mkdir(path.join(root, "private"), { recursive: true });
await fs.writeFile(auth, "{}");
await fs.writeFile(path.join(home, ".ssh", "id_ed25519"), "SECRET");

const PNG_1PX = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
	0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
	0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
	0x42, 0x60, 0x82,
]);

const { resolvePolicy } = await import("../src/agent/tools/file-access.ts");
const { prepareMineruDocument, listMineruCacheEntries } = await import("../src/agent/subagents/mineru.ts");
const { createMineruPreparseManager } = await import("../src/agent/subagents/mineru-preparse.ts");
const { mineruRunnerOverride, settingsStore, activityFeed, getMineruPreparseManager } = await import("../src/server/index.ts");
const preparseRoute = await import("../app/api/mineru/preparse/route.ts");
const statusRoute = await import("../app/api/mineru/status/route.ts");
const cacheRoute = await import("../app/api/mineru/cache/[key]/route.ts");
const abortRoute = await import("../app/api/activity/abort/route.ts");
const activityRoute = await import("../app/api/activity/route.ts");

const prevOverride = mineruRunnerOverride.current;

afterEach(() => {
	mineruRunnerOverride.current = prevOverride;
	getMineruPreparseManager().clearFinished();
});

after(async () => {
	mineruRunnerOverride.current = prevOverride;
	for (const [key, value] of Object.entries(previous)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	await fs.rm(root, { recursive: true, force: true });
});

function fakeBridge(opts: {
	delayMs?: number;
	onStart?: (req: Parameters<MineruBridgeExecutor>[0]) => void;
	onEnd?: (req: Parameters<MineruBridgeExecutor>[0]) => void;
	failFor?: (req: Parameters<MineruBridgeExecutor>[0]) => boolean;
} = {}): MineruBridgeExecutor {
	return async (req, ctx) => {
		opts.onStart?.(req);
		try {
			if (opts.delayMs) {
				await new Promise<void>((resolve, reject) => {
					const timer = setTimeout(resolve, opts.delayMs);
					const onAbort = () => {
						clearTimeout(timer);
						reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
					};
					if (ctx.signal?.aborted) {
						onAbort();
						return;
					}
					ctx.signal?.addEventListener("abort", onAbort, { once: true });
				});
			}
			if (opts.failFor?.(req)) {
				return { ok: false, code: "failed", error: "synthetic parse error" };
			}
			await fs.mkdir(path.join(req.stagingDir, "images"), { recursive: true });
			await fs.writeFile(path.join(req.stagingDir, "images", "fig1.png"), PNG_1PX);
			await fs.writeFile(path.join(req.stagingDir, "markdown.md"), "--- Page 1 ---\n\nParsed\n", "utf8");
			await fs.writeFile(
				path.join(req.stagingDir, "pages.json"),
				JSON.stringify({
					pageCount: 1,
					pages: [{ page: 1, markdown: "Parsed\n", textLength: 6, imageCount: 1, mathDensity: 0, images: ["images/fig1.png"] }],
				}),
				"utf8",
			);
			return { ok: true, backend: "local", tier: req.tier, pageCount: 1, imageFiles: ["images/fig1.png"] };
		} finally {
			opts.onEnd?.(req);
		}
	};
}

async function waitUntil(predicate: () => boolean, timeoutMs = 4000) {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
		await new Promise((r) => setTimeout(r, 15));
	}
}

describe("MinerU pre-parse queue manager", () => {
	it("walks folders recursively for manual batches, respects fileAccess & exclusions, and skips folders on auto", async () => {
		const cacheDir = path.join(root, "cache-1");
		const pdf1 = path.join(home, "allowed", "one.pdf");
		const img1 = path.join(home, "allowed", "nested", "diagram.png");
		const pptx1 = path.join(home, "allowed", "nested", "deck.pptx");
		const md1 = path.join(home, "allowed", "notes.md");
		const excludedPdf = path.join(home, "allowed", "nested", "node_modules", "ignored.pdf");
		const forbiddenPdf = path.join(home, "forbidden", "secret.pdf");

		await fs.writeFile(pdf1, "%PDF-1.4 one");
		await fs.writeFile(img1, PNG_1PX);
		await fs.writeFile(pptx1, "PK\x03\x04pptx");
		await fs.writeFile(md1, "# plain markdown");
		await fs.writeFile(excludedPdf, "%PDF-1.4 ignored");
		await fs.writeFile(forbiddenPdf, "%PDF-1.4 forbidden");

		const seen: string[] = [];
		const manager = createMineruPreparseManager({
			cacheDir,
			getSettings: () => ({ ...DEFAULT_MINERU_SETTINGS, tier: "standard", preparseConcurrency: 2 }),
			getPolicy: () => resolvePolicy({ restricted: true, folders: [path.join(home, "allowed")] }),
			executor: fakeBridge({ onStart: (r) => seen.push(`${path.basename(r.sourcePath)}:${r.tier}`) }),
		});

		// Auto mode skips directory references and does not walk folders.
		const autoDir = await manager.enqueuePaths({
			paths: [path.join(home, "allowed") + path.sep, md1],
			allowDirectories: true, // manager enforces source==="auto" never walks dirs
			source: "auto",
		});
		assert.ok(autoDir.ok);
		assert.equal(autoDir.enqueued.length, 0);
		assert.deepEqual(
			autoDir.skipped.map((s) => s.reason),
			["directory_skipped", "unsupported"],
		);

		// Manual mode walks recursively, skips node_modules & .md, rejects forbidden/sensitive paths.
		const manual = await manager.enqueuePaths({
			paths: [path.join(home, "allowed"), forbiddenPdf, path.join(home, ".ssh", "id_ed25519")],
			allowDirectories: true,
			source: "manual",
		});
		assert.ok(manual.ok);
		assert.equal(manual.enqueued.length, 3);
		assert.equal(manual.errors.length, 2);
		assert.match(manual.errors[0]!.error, /Access denied/i);
		assert.match(manual.errors[1]!.error, /Access denied/i);

		await waitUntil(() => manager.activeActivities().length === 0);
		assert.deepEqual(seen.sort(), ["deck.pptx:flash", "diagram.png:standard", "one.pdf:standard"]);
		assert.equal(manager.listJobs().every((j) => j.status === "completed"), true);
	});

	it("enforces bounded concurrency, deduplicates active jobs, and lets direct prepareMineruDocument bypass queued items", async () => {
		const cacheDir = path.join(root, "cache-2");
		const f1 = path.join(home, "allowed", "slow-1.pdf");
		const f2 = path.join(home, "allowed", "queued-2.pdf");
		const f3 = path.join(home, "allowed", "queued-3.pdf");
		await fs.writeFile(f1, "%PDF-1.4 f1");
		await fs.writeFile(f2, "%PDF-1.4 f2");
		await fs.writeFile(f3, "%PDF-1.4 f3");

		let active = 0;
		let peak = 0;
		let queueF2Runs = 0;
		let directF2Runs = 0;
		let directSawBlockedF1 = false;
		let releaseFirst!: () => void;
		const firstGate = new Promise<void>((r) => { releaseFirst = r; });

		const queueExec: MineruBridgeExecutor = async (req, ctx) => {
			active++;
			peak = Math.max(peak, active);
			try {
				if (req.sourcePath === f1) await firstGate;
				if (req.sourcePath === f2) queueF2Runs++;
				return await fakeBridge()(req, ctx);
			} finally {
				active--;
			}
		};

		const directExec: MineruBridgeExecutor = async (req, ctx) => {
			directSawBlockedF1 = active === 1;
			directF2Runs++;
			return await fakeBridge()(req, ctx);
		};

		const settings = { ...DEFAULT_MINERU_SETTINGS, preparseConcurrency: 1 };
		const manager = createMineruPreparseManager({
			cacheDir,
			getSettings: () => settings,
			getPolicy: () => resolvePolicy({ restricted: false, folders: [] }),
			executor: queueExec,
		});

		const firstEnqueue = await manager.enqueuePaths({ paths: [f1, f2, f3], source: "manual" });
		assert.ok(firstEnqueue.ok);
		assert.equal(firstEnqueue.enqueued.length, 3);

		// Wait until f1 is actively executing in the bridge and f2, f3 are queued.
		await waitUntil(() => active === 1 && manager.listJobs().some((j) => j.sourcePath === f1 && j.status === "running"));
		assert.equal(peak, 1);

		// Duplicate enqueue deduplicates against running & queued jobs.
		const dup = await manager.enqueuePaths({ paths: [f1, f2], source: "auto" });
		assert.ok(dup.ok);
		assert.equal(dup.enqueued.length, 0);
		assert.equal(dup.deduplicated.length, 2);

		// Simulate live chat `pdf` tool calling prepareMineruDocument for queued f2 while f1 is still blocked!
		const directF2 = await prepareMineruDocument(f2, settings, { cacheDir, executor: directExec });
		assert.ok(directF2.ok);
		assert.equal(directF2.hit, false);
		assert.equal(directSawBlockedF1, true, "direct pdf tool call bypassed the queued f1 wait");
		assert.equal(directF2Runs, 1);

		// Release f1; f2's queued job finishes via disk cache hit without re-running bridge.
		releaseFirst();
		await waitUntil(() => manager.activeActivities().length === 0);
		assert.equal(peak, 1);
		assert.equal(queueF2Runs, 0, "queued f2 hit cache populated by priority pdf tool call");
		const f2Job = manager.listJobs().find((j) => j.sourcePath === f2)!;
		assert.equal(f2Job.status, "completed");
		assert.equal(f2Job.hit, true);

		// Increasing concurrency to 2 allows parallel runs.
		const pA = path.join(home, "allowed", "par-a.pdf");
		const pB = path.join(home, "allowed", "par-b.pdf");
		await fs.writeFile(pA, "%PDF-1.4 parA");
		await fs.writeFile(pB, "%PDF-1.4 parB");
		settings.preparseConcurrency = 2;
		manager.refreshQueue();
		let parPeak = 0;
		let parActive = 0;
		const parExec: MineruBridgeExecutor = async (req, ctx) => {
			parActive++;
			parPeak = Math.max(parPeak, parActive);
			try {
				return await fakeBridge({ delayMs: 60 })(req, ctx);
			} finally {
				parActive--;
			}
		};
		const parManager = createMineruPreparseManager({
			cacheDir,
			getSettings: () => ({ ...DEFAULT_MINERU_SETTINGS, preparseConcurrency: 2 }),
			getPolicy: () => resolvePolicy({ restricted: false, folders: [] }),
			executor: parExec,
		});
		await parManager.enqueuePaths({ paths: [pA, pB], source: "manual" });
		await waitUntil(() => parManager.activeActivities().length === 0);
		assert.equal(parPeak, 2);
	});

	it("aborts queued and running jobs, tracks failed/cached status, supports uploads & cache re-parse", async () => {
		const cacheDir = path.join(root, "cache-3");
		const slowDoc = path.join(home, "allowed", "abort-me.pdf");
		const queuedDoc = path.join(home, "allowed", "abort-queued.pdf");
		const badDoc = path.join(home, "allowed", "fail-me.pdf");
		await fs.writeFile(slowDoc, "%PDF-1.4 slow");
		await fs.writeFile(queuedDoc, "%PDF-1.4 queued");
		await fs.writeFile(badDoc, "%PDF-1.4 bad");

		const manager = createMineruPreparseManager({
			cacheDir,
			getSettings: () => ({ ...DEFAULT_MINERU_SETTINGS, preparseConcurrency: 1 }),
			getPolicy: () => resolvePolicy({ restricted: false, folders: [] }),
			executor: fakeBridge({
				delayMs: 250,
				failFor: (req) => req.sourcePath === badDoc,
			}),
		});

		const enq = await manager.enqueuePaths({ paths: [slowDoc, queuedDoc], source: "manual" });
		assert.ok(enq.ok);
		const [jSlow, jQueued] = enq.enqueued;
		await waitUntil(() => manager.listJobs().some((j) => j.id === jSlow!.id && j.status === "running"));

		assert.deepEqual(manager.abortJob(jQueued!.id), { ok: true });
		assert.deepEqual(manager.abortJob(jSlow!.id), { ok: true });
		assert.deepEqual(manager.abortJob(jSlow!.id), { ok: false, reason: "not_running" });
		assert.deepEqual(manager.abortJob("missing"), { ok: false, reason: "not_found" });
		await waitUntil(() => manager.activeActivities().length === 0);

		// Failed job reports status "failed" in getStatuses.
		const failEnq = await manager.enqueuePaths({ paths: [badDoc], source: "manual" });
		assert.ok(failEnq.ok);
		await waitUntil(() => manager.activeActivities().length === 0);
		const statuses = await manager.getStatuses([badDoc, path.join(home, "allowed", "notes.md")]);
		assert.equal(statuses[0]?.status, "failed");
		assert.match(statuses[0]?.error ?? "", /synthetic parse error/);
		assert.equal(statuses[1]?.status, "idle");

		// Upload pre-parse writes cache without sourcePaths, archives original, and supports reparseCacheEntry (including tier upgrade).
		const uploadEnq = await manager.enqueueUploadedFiles([{ name: "browser-upload.pdf", bytes: Buffer.from("%PDF-1.4 browser-bytes") }]);
		assert.ok(uploadEnq.ok);
		assert.equal(uploadEnq.enqueued.length, 1);
		await waitUntil(() => manager.activeActivities().length === 0);
		const uploadedJob = manager.listJobs().find((j) => j.id === uploadEnq.enqueued[0]!.id)!;
		assert.equal(uploadedJob.status, "completed");
		assert.ok(uploadedJob.cacheKey);
		const cacheList = await listMineruCacheEntries(cacheDir);
		const uploadEntry = cacheList.find((c) => c.cacheKey === uploadedJob.cacheKey)!;
		assert.deepEqual(uploadEntry.sourcePaths, []);
		assert.equal(uploadEntry.origin, "upload");
		assert.equal(uploadEntry.hasOriginal, true);
		const reparseUpload = await manager.reparseCacheEntry(uploadEntry.cacheKey, "advanced");
		assert.equal(reparseUpload.ok, true);
		await waitUntil(() => manager.activeActivities().length === 0);
		const upgradedUpload = (await listMineruCacheEntries(cacheDir)).find(
			(c) => c.sha256 === uploadEntry.sha256 && c.tier === "advanced",
		);
		assert.ok(upgradedUpload);
		assert.equal(upgradedUpload.origin, "upload");
		assert.equal(upgradedUpload.hasOriginal, true);

		// Local archive re-parse succeeds even after external source file is deleted
		const tempLocal = path.join(home, "allowed", "will-be-deleted.pdf");
		await fs.writeFile(tempLocal, "%PDF-1.4 delete-me-after-parse");
		const localEnq = await manager.enqueuePaths({ paths: [tempLocal], allowDirectories: false });
		assert.ok(localEnq.ok);
		await waitUntil(() => manager.activeActivities().length === 0);
		const localKey = manager.listJobs().find((j) => j.id === localEnq.enqueued[0]!.id)!.cacheKey!;
		await fs.rm(tempLocal);
		const reparseDeleted = await manager.reparseCacheEntry(localKey);
		assert.equal(reparseDeleted.ok, true);
		await waitUntil(() => manager.activeActivities().length === 0);
		const reparsedLocalJob = manager.listJobs().find((j) => j.id === (reparseDeleted.ok ? reparseDeleted.enqueued[0]!.id : ""));
		assert.equal(reparsedLocalJob?.status, "completed");

		// clearFinished drops completed/failed/aborted entries.
		assert.ok(manager.clearFinished() >= 3);
		assert.equal(manager.listJobs().length, 0);
	});

	it("respects autoPreparse: false for auto source while keeping manual enabled", async () => {
		const doc = path.join(home, "allowed", "auto-off.pdf");
		await fs.writeFile(doc, "%PDF-1.4 auto-off");
		const manager = createMineruPreparseManager({
			cacheDir: path.join(root, "cache-4"),
			getSettings: () => ({ ...DEFAULT_MINERU_SETTINGS, autoPreparse: false }),
			getPolicy: () => resolvePolicy({ restricted: false, folders: [] }),
			executor: fakeBridge(),
		});
		const autoRes = await manager.enqueuePaths({ paths: [doc], source: "auto" });
		assert.ok(autoRes.ok);
		assert.equal(autoRes.enqueued.length, 0);
		assert.equal(autoRes.skipped[0]?.reason, "auto_disabled");

		const manualRes = await manager.enqueuePaths({ paths: [doc], source: "manual" });
		assert.ok(manualRes.ok);
		assert.equal(manualRes.enqueued.length, 1);
		await waitUntil(() => manager.activeActivities().length === 0);
	});
});

describe("MinerU pre-parse HTTP routes & activity integration", () => {
	it("GET/POST/DELETE /api/mineru/preparse, /api/mineru/status, /api/mineru/cache/[key], and /api/activity/abort", async () => {
		settingsStore.writeSettings({
			version: 1,
			agent: { mineru: { enabled: true, tier: "standard", preparseConcurrency: 1 } },
		});

		const localDoc = path.join(home, "allowed", "route-doc.pdf");
		await fs.writeFile(localDoc, "%PDF-1.4 route-doc");

		const events: string[] = [];
		const off = subscribe((e) => {
			if (e.type === "mineru-changed" || e.type === "activity-changed") events.push(e.type);
		});

		try {
			mineruRunnerOverride.current = fakeBridge({ delayMs: 80 });

			// Enqueue local path via JSON POST
			const postRes = await preparseRoute.POST(
				new Request("http://localhost/api/mineru/preparse", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ paths: [localDoc], source: "manual" }),
				}),
			);
			assert.equal(postRes.status, 200);
			const postJson = (await postRes.json()) as { ok: boolean; enqueued: { id: string }[] };
			assert.ok(postJson.ok);
			assert.equal(postJson.enqueued.length, 1);

			// Activity feed includes the active preparse job while running
			const feed = activityFeed();
			assert.ok(feed.preparses.some((p) => p.id === postJson.enqueued[0]!.id));

			// Status endpoint reports running/queued while active
			const statusRunningRes = await statusRoute.POST(
				new Request("http://localhost/api/mineru/status", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ paths: [localDoc] }),
				}),
			);
			assert.equal(statusRunningRes.status, 200);
			const statusRunning = (await statusRunningRes.json()) as { statuses: { status: string }[] };
			assert.ok(statusRunning.statuses[0]!.status === "running" || statusRunning.statuses[0]!.status === "queued");

			// Wait for completion
			await waitUntil(() => getMineruPreparseManager().activeActivities().length === 0);

			// Status endpoint now reports cached
			const statusCachedRes = await statusRoute.POST(
				new Request("http://localhost/api/mineru/status", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ paths: [localDoc] }),
				}),
			);
			const statusCached = (await statusCachedRes.json()) as { statuses: { status: string; cacheKey?: string }[] };
			assert.equal(statusCached.statuses[0]!.status, "cached");
			const cacheKey = statusCached.statuses[0]!.cacheKey!;
			assert.ok(cacheKey);

			// Multipart upload pre-parse
			const form = new FormData();
			form.append("files", new File(["%PDF-1.4 uploaded-via-http"], "http-upload.pdf"));
			const uploadRes = await preparseRoute.POST(
				new Request("http://localhost/api/mineru/preparse", { method: "POST", body: form }),
			);
			assert.equal(uploadRes.status, 200);
			const uploadJson = (await uploadRes.json()) as { ok: boolean; enqueued: { id: string }[] };
			assert.equal(uploadJson.enqueued.length, 1);

			// Abort uploaded pre-parse via /api/activity/abort
			const abortRes = await abortRoute.POST(
				new Request("http://localhost/api/activity/abort", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ kind: "preparse", id: uploadJson.enqueued[0]!.id }),
				}),
			);
			assert.equal(abortRes.status, 200);
			await waitUntil(() => getMineruPreparseManager().activeActivities().length === 0);

			// GET snapshot lists cache and jobs
			const snapRes = await preparseRoute.GET();
			assert.equal(snapRes.status, 200);
			const snap = (await snapRes.json()) as { cache: { cacheKey: string }[]; jobs: unknown[] };
			assert.ok(snap.cache.some((c) => c.cacheKey === cacheKey));
			assert.ok(snap.jobs.length >= 2);

			// DELETE /api/mineru/cache/[key] validates key and removes cache entry
			const badDel = await cacheRoute.DELETE(new Request("http://localhost"), { params: Promise.resolve({ key: "bad-key" }) });
			assert.equal(badDel.status, 400);
			const delRes = await cacheRoute.DELETE(new Request("http://localhost"), { params: Promise.resolve({ key: cacheKey }) });
			assert.equal(delRes.status, 200);
			const missingDel = await cacheRoute.DELETE(new Request("http://localhost"), { params: Promise.resolve({ key: cacheKey }) });
			assert.equal(missingDel.status, 404);

			// DELETE /api/mineru/preparse clears finished jobs
			const clearRes = await preparseRoute.DELETE();
			assert.equal(clearRes.status, 200);
			assert.ok(events.includes("mineru-changed"));
			assert.ok(events.includes("activity-changed"));
		} finally {
			off();
		}
	});

	it("tracks structured progress with deduplication/throttling and ignores stale progress after abort", async () => {
		const docPath = path.join(home, "allowed", "progress-paper.pdf");
		await fs.writeFile(docPath, "%PDF-1.4 progress-paper");

		let releaseRun: (() => void) | undefined;
		let capturedOnProgress: ((p: import("../src/core/mineru.ts").MineruProgress) => void) | undefined;
		mineruRunnerOverride.current = async (req, ctx) => {
			capturedOnProgress = ctx.onProgress;
			await new Promise<void>((resolve) => {
				releaseRun = resolve;
			});
			await fs.mkdir(path.join(req.stagingDir, "images"), { recursive: true });
			await fs.writeFile(path.join(req.stagingDir, "markdown.md"), "--- Page 1 ---\n\nOK\n", "utf8");
			await fs.writeFile(
				path.join(req.stagingDir, "pages.json"),
				JSON.stringify({
					pageCount: 1,
					pages: [{ page: 1, markdown: "OK\n", textLength: 2, imageCount: 0, mathDensity: 0, images: [] }],
				}),
				"utf8",
			);
			return { ok: true, backend: "doclib", tier: req.tier, pageCount: 1, imageFiles: [] };
		};

		const policy = resolvePolicy({ restricted: true, folders: [path.join(home, "allowed")] });
		const manager = createMineruPreparseManager({
			cacheDir: path.join(dataDir, "mineru-progress-test"),
			getSettings: () => ({ ...DEFAULT_MINERU_SETTINGS, enabled: true }),
			getPolicy: () => policy,
		});

		let mineruChangedCount = 0;
		const off = subscribe((e) => {
			if (e.type === "mineru-changed") mineruChangedCount++;
		});
		try {
			const res = await manager.enqueuePaths({ paths: [docPath], source: "manual" });
			assert.equal(res.ok, true);
			await waitUntil(() => capturedOnProgress !== undefined);

			const beforeCount = mineruChangedCount;
			const p1 = { stage: "parsing" as const, label: "Parsing 5/20 pages (25%)", percent: 25, completed: 5, total: 20, unit: "pages" as const };
			capturedOnProgress!(p1);
			capturedOnProgress!({ ...p1 }); // exact duplicate -> should be deduplicated
			assert.equal(mineruChangedCount, beforeCount + 1);

			const runningJob = manager.listJobs()[0]!;
			assert.deepEqual(runningJob.progress, p1);
			assert.ok(runningJob.activity?.includes("Parsing 5/20 pages (25%)"));
			assert.ok(runningJob.startedAt);

			// Rapid intra-stage updates within throttle window should coalesce
			const afterFirst = mineruChangedCount;
			for (let k = 6; k <= 10; k++) {
				capturedOnProgress!({
					stage: "parsing",
					label: `Parsing ${k}/20 pages (${k * 5}%)`,
					percent: k * 5,
					completed: k,
					total: 20,
					unit: "pages",
				});
			}
			assert.ok(mineruChangedCount - afterFirst <= 2, `expected throttled broadcasts, got ${mineruChangedCount - afterFirst}`);

			// Finish job cleanly
			releaseRun!();
			await waitUntil(() => manager.listJobs()[0]?.status === "completed");
			const doneJob = manager.listJobs()[0]!;
			assert.equal(doneJob.progress, undefined);
			assert.ok(doneJob.finishedAt);

			// Now test abort ignoring late/stale progress
			const doc2 = path.join(home, "allowed", "progress-abort.pdf");
			await fs.writeFile(doc2, "%PDF-1.4 progress-abort");
			let lateProgress: ((p: import("../src/core/mineru.ts").MineruProgress) => void) | undefined;
			mineruRunnerOverride.current = async (_req, ctx) => {
				lateProgress = ctx.onProgress;
				await new Promise<void>(() => {
					/* hang until aborted */
				});
				throw new Error("unreachable");
			};
			const res2 = await manager.enqueuePaths({ paths: [doc2], source: "manual" });
			assert.equal(res2.ok, true);
			await waitUntil(() => lateProgress !== undefined);
			const job2Id = manager.listJobs()[0]!.id;
			const abortResult = manager.abortJob(job2Id);
			assert.equal(abortResult.ok, true);

			const countAfterAbort = mineruChangedCount;
			lateProgress!({ stage: "images", label: "Extracting images 1/3", completed: 1, total: 3, unit: "images", percent: 33 });
			const abortedJob = manager.listJobs().find((j) => j.id === job2Id)!;
			assert.equal(abortedJob.status, "aborted");
			assert.equal(abortedJob.progress, undefined);
			assert.equal(mineruChangedCount, countAfterAbort);
		} finally {
			off();
		}
	});

	it("passes structured progress and latest stage summary through POST /api/mineru/status and GET /api/activity", async () => {
		settingsStore.writeSettings({
			version: 1,
			agent: { mineru: { enabled: true, tier: "standard", preparseConcurrency: 1 } },
		});

		const docPath = path.join(home, "allowed", "route-progress.pdf");
		await fs.writeFile(docPath, "%PDF-1.4 route-progress");

		let releaseRun: (() => void) | undefined;
		let capturedOnProgress: ((p: import("../src/core/mineru.ts").MineruProgress) => void) | undefined;
		mineruRunnerOverride.current = async (req, ctx) => {
			capturedOnProgress = ctx.onProgress;
			await new Promise<void>((resolve) => {
				releaseRun = resolve;
			});
			await fs.mkdir(path.join(req.stagingDir, "images"), { recursive: true });
			await fs.writeFile(path.join(req.stagingDir, "markdown.md"), "--- Page 1 ---\n\nOK\n", "utf8");
			await fs.writeFile(
				path.join(req.stagingDir, "pages.json"),
				JSON.stringify({
					pageCount: 1,
					pages: [{ page: 1, markdown: "OK\n", textLength: 2, imageCount: 0, mathDensity: 0, images: [] }],
				}),
				"utf8",
			);
			return { ok: true, backend: "doclib", tier: req.tier, pageCount: 1, imageFiles: [] };
		};

		const postRes = await preparseRoute.POST(
			new Request("http://localhost/api/mineru/preparse", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ paths: [docPath], source: "manual" }),
			}),
		);
		assert.equal(postRes.status, 200);
		const postJson = (await postRes.json()) as { enqueued: { id: string }[] };
		const jobId = postJson.enqueued[0]!.id;
		await waitUntil(() => capturedOnProgress !== undefined);

		const progress = {
			stage: "parsing" as const,
			label: "Parsing 10/20 pages (50%)",
			percent: 50,
			completed: 10,
			total: 20,
			unit: "pages" as const,
			detail: "Layout",
		};
		capturedOnProgress!(progress);

		const statusRes = await statusRoute.POST(
			new Request("http://localhost/api/mineru/status", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ paths: [docPath] }),
			}),
		);
		assert.equal(statusRes.status, 200);
		const statusJson = (await statusRes.json()) as {
			statuses: { status: string; activity?: string; progress?: import("../src/core/mineru.ts").MineruProgress }[];
		};
		assert.equal(statusJson.statuses[0]!.status, "running");
		assert.deepEqual(statusJson.statuses[0]!.progress, progress);
		assert.match(statusJson.statuses[0]!.activity ?? "", /Parsing 10\/20 pages \(50%\)/);

		const activityRes = await activityRoute.GET();
		assert.equal(activityRes.status, 200);
		const activityJson = (await activityRes.json()) as {
			preparses: { id: string; activity: string; progress?: import("../src/core/mineru.ts").MineruProgress }[];
		};
		const activePreparse = activityJson.preparses.find((p) => p.id === jobId);
		assert.ok(activePreparse, "expected active preparse item in GET /api/activity");
		assert.deepEqual(activePreparse.progress, progress);
		assert.match(activePreparse.activity, /Parsing 10\/20 pages \(50%\)/);

		releaseRun!();
		await waitUntil(() => getMineruPreparseManager().activeActivities().length === 0);
	});
});

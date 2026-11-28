import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import type { MineruBridgeExecutor } from "../src/agent/subagents/mineru.ts";

// Isolate PATHS.mineruCache and credential/home paths before importing runtime modules.
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lh-mineru-cache-")));
const home = path.join(root, "home");
const auth = path.join(root, "private", "custom-keys.json");
const dataDir = path.join(root, "data");
const previous = Object.fromEntries(["HOME", "USERPROFILE", "LH_AUTH_FILE", "LH_DATA_DIR"].map((k) => [k, process.env[k]]));
Object.assign(process.env, { HOME: home, USERPROFILE: home, LH_AUTH_FILE: auth, LH_DATA_DIR: dataDir });

after(async () => {
	for (const [key, value] of Object.entries(previous)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	await fs.rm(root, { recursive: true, force: true });
});

const PNG_1PX = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
	0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
	0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
	0x42, 0x60, 0x82,
]);

await fs.mkdir(path.join(home, "allowed"), { recursive: true });
await fs.mkdir(path.join(home, "forbidden"), { recursive: true });
await fs.mkdir(path.join(home, ".ssh"), { recursive: true });
await fs.mkdir(path.join(root, "private"), { recursive: true });
await fs.writeFile(auth, "{}");
await fs.writeFile(path.join(home, ".ssh", "id_ed25519"), "SECRET_KEY");

const { PATHS } = await import("../config.ts");
const {
	deleteMineruCacheEntry,
	inspectMineruPathCache,
	listMineruCacheEntries,
	prepareMineruDocument,
	readMineruCacheEntryMeta,
	readValidMineruCache,
	resolveMineruEnvironment,
} = await import("../src/agent/subagents/mineru.ts");
const { resolveSourcePath } = await import("../src/agent/tools/fs-shared.ts");
const { resolvePolicy } = await import("../src/agent/tools/file-access.ts");

function fakeExecutor(opts: { onRun?: (req: Parameters<MineruBridgeExecutor>[0]) => void; delayMs?: number } = {}): MineruBridgeExecutor {
	return async (req) => {
		opts.onRun?.(req);
		if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
		await fs.mkdir(path.join(req.stagingDir, "images"), { recursive: true });
		await fs.writeFile(path.join(req.stagingDir, "images", "fig1.png"), PNG_1PX);
		const markdown = "--- Page 1 ---\n\n# Heading\n\n![Figure](images/fig1.png)\n";
		await fs.writeFile(path.join(req.stagingDir, "markdown.md"), markdown, "utf8");
		await fs.writeFile(
			path.join(req.stagingDir, "pages.json"),
			JSON.stringify({
				pageCount: 1,
				pages: [
					{
						page: 1,
						markdown: "# Heading\n\n![Figure](images/fig1.png)\n",
						textLength: 8,
						imageCount: 1,
						mathDensity: 0,
						images: ["images/fig1.png"],
					},
				],
			}),
			"utf8",
		);
		return {
			ok: true,
			backend: "local",
			tier: req.tier,
			pageCount: 1,
			imageFiles: ["images/fig1.png"],
		};
	};
}

describe("MinerU cache lifecycle, deduplication, and restricted source access", () => {
	it("under NODE_ENV=test, resolveMineruEnvironment ignores ambient installs unless overridden", () => {
		const env = process.env as Record<string, string | undefined>;
		const prevNodeEnv = env.NODE_ENV;
		const prevCli = env.LH_MINERU_CLI;
		const prevPy = env.LH_MINERU_PYTHON;
		env.NODE_ENV = "test";
		delete env.LH_MINERU_CLI;
		delete env.LH_MINERU_PYTHON;
		try {
			assert.equal(resolveMineruEnvironment({}), null);
		} finally {
			if (prevNodeEnv === undefined) delete env.NODE_ENV;
			else env.NODE_ENV = prevNodeEnv;
			if (prevCli !== undefined) env.LH_MINERU_CLI = prevCli;
			if (prevPy !== undefined) env.LH_MINERU_PYTHON = prevPy;
		}
	});

	it("content-addressed cache hits across identical file copies, separates tiers, and forces flash for Office files", async () => {
		const pdfA = path.join(home, "allowed", "doc-a.pdf");
		const pdfB = path.join(home, "allowed", "doc-b.pdf");
		const pptx = path.join(home, "allowed", "slides.pptx");
		await fs.writeFile(pdfA, "%PDF-1.4 same content");
		await fs.writeFile(pdfB, "%PDF-1.4 same content");
		await fs.writeFile(pptx, "PK\x03\x04fake-pptx");

		const runs: string[] = [];
		const exec = fakeExecutor({ onRun: (r) => runs.push(`${path.basename(r.sourcePath)}:${r.tier}`) });

		const first = await prepareMineruDocument(pdfA, { enabled: true, tier: "standard" }, { executor: exec });
		assert.ok(first.ok);
		assert.equal(first.hit, false);
		assert.ok(first.cacheDir.startsWith(PATHS.mineruCache));
		assert.equal(first.meta.tier, "standard");

		const second = await prepareMineruDocument(pdfB, { enabled: true, tier: "standard" }, { executor: exec });
		assert.ok(second.ok);
		assert.equal(second.hit, true);
		assert.equal(second.cacheKey, first.cacheKey);
		assert.ok(second.meta.sourcePaths.includes(pdfA));
		assert.ok(second.meta.sourcePaths.includes(pdfB));

		const flashPdf = await prepareMineruDocument(pdfA, { enabled: true, tier: "flash" }, { executor: exec });
		assert.ok(flashPdf.ok);
		assert.equal(flashPdf.hit, false);
		assert.notEqual(flashPdf.cacheKey, first.cacheKey);

		const pptResult = await prepareMineruDocument(pptx, { enabled: true, tier: "advanced" }, { executor: exec });
		assert.ok(pptResult.ok);
		assert.equal(pptResult.meta.tier, "flash", "Flash-only formats ignore configured VLM tier");

		assert.deepEqual(runs, ["doc-a.pdf:standard", "doc-a.pdf:flash", "slides.pptx:flash"]);
	});

	it("single-flight deduplication runs concurrent identical requests once and self-heals broken image caches", async () => {
		const doc = path.join(home, "allowed", "concurrent.pdf");
		await fs.writeFile(doc, "%PDF-1.4 concurrent bytes");
		let runCount = 0;
		const exec = fakeExecutor({
			delayMs: 40,
			onRun: () => {
				runCount++;
			},
		});

		const [a, b] = await Promise.all([
			prepareMineruDocument(doc, { enabled: true, tier: "standard" }, { executor: exec }),
			prepareMineruDocument(doc, { enabled: true, tier: "standard" }, { executor: exec }),
		]);
		assert.ok(a.ok && b.ok);
		assert.equal(runCount, 1);

		// Corrupt cached image asset on disk → readValidMineruCache rejects it and next call rebuilds cleanly.
		await fs.rm(path.join(a.imagesDir!, "fig1.png"));
		const check = await readValidMineruCache(a.cacheDir, a.meta.sha256, a.meta.tier);
		assert.equal(check, null);

		const healed = await prepareMineruDocument(doc, { enabled: true, tier: "standard" }, { executor: exec });
		assert.ok(healed.ok);
		assert.equal(healed.hit, false);
		assert.equal(runCount, 2);
		const stat = await fs.stat(path.join(healed.imagesDir!, "fig1.png"));
		assert.ok(stat.size > 0);
	});

	it("enforces fileAccess.restricted policy on mineru-cache entries via meta.json sourcePaths", async () => {
		const allowedDoc = path.join(home, "allowed", "lecture.pdf");
		const forbiddenDoc = path.join(home, "forbidden", "private.pdf");
		const uploadDoc = path.join(home, "allowed", "temp-upload.pdf");
		await fs.writeFile(allowedDoc, "%PDF-1.4 allowed");
		await fs.writeFile(forbiddenDoc, "%PDF-1.4 forbidden");
		await fs.writeFile(uploadDoc, "%PDF-1.4 upload-only");

		const exec = fakeExecutor();
		const allowedPrep = await prepareMineruDocument(allowedDoc, { enabled: true }, { executor: exec });
		const forbiddenPrep = await prepareMineruDocument(forbiddenDoc, { enabled: true }, { executor: exec });
		const uploadPrep = await prepareMineruDocument(
			uploadDoc,
			{ enabled: true },
			{ executor: exec, recordSourcePath: false },
		);
		assert.ok(allowedPrep.ok && forbiddenPrep.ok && uploadPrep.ok);

		const restricted = resolvePolicy({ restricted: true, folders: [path.join(home, "allowed")] });

		// Authorized source in meta.json allows reading cached markdown & images under restricted policy.
		const resolvedMd = resolveSourcePath(allowedPrep.markdownPath, restricted);
		assert.equal(resolvedMd, allowedPrep.markdownPath);
		const resolvedImg = resolveSourcePath(path.join(allowedPrep.imagesDir!, "fig1.png"), restricted);
		assert.equal(resolvedImg, path.join(allowedPrep.imagesDir!, "fig1.png"));

		// Cache created from an out-of-policy folder is blocked under restricted policy.
		assert.throws(() => resolveSourcePath(forbiddenPrep.markdownPath, restricted), /Access denied/i);

		// Upload-only cache with empty sourcePaths is blocked under restricted policy.
		assert.throws(() => resolveSourcePath(uploadPrep.markdownPath, restricted), /Access denied/i);

		// Staging dirs, cache root itself, and forged sensitive sourcePaths are always refused.
		const stagingDir = path.join(PATHS.mineruCache, ".staging-fake");
		await fs.mkdir(stagingDir, { recursive: true });
		await fs.writeFile(path.join(stagingDir, "markdown.md"), "tmp");
		assert.throws(() => resolveSourcePath(path.join(stagingDir, "markdown.md"), restricted), /Access denied/i);
		assert.throws(() => resolveSourcePath(PATHS.mineruCache, restricted), /Access denied/i);

		const forged = path.join(PATHS.mineruCache, `${"a".repeat(64)}_flash`);
		await fs.mkdir(forged, { recursive: true });
		await fs.writeFile(path.join(forged, "markdown.md"), "forged");
		await fs.writeFile(
			path.join(forged, "meta.json"),
			JSON.stringify({
				version: 1,
				sha256: "a".repeat(64),
				tier: "flash",
				parser: "mineru",
				backend: "local",
				pageCount: 1,
				sourcePaths: [path.join(home, ".ssh", "id_ed25519")],
				imageFiles: [],
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			}),
		);
		assert.throws(() => resolveSourcePath(path.join(forged, "markdown.md"), restricted), /Access denied/i);
	});

	it("supports force re-parse, cache inspection, listing, and validated deletion", async () => {
		const doc = path.join(home, "allowed", "refreshable.pdf");
		await fs.writeFile(doc, "%PDF-1.4 refreshable");
		let runs = 0;
		const exec = fakeExecutor({
			onRun: () => {
				runs++;
			},
		});

		const initial = await prepareMineruDocument(doc, { enabled: true, tier: "basic" }, { executor: exec });
		assert.ok(initial.ok);
		assert.equal(initial.hit, false);
		assert.equal(runs, 1);

		const inspectedCached = await inspectMineruPathCache(doc, { enabled: true, tier: "basic" });
		assert.equal(inspectedCached.status, "cached");
		assert.equal((inspectedCached as { cacheKey: string }).cacheKey, initial.cacheKey);

		const forced = await prepareMineruDocument(doc, { enabled: true, tier: "basic" }, { executor: exec, force: true });
		assert.ok(forced.ok);
		assert.equal(forced.hit, false);
		assert.equal(runs, 2);
		assert.ok(forced.meta.sourcePaths.includes(doc));

		const meta = await readMineruCacheEntryMeta(initial.cacheKey);
		assert.ok(meta);
		assert.equal(meta.sha256, initial.meta.sha256);

		const listed = await listMineruCacheEntries();
		assert.ok(listed.some((entry) => entry.cacheKey === initial.cacheKey));

		assert.equal(await deleteMineruCacheEntry("../escape"), false);
		assert.equal(await deleteMineruCacheEntry(initial.cacheKey), true);
		assert.equal(await deleteMineruCacheEntry(initial.cacheKey), false);

		const inspectedAfter = await inspectMineruPathCache(doc, { enabled: true, tier: "basic" });
		assert.equal(inspectedAfter.status, "idle");
		assert.equal((await inspectMineruPathCache(path.join(home, "allowed", "notes.md"), {})).status, "unsupported");
		assert.equal((await inspectMineruPathCache(path.join(home, "allowed", "missing.pdf"), {})).status, "unavailable");
	});
});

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
	inspectMineruLayoutCache,
	materializeMineruLayoutFromCache,
	mineruRunnerOverride,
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
	it("probes cached layout read-only and materializes only a validated companion", async () => {
		const source = path.join(home, "allowed", "cached-layout.pdf");
		await fs.writeFile(source, "%PDF cached-layout");
		const prepared = await prepareMineruDocument(source, { enabled: true }, { executor: fakeExecutor() });
		assert.ok(prepared.ok);
		const original = await fs.readFile(path.join(prepared.cacheDir, "pages.json"), "utf8");
		const modes: string[] = [];
		mineruRunnerOverride.current = async (request, context) => {
			modes.push(request.mode!);
			assert.equal(request.preferServer, false);
			assert.equal(request.autoStartServer, false);
			assert.equal(request.expectedPageCount, 1);
			assert.equal(request.sha256, prepared.meta.sha256);
			assert.ok(context.signal);
			if (request.mode === "materialize-layout") await fs.writeFile(path.join(request.stagingDir, "blocks.json"), JSON.stringify({
				version: 1, pages: [{ page: 1, width: 600, height: 800 }],
				blocks: [{ page: 1, blockType: "heading", blockIndex: 0, bbox: [0.1, 0.1, 0.9, 0.2], markdown: "# Heading" }],
			}));
			return { ok: true, backend: "doclib", tier: request.tier, pageCount: 1, imageFiles: [], layoutAvailable: true };
		};
		try {
			assert.equal(await inspectMineruLayoutCache(prepared.cacheKey), true);
			assert.equal(await fs.stat(path.join(prepared.cacheDir, "blocks.json")).then(() => true, () => false), false);
			assert.equal(await materializeMineruLayoutFromCache(prepared.cacheKey), true);
			assert.equal(await fs.readFile(path.join(prepared.cacheDir, "pages.json"), "utf8"), original);
			assert.deepEqual(modes, ["probe-layout", "materialize-layout"]);
			await fs.writeFile(path.join(prepared.cacheDir, "blocks.json"), "{}");
			mineruRunnerOverride.current = async request => ({ ok: true, backend: "doclib", tier: request.tier, pageCount: 1, imageFiles: [], layoutAvailable: true });
			assert.equal(await materializeMineruLayoutFromCache(prepared.cacheKey), false);
		} finally {
			delete mineruRunnerOverride.current;
		}
	});
	it("keeps layout indexes optional and rebuilds or deletes them with their managed archive", async () => {
		const source = path.join(home, "allowed", "layout.pdf");
		await fs.writeFile(source, "%PDF layout lifecycle");
		const base = fakeExecutor();
		const executor: MineruBridgeExecutor = async (request, context) => {
			const result = await base(request, context);
			await fs.writeFile(path.join(request.stagingDir, "blocks.json"), JSON.stringify({ version: 1,
				pages: [{ page: 1, width: 600, height: 800 }],
				blocks: [{ page: 1, blockType: "heading", blockIndex: 0, bbox: [0.1, 0.1, 0.9, 0.2], markdown: "# Heading" }],
			}));
			return result;
		};
		const first = await prepareMineruDocument(source, { enabled: true }, { executor });
		assert.ok(first.ok);
		assert.equal((await listMineruCacheEntries()).find(e => e.cacheKey === first.cacheKey)?.hasLayoutIndex, true);
		const valid = await readValidMineruCache(first.cacheDir, first.meta.sha256, first.meta.tier);
		assert.equal(valid?.layoutIndex?.blocks.length, 1);
		const rebuilt = await prepareMineruDocument(source, { enabled: true }, { executor: base, force: true });
		assert.ok(rebuilt.ok);
		assert.equal((await listMineruCacheEntries()).find(e => e.cacheKey === first.cacheKey)?.hasLayoutIndex, false);
		assert.equal(await fs.stat(path.join(rebuilt.cacheDir, "blocks.json")).then(() => true, () => false), false);
		await deleteMineruCacheEntry(rebuilt.cacheKey);
		assert.equal(await fs.stat(rebuilt.cacheDir).then(() => true, () => false), false);
	});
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
		const resolvedOrig = resolveSourcePath(allowedPrep.originalPath!, restricted);
		assert.equal(resolvedOrig, allowedPrep.originalPath);
		assert.throws(() => resolveSourcePath(path.join(allowedPrep.cacheDir, "meta.json"), restricted), /Access denied/i);

		// Cache created from an out-of-policy folder is blocked under restricted policy.
		assert.throws(() => resolveSourcePath(forbiddenPrep.markdownPath, restricted), /Access denied/i);
		assert.throws(() => resolveSourcePath(forbiddenPrep.originalPath!, restricted), /Access denied/i);

		// Upload-marked archive (origin: "upload") authorizes its named markdown, pages.json, images/*, and archived original.
		assert.equal(uploadPrep.meta.origin, "upload");
		assert.equal(resolveSourcePath(uploadPrep.markdownPath, restricted), uploadPrep.markdownPath);
		assert.equal(resolveSourcePath(uploadPrep.pagesJsonPath, restricted), uploadPrep.pagesJsonPath);
		assert.equal(resolveSourcePath(path.join(uploadPrep.imagesDir!, "fig1.png"), restricted), path.join(uploadPrep.imagesDir!, "fig1.png"));
		assert.equal(resolveSourcePath(uploadPrep.originalPath!, restricted), uploadPrep.originalPath);
		assert.throws(() => resolveSourcePath(path.join(uploadPrep.cacheDir, "meta.json"), restricted), /Access denied/i);

		// Unmarked cache with empty sourcePaths (no origin: "upload") remains blocked under restricted policy.
		const unmarked = path.join(PATHS.mineruCache, `${"b".repeat(64)}_flash`);
		await fs.mkdir(unmarked, { recursive: true });
		await fs.writeFile(path.join(unmarked, "markdown.md"), "unmarked");
		await fs.writeFile(
			path.join(unmarked, "meta.json"),
			JSON.stringify({
				version: 1,
				sha256: "b".repeat(64),
				tier: "flash",
				parser: "mineru",
				backend: "local",
				pageCount: 1,
				sourcePaths: [],
				imageFiles: [],
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			}),
		);
		assert.throws(() => resolveSourcePath(path.join(unmarked, "markdown.md"), restricted), /Access denied/i);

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

	it("names new PDF archives after extracted paper title with noise filtering, sanitization, truncation, and non-PDF fallback", async () => {
		const arxivPdf = path.join(home, "allowed", "1706.03762.pdf");
		const longPdf = path.join(home, "allowed", "long-paper.pdf");
		const reservedPdf = path.join(home, "allowed", "CON.pdf");
		const pptx = path.join(home, "allowed", "lecture-slides.pptx");
		await fs.writeFile(arxivPdf, "%PDF-1.4 arxiv-paper");
		await fs.writeFile(longPdf, "%PDF-1.4 long-title-paper");
		await fs.writeFile(reservedPdf, "%PDF-1.4 reserved-name-paper");
		await fs.writeFile(pptx, "PK\x03\x04pptx-slides");

		const pagesByPath: Record<string, string> = {
			[arxivPdf]: [
				"# ARTICLE",
				"Preprint. Under review.",
				"arXiv:1706.03762v5 [cs.CL] 2 Aug 2017",
				"# **Attention** Is All You Need: $O(n^2)$ Survey?...",
			].join("\n\n"),
			[longPdf]: `# ${"A".repeat(130)}`,
			[reservedPdf]: "1\n\ndoi:10.1000/xyz\n\nNo heading here.",
			[pptx]: "# Slide 1 Heading Should Be Ignored\n\nBullet points.",
		};

		const exec: MineruBridgeExecutor = async (req) => {
			const pageMd = pagesByPath[req.sourcePath] ?? "# Fallback";
			await fs.writeFile(path.join(req.stagingDir, "markdown.md"), `--- Page 1 ---\n\n${pageMd}\n`, "utf8");
			await fs.writeFile(
				path.join(req.stagingDir, "pages.json"),
				JSON.stringify({
					pageCount: 1,
					pages: [{ page: 1, markdown: pageMd, textLength: pageMd.length, imageCount: 0, mathDensity: 0, images: [] }],
				}),
				"utf8",
			);
			return { ok: true, backend: "local", tier: req.tier, pageCount: 1, imageFiles: [] };
		};

		const arxivRes = await prepareMineruDocument(arxivPdf, { enabled: true, tier: "standard" }, { executor: exec });
		assert.ok(arxivRes.ok);
		assert.equal(path.basename(arxivRes.cacheDir), "Attention Is All You Need - O(n^2) Survey");
		assert.equal(path.basename(arxivRes.markdownPath), "Attention Is All You Need - O(n^2) Survey.md");
		assert.equal(arxivRes.meta.dirName, "Attention Is All You Need - O(n^2) Survey");
		assert.equal(arxivRes.meta.markdownFile, "Attention Is All You Need - O(n^2) Survey.md");
		assert.equal(arxivRes.meta.title, "Attention Is All You Need - O(n^2) Survey");
		assert.equal(arxivRes.meta.submittedName, "1706.03762.pdf");

		const longRes = await prepareMineruDocument(longPdf, { enabled: true, tier: "standard" }, { executor: exec });
		assert.ok(longRes.ok);
		assert.ok(path.basename(longRes.cacheDir).length <= 100);
		assert.equal(path.basename(longRes.markdownPath), `${path.basename(longRes.cacheDir)}.md`);

		const reservedRes = await prepareMineruDocument(reservedPdf, { enabled: true, tier: "standard" }, { executor: exec });
		assert.ok(reservedRes.ok);
		const reservedDir = path.basename(reservedRes.cacheDir);
		assert.notEqual(reservedDir.toUpperCase(), "CON");

		const pptxRes = await prepareMineruDocument(pptx, { enabled: true, tier: "advanced" }, { executor: exec });
		assert.ok(pptxRes.ok);
		assert.equal(path.basename(pptxRes.cacheDir), "lecture-slides");
		assert.equal(path.basename(pptxRes.markdownPath), "lecture-slides.md");
	});

	it("disambiguates multi-tier and same-title collisions on outer dir only and refreshes in-place on force", async () => {
		const paper1 = path.join(home, "allowed", "collide-1.pdf");
		const paper2 = path.join(home, "allowed", "collide-2.pdf");
		await fs.writeFile(paper1, "%PDF-1.4 collide-one");
		await fs.writeFile(paper2, "%PDF-1.4 collide-two");

		const exec: MineruBridgeExecutor = async (req) => {
			const pageMd = "# Shared Paper Title\n\nBody.";
			await fs.writeFile(path.join(req.stagingDir, "markdown.md"), `--- Page 1 ---\n\n${pageMd}\n`, "utf8");
			await fs.writeFile(
				path.join(req.stagingDir, "pages.json"),
				JSON.stringify({
					pageCount: 1,
					pages: [{ page: 1, markdown: pageMd, textLength: pageMd.length, imageCount: 0, mathDensity: 0, images: [] }],
				}),
				"utf8",
			);
			return { ok: true, backend: "local", tier: req.tier, pageCount: 1, imageFiles: [] };
		};

		// First parse: clean directory
		const p1Std = await prepareMineruDocument(paper1, { enabled: true, tier: "standard" }, { executor: exec });
		assert.ok(p1Std.ok);
		assert.equal(path.basename(p1Std.cacheDir), "Shared Paper Title");
		assert.equal(path.basename(p1Std.markdownPath), "Shared Paper Title.md");

		// Same content, different tier -> "Shared Paper Title (advanced)", inner md still "Shared Paper Title.md"
		const p1Adv = await prepareMineruDocument(paper1, { enabled: true, tier: "advanced" }, { executor: exec });
		assert.ok(p1Adv.ok);
		assert.equal(path.basename(p1Adv.cacheDir), "Shared Paper Title (advanced)");
		assert.equal(path.basename(p1Adv.markdownPath), "Shared Paper Title.md");

		// Different content, same title -> "Shared Paper Title (<6-char sha256>)", inner md still "Shared Paper Title.md"
		const p2Std = await prepareMineruDocument(paper2, { enabled: true, tier: "standard" }, { executor: exec });
		assert.ok(p2Std.ok);
		assert.equal(path.basename(p2Std.cacheDir), `Shared Paper Title (${p2Std.meta.sha256.slice(0, 6)})`);
		assert.equal(path.basename(p2Std.markdownPath), "Shared Paper Title.md");

		// Force re-parse on p1Adv refreshes in-place without creating another directory
		const dirsBefore = await fs.readdir(PATHS.mineruCache);
		const p1AdvForced = await prepareMineruDocument(
			paper1,
			{ enabled: true, tier: "advanced" },
			{ executor: exec, force: true },
		);
		assert.ok(p1AdvForced.ok);
		assert.equal(p1AdvForced.cacheDir, p1Adv.cacheDir);
		const dirsAfter = await fs.readdir(PATHS.mineruCache);
		assert.deepEqual(dirsAfter.sort(), dirsBefore.sort());
	});

	it("self-heals manually renamed archive dirs and upgrades legacy hash dirs on force re-parse", async () => {
		const renamedPdf = path.join(home, "allowed", "manual-rename.pdf");
		await fs.writeFile(renamedPdf, "%PDF-1.4 manual-rename");
		const exec: MineruBridgeExecutor = async (req) => {
			const pageMd = "# Renamed Archive Paper\n\nContent.";
			await fs.writeFile(path.join(req.stagingDir, "markdown.md"), `--- Page 1 ---\n\n${pageMd}\n`, "utf8");
			await fs.writeFile(
				path.join(req.stagingDir, "pages.json"),
				JSON.stringify({
					pageCount: 1,
					pages: [{ page: 1, markdown: pageMd, textLength: pageMd.length, imageCount: 0, mathDensity: 0, images: [] }],
				}),
				"utf8",
			);
			return { ok: true, backend: "local", tier: req.tier, pageCount: 1, imageFiles: [] };
		};

		const initial = await prepareMineruDocument(renamedPdf, { enabled: true, tier: "standard" }, { executor: exec });
		assert.ok(initial.ok);
		const manuallyRenamedDir = path.join(PATHS.mineruCache, "User Custom Folder Name");
		await fs.rename(initial.cacheDir, manuallyRenamedDir);

		// Self-healing scan finds the renamed directory by cacheKey
		const inspected = await inspectMineruPathCache(renamedPdf, { enabled: true, tier: "standard" });
		assert.equal(inspected.status, "cached");
		const hit = await prepareMineruDocument(renamedPdf, { enabled: true, tier: "standard" }, { executor: exec });
		assert.ok(hit.ok);
		assert.equal(hit.hit, true);
		assert.equal(hit.cacheDir, manuallyRenamedDir);

		// Legacy <sha256>_<tier> directory: normal hit reuses it with zero modification; force upgrades & removes legacy dir
		const legacyPdf = path.join(home, "allowed", "legacy-paper.pdf");
		await fs.writeFile(legacyPdf, "%PDF-1.4 legacy-content");
		const { createHash } = await import("node:crypto");
		const legacySha = createHash("sha256").update("%PDF-1.4 legacy-content").digest("hex");
		const legacyKey = `${legacySha}_standard`;
		const legacyDir = path.join(PATHS.mineruCache, legacyKey);
		await fs.mkdir(legacyDir, { recursive: true });
		await fs.writeFile(path.join(legacyDir, "markdown.md"), "--- Page 1 ---\n\n# Legacy Upgraded Title\n", "utf8");
		await fs.writeFile(
			path.join(legacyDir, "pages.json"),
			JSON.stringify({
				pageCount: 1,
				pages: [{ page: 1, markdown: "# Legacy Upgraded Title\n", textLength: 23, imageCount: 0, mathDensity: 0, images: [] }],
			}),
			"utf8",
		);
		await fs.writeFile(
			path.join(legacyDir, "meta.json"),
			JSON.stringify({
				version: 1,
				sha256: legacySha,
				tier: "standard",
				parser: "mineru",
				backend: "local",
				pageCount: 1,
				sourcePaths: [legacyPdf],
				imageFiles: [],
				createdAt: "2026-01-01T00:00:00Z",
				updatedAt: "2026-01-01T00:00:00Z",
			}),
			"utf8",
		);

		const legacyHit = await prepareMineruDocument(legacyPdf, { enabled: true, tier: "standard" }, { executor: exec });
		assert.ok(legacyHit.ok);
		assert.equal(legacyHit.hit, true);
		assert.equal(legacyHit.cacheDir, legacyDir);
		assert.equal(path.basename(legacyHit.markdownPath), "markdown.md");

		const upgraded = await prepareMineruDocument(
			legacyPdf,
			{ enabled: true, tier: "standard" },
			{
				executor: async (req) => {
					const pageMd = "# Legacy Upgraded Title\n\nFresh.";
					await fs.writeFile(path.join(req.stagingDir, "markdown.md"), `--- Page 1 ---\n\n${pageMd}\n`, "utf8");
					await fs.writeFile(
						path.join(req.stagingDir, "pages.json"),
						JSON.stringify({
							pageCount: 1,
							pages: [{ page: 1, markdown: pageMd, textLength: pageMd.length, imageCount: 0, mathDensity: 0, images: [] }],
						}),
						"utf8",
					);
					return { ok: true, backend: "local", tier: req.tier, pageCount: 1, imageFiles: [] };
				},
				force: true,
			},
		);
		assert.ok(upgraded.ok);
		assert.equal(upgraded.hit, false);
		assert.equal(path.basename(upgraded.cacheDir), "Legacy Upgraded Title");
		assert.equal(path.basename(upgraded.markdownPath), "Legacy Upgraded Title.md");
		await assert.rejects(() => fs.stat(legacyDir));
	});

	it("archives original source file as <title>.<ext> with origin metadata and keeps independent copies across tiers", async () => {
		const srcPdf = path.join(home, "allowed", "1706.03762.pdf");
		const srcBytes = Buffer.from("%PDF-1.4\nattention-is-all-you-need-bytes\n");
		await fs.writeFile(srcPdf, srcBytes);
		const exec: MineruBridgeExecutor = async (req) => {
			const pageMd = "# Attention Is All You Need\n\nBody.";
			await fs.writeFile(path.join(req.stagingDir, "markdown.md"), `--- Page 1 ---\n\n${pageMd}\n`, "utf8");
			await fs.writeFile(
				path.join(req.stagingDir, "pages.json"),
				JSON.stringify({
					pageCount: 1,
					pages: [{ page: 1, markdown: pageMd, textLength: pageMd.length, imageCount: 0, mathDensity: 0, images: [] }],
				}),
				"utf8",
			);
			return { ok: true, backend: "local", tier: req.tier, pageCount: 1, imageFiles: [] };
		};

		const std = await prepareMineruDocument(srcPdf, { enabled: true, tier: "standard" }, { executor: exec });
		assert.ok(std.ok);
		assert.equal(std.meta.originalFile, "Attention Is All You Need.pdf");
		assert.equal(std.meta.origin, "local");
		assert.equal(std.originalPath, path.join(std.cacheDir, "Attention Is All You Need.pdf"));
		assert.deepEqual(await fs.readFile(std.originalPath!), srcBytes);

		const adv = await prepareMineruDocument(srcPdf, { enabled: true, tier: "advanced" }, { executor: exec });
		assert.ok(adv.ok);
		assert.equal(adv.meta.originalFile, "Attention Is All You Need.pdf");
		assert.equal(adv.originalPath, path.join(adv.cacheDir, "Attention Is All You Need.pdf"));
		assert.notEqual(adv.cacheDir, std.cacheDir);
		assert.deepEqual(await fs.readFile(adv.originalPath!), srcBytes);

		const entries = await listMineruCacheEntries();
		const stdEntry = entries.find((e) => e.cacheKey === std.cacheKey);
		assert.equal(stdEntry?.originalFile, "Attention Is All You Need.pdf");
		assert.equal(stdEntry?.hasOriginal, true);
		assert.equal(stdEntry?.origin, "local");

		// Deleting one tier does not affect the other tier's archived original
		assert.equal(await deleteMineruCacheEntry(std.cacheKey), true);
		assert.deepEqual(await fs.readFile(adv.originalPath!), srcBytes);
	});
});

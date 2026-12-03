import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, it } from "node:test";
import { spawnMineruBridge } from "../src/agent/subagents/mineru.ts";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "lh-layout-bridge-"));
after(() => fs.rm(root, { recursive: true, force: true }));

it("local bridge exports normalized reading blocks, children, continuation and real page dimensions", async () => {
	const sourcePath = path.join(root, "paper.pdf");
	await fs.writeFile(sourcePath, "%PDF fixture");
	const stagingDir = path.join(root, "local");
	const result = await spawnMineruBridge({ sourcePath, stagingDir, tier: "standard", preferServer: false, autoStartServer: false }, {
		pythonPath: process.env.PYTHON || "python",
		scriptPath: path.resolve("tests/fixtures/mineru-layout-fixture.py"),
	});
	assert.equal(result.ok, true, JSON.stringify(result));
	const index = JSON.parse(await fs.readFile(path.join(stagingDir, "blocks.json"), "utf8"));
	assert.deepEqual(index.pages, [{ page: 1, width: 600, height: 800 }]);
	assert.deepEqual(index.blocks.map((b: { blockType: string }) => b.blockType), ["heading", "paragraph", "paragraph", "equation", "table", "image"]);
	assert.deepEqual(index.blocks[1].bbox, [0.1, 0.7, 0.45, 0.8]);
	assert.equal(index.blocks[2].continuesPrev, true);
	assert.equal(index.blocks[5].children[1].blockType, "caption");
	assert.deepEqual(index.blocks[5].images, ["images/figure.png"]);
	const pages = JSON.parse(await fs.readFile(path.join(stagingDir, "pages.json"), "utf8"));
	assert.equal(pages.pages[0].markdown.includes("Journal"), false);
});

it("doclib uses cached MiddleJson through the same export pipeline", async () => {
	const sourcePath = path.join(root, "cached.pdf");
	await fs.writeFile(sourcePath, "%PDF fixture");
	const stagingDir = path.join(root, "doclib");
	const result = await spawnMineruBridge({ sourcePath, stagingDir, tier: "standard", preferServer: true, autoStartServer: false }, {
		pythonPath: process.env.PYTHON || "python", scriptPath: path.resolve("tests/fixtures/mineru-layout-fixture.py"),
	});
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.equal(result.ok && result.backend, "doclib");
	const index = JSON.parse(await fs.readFile(path.join(stagingDir, "blocks.json"), "utf8"));
	assert.equal(index.blocks.length, 6);
	assert.equal(index.blocks[2].continuesPrev, true);
});

it("cache-only probe and materialization never parse, and preserve all archive text", async () => {
	const sourcePath = path.join(root, "upgrade.pdf");
	const stagingDir = path.join(root, "upgrade");
	await fs.mkdir(path.join(stagingDir, "images"), { recursive: true });
	await fs.writeFile(sourcePath, "%PDF upgrade fixture");
	await fs.writeFile(path.join(stagingDir, "images/figure.png"), "fixture");
	const originalPages = JSON.stringify({ pages: [{ page: 1, markdown: "Historical paragraph", images: ["images/figure.png"] }] });
	await fs.writeFile(path.join(stagingDir, "pages.json"), originalPages);
	const request = { sourcePath, stagingDir, tier: "standard" as const, preferServer: false, autoStartServer: false,
		sha256: createHash("sha256").update("%PDF upgrade fixture").digest("hex"), expectedPageCount: 1 };
	const context = { pythonPath: process.env.PYTHON || "python", scriptPath: path.resolve("tests/fixtures/mineru-layout-fixture.py") };
	const probe = await spawnMineruBridge({ ...request, mode: "probe-layout" }, context);
	assert.equal(probe.ok && probe.layoutAvailable, true, JSON.stringify(probe));
	assert.equal(await fs.stat(path.join(stagingDir, "blocks.json")).then(() => true, () => false), false);
	const result = await spawnMineruBridge({ ...request, mode: "materialize-layout" }, context);
	assert.equal(result.ok && result.layoutAvailable, true, JSON.stringify(result));
	assert.equal(await fs.readFile(path.join(stagingDir, "pages.json"), "utf8"), originalPages);
	assert.equal(JSON.parse(await fs.readFile(path.join(stagingDir, "blocks.json"), "utf8")).blocks.length, 6);
});

it("cache-only materialization preserves distinct archived images on the same page", async () => {
	const sourcePath = path.join(root, "multi-image.pdf");
	const stagingDir = path.join(root, "multi-image");
	const source = "%PDF multiple image fixture";
	await fs.mkdir(path.join(stagingDir, "images"), { recursive: true });
	await fs.writeFile(sourcePath, source);
	for (const image of ["first.png", "second.png"]) await fs.writeFile(path.join(stagingDir, "images", image), "fixture");
	const originalPages = JSON.stringify({ pages: [{ page: 1, markdown: "Historical image captions", images: ["images/first.png", "images/second.png"] }] });
	await fs.writeFile(path.join(stagingDir, "pages.json"), originalPages);
	const result = await spawnMineruBridge({ sourcePath, stagingDir, tier: "standard", preferServer: false, autoStartServer: false,
		mode: "materialize-layout", expectedPageCount: 1, sha256: createHash("sha256").update(source).digest("hex") }, {
		pythonPath: process.env.PYTHON || "python", scriptPath: path.resolve("tests/fixtures/mineru-layout-fixture.py"),
	});
	assert.equal(result.ok && result.layoutAvailable, true, JSON.stringify(result));
	const index = JSON.parse(await fs.readFile(path.join(stagingDir, "blocks.json"), "utf8"));
	assert.deepEqual(index.blocks.filter((block: { blockType: string }) => block.blockType === "image").map((block: { images: string[] }) => block.images), [
		["images/first.png"], ["images/second.png"],
	]);
	assert.equal(await fs.readFile(path.join(stagingDir, "pages.json"), "utf8"), originalPages);
});

it("unavailable or incomplete doclib caches degrade without parsing or publishing an index", async () => {
	for (const [name, expectedPageCount] of [["missing", 1], ["partial", 2]] as const) {
		const sourcePath = path.join(root, `${name}.pdf`);
		const stagingDir = path.join(root, name);
		await fs.mkdir(stagingDir);
		const bytes = `%PDF ${name}`;
		await fs.writeFile(sourcePath, bytes);
		const result = await spawnMineruBridge({ sourcePath, stagingDir, tier: "standard", preferServer: false, autoStartServer: false,
			mode: "materialize-layout", expectedPageCount, sha256: createHash("sha256").update(bytes).digest("hex") }, {
			pythonPath: process.env.PYTHON || "python", scriptPath: path.resolve("tests/fixtures/mineru-layout-fixture.py"),
		});
		assert.equal(result.ok && result.layoutAvailable, false, JSON.stringify(result));
		assert.equal(await fs.stat(path.join(stagingDir, "blocks.json")).then(() => true, () => false), false);
	}
	const sourcePath = path.join(root, "missing-normal.pdf");
	await fs.writeFile(sourcePath, "%PDF missing");
	const stagingDir = path.join(root, "missing-normal");
	const result = await spawnMineruBridge({ sourcePath, stagingDir, tier: "standard", preferServer: true, autoStartServer: false }, {
		pythonPath: process.env.PYTHON || "python", scriptPath: path.resolve("tests/fixtures/mineru-layout-fixture.py"),
	});
	assert.equal(result.ok && result.backend, "doclib");
	assert.equal(JSON.parse(await fs.readFile(path.join(stagingDir, "pages.json"), "utf8")).pages[0].markdown, "Legacy fallback text");
	assert.equal(await fs.stat(path.join(stagingDir, "blocks.json")).then(() => true, () => false), false);
});

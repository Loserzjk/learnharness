/**
 * Backend seam tests for GET /api/chats/[id]/paper/asset (Ticket 02).
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-paper-workbench-asset-"));
process.env.LH_DATA_DIR = tempDataDir;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const { PATHS } = await import("../config.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { GET: getPaperAsset } = await import("../app/api/chats/[id]/paper/asset/route.ts");

const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);
const JPG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

function seedArchiveWithImages() {
	const hash = crypto.createHash("sha256").update(`asset-test-${Math.random()}`).digest("hex");
	const cacheKey = `${hash}_standard`;
	const dir = path.join(PATHS.mineruCache, cacheKey);
	const imagesDir = path.join(dir, "images");
	fs.mkdirSync(imagesDir, { recursive: true });
	const markdownPath = path.join(dir, "markdown.md");
	fs.writeFileSync(markdownPath, "# Paper\n\n![](images/fig1.png)\n", "utf8");
	const pagesJsonPath = path.join(dir, "pages.json");
	fs.writeFileSync(pagesJsonPath, JSON.stringify({ pages: [{ page: 1, markdown: "# Paper\n\n![](images/fig1.png)\n", images: [] }] }), "utf8");
	fs.writeFileSync(path.join(imagesDir, "fig1.png"), PNG_1X1);
	fs.writeFileSync(path.join(imagesDir, "fig2.jpg"), JPG_BYTES);
	fs.writeFileSync(path.join(dir, "secret.txt"), "do-not-read", "utf8");
	fs.writeFileSync(
		path.join(dir, "meta.json"),
		JSON.stringify({
			version: 1,
			sha256: hash,
			cacheKey,
			tier: "standard",
			parser: "mineru",
			title: "Asset Test Paper",
			language: "en",
			pageCount: 1,
			sourcePaths: [],
			imageFiles: ["fig1.png", "fig2.jpg"],
			markdownFile: "markdown.md",
		}),
		"utf8",
	);
	return { cacheKey, dir, imagesDir, markdownPath, pagesJsonPath };
}

after(() => {
	fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe("GET /api/chats/[id]/paper/asset", () => {
	it("returns 404 for unknown chat and 409 for non-paper or non-ready paper sessions", async () => {
		const missingRes = await getPaperAsset(
			new Request("http://localhost/api/chats/missing/paper/asset?kind=image&path=images/fig1.png"),
			{ params: Promise.resolve({ id: "missing" }) },
		);
		assert.equal(missingRes.status, 404);

		const teachChat = await chatStore.createChat("Teach Chat");
		const teachRes = await getPaperAsset(
			new Request(`http://localhost/api/chats/${teachChat.id}/paper/asset?kind=image&path=images/fig1.png`),
			{ params: Promise.resolve({ id: teachChat.id }) },
		);
		assert.equal(teachRes.status, 409);

		const parsingChat = await chatStore.createChat("Parsing Paper", "paper", {
			source: { kind: "pdf", sourcePath: "/tmp/a.pdf", label: "a.pdf" },
			status: "parsing",
		});
		const parsingRes = await getPaperAsset(
			new Request(`http://localhost/api/chats/${parsingChat.id}/paper/asset?kind=image&path=images/fig1.png`),
			{ params: Promise.resolve({ id: parsingChat.id }) },
		);
		assert.equal(parsingRes.status, 409);
	});

	it("serves valid archive images with proper MIME types and rejects traversal or non-image paths", async () => {
		const archive = seedArchiveWithImages();
		const outsideFile = path.join(tempDataDir, "outside.png");
		fs.writeFileSync(outsideFile, PNG_1X1);

		const chat = await chatStore.createChat("Asset Paper", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "Asset Paper" },
			status: "ready",
			artifacts: {
				markdownPath: archive.markdownPath,
				pagesJsonPath: archive.pagesJsonPath,
				imagesDir: archive.imagesDir,
				cacheKey: archive.cacheKey,
				pageCount: 1,
				title: "Asset Test Paper",
			},
		});

		const pngRes = await getPaperAsset(
			new Request(`http://localhost/api/chats/${chat.id}/paper/asset?kind=image&path=${encodeURIComponent("images/fig1.png")}`),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(pngRes.status, 200);
		assert.equal(pngRes.headers.get("content-type"), "image/png");
		assert.deepEqual(Buffer.from(await pngRes.arrayBuffer()), PNG_1X1);

		const jpgRes = await getPaperAsset(
			new Request(`http://localhost/api/chats/${chat.id}/paper/asset?kind=image&path=${encodeURIComponent("fig2.jpg")}`),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(jpgRes.status, 200);
		assert.equal(jpgRes.headers.get("content-type"), "image/jpeg");
		assert.deepEqual(Buffer.from(await jpgRes.arrayBuffer()), JPG_BYTES);

		// Reject path traversal & outside paths & non-image files & invalid kind
		for (const badUrl of [
			`http://localhost/api/chats/${chat.id}/paper/asset?kind=image&path=${encodeURIComponent("../outside.png")}`,
			`http://localhost/api/chats/${chat.id}/paper/asset?kind=image&path=${encodeURIComponent("images/../../outside.png")}`,
			`http://localhost/api/chats/${chat.id}/paper/asset?kind=image&path=${encodeURIComponent(outsideFile)}`,
			`http://localhost/api/chats/${chat.id}/paper/asset?kind=image&path=${encodeURIComponent("secret.txt")}`,
			`http://localhost/api/chats/${chat.id}/paper/asset?kind=image&path=${encodeURIComponent("meta.json")}`,
			`http://localhost/api/chats/${chat.id}/paper/asset?kind=other&path=${encodeURIComponent("images/fig1.png")}`,
			`http://localhost/api/chats/${chat.id}/paper/asset?kind=image`,
		]) {
			const res = await getPaperAsset(new Request(badUrl), { params: Promise.resolve({ id: chat.id }) });
			assert.ok(res.status === 400 || res.status === 403 || res.status === 404, `Expected rejection for ${badUrl}, got ${res.status}`);
		}
	});
});

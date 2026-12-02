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
			imageFiles: ["images/fig1.png", "images/fig2.jpg"],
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

	it("serves archived original PDF first, falls back to authorized pdfPath, enforces security, and returns 404 when unbound", async () => {
		const archive = seedArchiveWithImages();
		const archivedPdfBytes = Buffer.from("%PDF-1.4\n%archived-original\n", "utf8");
		const fallbackPdfBytes = Buffer.from("%PDF-1.4\n%fallback-source\n", "utf8");
		const archivedPdfPath = path.join(archive.dir, "original.pdf");
		const fallbackPdfPath = path.join(tempDataDir, "source-paper.pdf");
		fs.writeFileSync(archivedPdfPath, archivedPdfBytes);
		fs.writeFileSync(fallbackPdfPath, fallbackPdfBytes);

		// Update meta.json to declare originalFile
		const metaPath = path.join(archive.dir, "meta.json");
		const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
		meta.originalFile = "original.pdf";
		meta.sourcePaths = [fallbackPdfPath];
		fs.writeFileSync(metaPath, JSON.stringify(meta), "utf8");

		// 1) Archived original PDF takes priority even if artifacts.pdfPath points to fallbackPdfPath
		const chatWithArchived = await chatStore.createChat("Archived PDF Paper", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "Archived PDF Paper" },
			status: "ready",
			artifacts: {
				markdownPath: archive.markdownPath,
				pagesJsonPath: archive.pagesJsonPath,
				imagesDir: archive.imagesDir,
				pdfPath: fallbackPdfPath,
				cacheKey: archive.cacheKey,
				pageCount: 1,
			},
		});
		const archivedRes = await getPaperAsset(
			new Request(`http://localhost/api/chats/${chatWithArchived.id}/paper/asset?kind=pdf&path=${encodeURIComponent(fallbackPdfPath)}`),
			{ params: Promise.resolve({ id: chatWithArchived.id }) },
		);
		assert.equal(archivedRes.status, 200);
		assert.equal(archivedRes.headers.get("content-type"), "application/pdf");
		assert.deepEqual(Buffer.from(await archivedRes.arrayBuffer()), archivedPdfBytes);

		// 2) Fallback to authorized pdfPath when archive lacks originalFile (older hash archive)
		const legacyArchive = seedArchiveWithImages();
		const legacyChat = await chatStore.createChat("Legacy PDF Paper", "paper", {
			source: { kind: "mineru-cache", cacheKey: legacyArchive.cacheKey, label: "Legacy PDF Paper" },
			status: "ready",
			artifacts: {
				markdownPath: legacyArchive.markdownPath,
				pagesJsonPath: legacyArchive.pagesJsonPath,
				imagesDir: legacyArchive.imagesDir,
				pdfPath: fallbackPdfPath,
				cacheKey: legacyArchive.cacheKey,
				pageCount: 1,
			},
		});
		const fallbackRes = await getPaperAsset(
			new Request(`http://localhost/api/chats/${legacyChat.id}/paper/asset?kind=pdf`),
			{ params: Promise.resolve({ id: legacyChat.id }) },
		);
		assert.equal(fallbackRes.status, 200);
		assert.equal(fallbackRes.headers.get("content-type"), "application/pdf");
		assert.deepEqual(Buffer.from(await fallbackRes.arrayBuffer()), fallbackPdfBytes);

		// 3) Security boundary: reject sensitive/non-PDF pdfPath
		const secretFile = path.join(tempDataDir, ".env.secret");
		fs.writeFileSync(secretFile, "SECRET=123", "utf8");
		const blockedChat = await chatStore.createChat("Blocked PDF Paper", "paper", {
			source: { kind: "mineru-md", sourcePath: archive.markdownPath, label: "Blocked" },
			status: "ready",
			artifacts: {
				markdownPath: archive.markdownPath,
				pdfPath: secretFile,
				pageCount: 1,
			},
		});
		const blockedRes = await getPaperAsset(
			new Request(`http://localhost/api/chats/${blockedChat.id}/paper/asset?kind=pdf`),
			{ params: Promise.resolve({ id: blockedChat.id }) },
		);
		assert.equal(blockedRes.status, 403);

		// 4) Clear 404 when session has no PDF bound (e.g., external Markdown only)
		const mdOnlyChat = await chatStore.createChat("Markdown Only Paper", "paper", {
			source: { kind: "mineru-md", sourcePath: archive.markdownPath, label: "MD Only" },
			status: "ready",
			artifacts: {
				markdownPath: archive.markdownPath,
				pageCount: 1,
			},
		});
		const noPdfRes = await getPaperAsset(
			new Request(`http://localhost/api/chats/${mdOnlyChat.id}/paper/asset?kind=pdf`),
			{ params: Promise.resolve({ id: mdOnlyChat.id }) },
		);
		assert.equal(noPdfRes.status, 404);
	});
});

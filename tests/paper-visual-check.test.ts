/**
 * Paper original PDF page visual check tests (Ticket 03):
 * Exercises paper_render_page gating (bound pdfPath + model vision capability),
 * getHeadless().renderPdfPages via headlessOverride, image scaling, and bounds checks.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import type { HeadlessApi } from "../src/agent/subagents/headless.ts";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-paper-visual-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const { PATHS } = await import("../config.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { createPaperAgent } = await import("../src/agent/teacher-agent.ts");
const { headlessOverride } = await import("../src/agent/subagents/headless.ts");

const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

function seedCache(sha: string, withPdf: boolean) {
	const cacheKey = `${sha}_standard`;
	const cacheDir = path.join(PATHS.mineruCache, cacheKey);
	const imagesDir = path.join(cacheDir, "images");
	fs.mkdirSync(imagesDir, { recursive: true });
	const md = "# Visual Check Paper\n\n## 1 Intro\n\nText.";
	fs.writeFileSync(path.join(cacheDir, "markdown.md"), md, "utf8");
	fs.writeFileSync(
		path.join(cacheDir, "pages.json"),
		JSON.stringify({
			pageCount: 2,
			pages: [
				{ page: 1, markdown: "# Visual Check Paper", images: [] },
				{ page: 2, markdown: "## 1 Intro\n\nText.", images: [] },
			],
		}),
		"utf8",
	);
	let pdfPath: string | undefined;
	if (withPdf) {
		pdfPath = path.join(TMP_DATA, `${sha.slice(0, 8)}.pdf`);
		fs.writeFileSync(pdfPath, "%PDF-1.4\n%fake\n");
	}
	return {
		cacheKey,
		markdownPath: path.join(cacheDir, "markdown.md"),
		pagesJsonPath: path.join(cacheDir, "pages.json"),
		imagesDir,
		pdfPath,
	};
}

function makeEngine(supportsVision: boolean) {
	const faux = createFauxCore({});
	faux.setResponses([async () => fauxAssistantMessage([fauxText("ok")])]);
	const baseModel = faux.getModel();
	const model = {
		...baseModel,
		input: (supportsVision ? ["text", "image"] : ["text"]) as ("text" | "image")[],
		...(supportsVision ? { inputLimits: { images: { resize: { maxWidth: 1024, maxHeight: 1024, maxBytes: 1_000_000 } } } } : {}),
	};
	return { model, streamFn: faux.streamSimple };
}

after(() => {
	headlessOverride.current = undefined;
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

describe("paper_render_page visual check tool (Ticket 03)", () => {
	it("is exposed ONLY when source PDF is bound AND current model supports vision", () => {
		const withPdf = seedCache("e".repeat(64), true);
		const withoutPdf = seedCache("f".repeat(64), false);

		const chatWithPdf = chatStore.createChat("With PDF", "paper", {
			source: { kind: "mineru-cache", cacheKey: withPdf.cacheKey, label: "a.pdf" },
			status: "ready",
			artifacts: { ...withPdf, pageCount: 2, tier: "standard", cacheKey: withPdf.cacheKey },
		});
		const chatWithoutPdf = chatStore.createChat("Without PDF", "paper", {
			source: { kind: "mineru-dir", sourcePath: path.dirname(withoutPdf.markdownPath), label: "ext" },
			status: "ready",
			artifacts: {
				markdownPath: withoutPdf.markdownPath,
				pagesJsonPath: withoutPdf.pagesJsonPath,
				imagesDir: withoutPdf.imagesDir,
				pageCount: 2,
			},
		});

		const dummyCtx = (chatId: string) => ({
			chatId,
			chatStore,
			jobStore: { list: () => [], get: () => null, create: () => { throw new Error("unused"); }, update: () => {}, delete: () => false } as never,
			spawn: () => {},
		});

		const visionWithPdf = createPaperAgent(dummyCtx(chatWithPdf.id), { engine: makeEngine(true) });
		assert.ok(visionWithPdf.state.tools.some((t) => t.name === "paper_render_page"), "exposed when PDF bound + vision model");

		const textWithPdf = createPaperAgent(dummyCtx(chatWithPdf.id), { engine: makeEngine(false) });
		assert.equal(textWithPdf.state.tools.some((t) => t.name === "paper_render_page"), false, "hidden when model has no vision");

		const visionWithoutPdf = createPaperAgent(dummyCtx(chatWithoutPdf.id), { engine: makeEngine(true) });
		assert.equal(visionWithoutPdf.state.tools.some((t) => t.name === "paper_render_page"), false, "hidden when no source PDF is bound");
	});

	it("renders requested PDF pages via getHeadless().renderPdfPages and returns scaled images", async () => {
		const seeded = seedCache("1".repeat(64), true);
		const chat = chatStore.createChat("Render Test", "paper", {
			source: { kind: "mineru-cache", cacheKey: seeded.cacheKey, label: "r.pdf" },
			status: "ready",
			artifacts: { ...seeded, pageCount: 2, tier: "standard", cacheKey: seeded.cacheKey },
		});

		const calls: Array<{ pdfPath: string; pages: number[]; dpi?: number }> = [];
		const fakeHeadless: HeadlessApi = {
			available: () => true,
			unavailableReason: () => null,
			runDemo: async () => { throw new Error("unused"); },
			renderSvg: async () => { throw new Error("unused"); },
			renderPdfPages: async (pdfPath, pages, opts) => {
				calls.push({ pdfPath, pages, dpi: opts?.dpi });
				return pages.map((page) => ({ page, png: PNG_1X1 }));
			},
		};
		headlessOverride.current = fakeHeadless;

		const agent = createPaperAgent(
			{
				chatId: chat.id,
				chatStore,
				jobStore: { list: () => [], get: () => null, create: () => { throw new Error("unused"); }, update: () => {}, delete: () => false } as never,
				spawn: () => {},
			},
			{ engine: makeEngine(true) },
		);
		const renderTool = agent.state.tools.find((t) => t.name === "paper_render_page")!;
		assert.ok(renderTool);

		const res = await renderTool.execute("tc_render_1", { pages: [2], dpi: 180 });
		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0]?.pages, [2]);
		assert.equal(calls[0]?.dpi, 180);
		assert.ok(res.content.some((c) => c.type === "image"), "should attach rendered page image");
		const details = res.details as { pages: number[]; dpi: number; imageCount: number };
		assert.deepEqual(details.pages, [2]);
		assert.equal(details.dpi, 180);
		assert.equal(details.imageCount, 1);

		// Out-of-bounds page number returns retryable error
		const bad = await renderTool.execute("tc_render_bad", { pages: [5] });
		assert.equal((bad as { isError?: boolean }).isError, true);
	});

	it("prefers archived original over external sourcePaths and renders uploaded or deleted-external PDFs", async () => {
		const { prepareMineruDocument, mineruRunnerOverride } = await import("../src/agent/subagents/mineru.ts");
		const { resolvePaperCreation } = await import("../src/server/paper.ts");

		mineruRunnerOverride.current = async (req) => {
			const pageMd = "# Archived Visual Paper\n\nBody.";
			fs.writeFileSync(path.join(req.stagingDir, "markdown.md"), `--- Page 1 ---\n\n${pageMd}\n`, "utf8");
			fs.writeFileSync(
				path.join(req.stagingDir, "pages.json"),
				JSON.stringify({
					pageCount: 1,
					pages: [{ page: 1, markdown: pageMd, textLength: pageMd.length, imageCount: 0, mathDensity: 0, images: [] }],
				}),
				"utf8",
			);
			return { ok: true, backend: "local", tier: req.tier, pageCount: 1, imageFiles: [] };
		};

		try {
			// Case 1: Local PDF deleted after parsing — resolvePaperCreation binds archived original
			const extPdf = path.join(TMP_DATA, "external-deleted.pdf");
			fs.writeFileSync(extPdf, "%PDF-1.4\n%deleted-external\n");
			const localPrep = await prepareMineruDocument(extPdf, { enabled: true, tier: "standard" });
			assert.ok(localPrep.ok);
			fs.rmSync(extPdf);

			const localCreation = await resolvePaperCreation({ cacheKey: localPrep.cacheKey });
			assert.equal(localCreation.ok, true);
			if (!localCreation.ok) return;
			assert.equal(localCreation.paper.artifacts?.pdfPath, localPrep.originalPath);

			// Case 2: Browser upload (no sourcePaths) — resolvePaperCreation binds archived original & paper_render_page works
			const uploadTmp = path.join(TMP_DATA, "upload-temp.pdf");
			fs.writeFileSync(uploadTmp, "%PDF-1.4\n%uploaded-only\n");
			const uploadPrep = await prepareMineruDocument(
				uploadTmp,
				{ enabled: true, tier: "standard" },
				{ recordSourcePath: false, origin: "upload", submittedName: "uploaded-paper.pdf" },
			);
			assert.ok(uploadPrep.ok);
			fs.rmSync(uploadTmp);

			const uploadCreation = await resolvePaperCreation({ cacheKey: uploadPrep.cacheKey });
			assert.equal(uploadCreation.ok, true);
			if (!uploadCreation.ok) return;
			assert.equal(uploadCreation.paper.artifacts?.pdfPath, uploadPrep.originalPath);

			const chat = chatStore.createChat("Uploaded Visual", "paper", uploadCreation.paper);
			const calls: string[] = [];
			headlessOverride.current = {
				available: () => true,
				unavailableReason: () => null,
				runDemo: async () => { throw new Error("unused"); },
				renderSvg: async () => { throw new Error("unused"); },
				renderPdfPages: async (pdfPath, pages) => {
					calls.push(pdfPath);
					return pages.map((page) => ({ page, png: PNG_1X1 }));
				},
			};
			const agent = createPaperAgent(
				{
					chatId: chat.id,
					chatStore,
					jobStore: { list: () => [], get: () => null, create: () => { throw new Error("unused"); }, update: () => {}, delete: () => false } as never,
					spawn: () => {},
				},
				{ engine: makeEngine(true) },
			);
			const renderTool = agent.state.tools.find((t) => t.name === "paper_render_page");
			assert.ok(renderTool, "paper_render_page should be exposed for uploaded archive with archived original");
			const res = await renderTool.execute("tc_upload_render", { pages: [1] });
			assert.notEqual((res as { isError?: boolean }).isError, true);
			assert.equal(calls.length, 1);
			assert.equal(fs.realpathSync(calls[0]!), fs.realpathSync(uploadPrep.originalPath!));
		} finally {
			mineruRunnerOverride.current = undefined;
		}
	});
});

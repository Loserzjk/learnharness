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
});

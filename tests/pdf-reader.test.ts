/**
 * The pdf-reader sub-agent (sources v0) — the hand-rolled loop on a faux
 * engine: triage→extract→brief flow, the unread-finish doctrine gate, the
 * render path via the headless fake, and the unreadable-source failure.
 * The pdfjs layer itself is covered by pdf-ops.test.ts against the fixture.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import { runPdfReaderAgent } from "../src/agent/subagents/pdf-reader.ts";
import type { HeadlessApi } from "../src/agent/subagents/headless.ts";
import type { MineruBridgeExecutor } from "../src/agent/subagents/mineru.ts";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "sample-3page.pdf");

function fauxEngine(steps: FauxResponseStep[]): PiEngine {
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	faux.setResponses(steps);
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

const PNG_1PX = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
	0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
	0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
	0x42, 0x60, 0x82,
]);

function fakeHeadless(rendered: { pages: number[] } = { pages: [] }): HeadlessApi & { calls: string[]; paths: string[] } {
	const calls: string[] = [];
	const paths: string[] = [];
	return {
		calls,
		paths,
		available: () => true,
		unavailableReason: () => null,
		runDemo: async () => {
			throw new Error("unused");
		},
		renderSvg: async () => {
			throw new Error("unused");
		},
		renderPdfPages: async (pdfPath, pages) => {
			paths.push(pdfPath);
			calls.push(`render:${pages.join(",")}`);
			rendered.pages.push(...pages);
			return pages.map((page) => ({ page, png: PNG_1PX }));
		},
	};
}

describe("pdf-reader source paths", () => {
	let home: string;
	const relativePath = path.join("Course notes", "sample document.pdf");
	const originalHome = process.env.HOME;
	const originalUserProfile = process.env.USERPROFILE;

	before(() => {
		home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "lh-pdf-home-")));
		const target = path.join(home, relativePath);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.copyFileSync(FIXTURE, target);
		process.env.HOME = home;
		process.env.USERPROFILE = home;
	});

	after(() => {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		if (originalUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = originalUserProfile;
		fs.rmSync(home, { recursive: true, force: true });
	});

	for (const kind of ["absolute", "home-relative", "tilde"] as const) {
		it(`${kind} path reaches text tools and rendering as the same absolute path`, async () => {
			const absolutePath = path.join(home, relativePath);
			const inputPath = { absolute: absolutePath, "home-relative": relativePath, tilde: `~/${relativePath}` }[kind];
			assert.equal(os.homedir(), home);
			assert.notEqual(path.resolve(relativePath), absolutePath, "cwd is not the learner's home");
			const headless = fakeHeadless();
			const engine = fauxEngine([
				fauxAssistantMessage([fauxToolCall("pdf_info", {}, { id: "i1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("pdf_search", { query: "integral", literal: true }, { id: "s1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("pdf_extract", { pages: "2" }, { id: "e1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("pdf_render", { pages: "3" }, { id: "r1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("Read the requested document (p. 1, p. 2, p. 3).")]),
			]);
			let lastContext = "";
			const stream = engine.streamFn;
			engine.streamFn = (...args) => {
				lastContext = JSON.stringify(args[1]);
				return stream(...args);
			};
			const result = await runPdfReaderAgent(
				{ path: inputPath, question: "Read the document" },
				{ engine, headless },
			);
			assert.equal(result.path, absolutePath);
			assert.match(result.brief, /^Read the requested document/);
			assert.match(lastContext, /Pages: 3/, "metadata opened the home-anchored PDF");
			assert.deepEqual(result.pagesRead, [2, 3]);
			assert.deepEqual(result.pagesConsulted, [1, 2, 3], "search and extraction opened the home-anchored PDF");
			assert.deepEqual(headless.paths, [absolutePath]);
		});
	}

	it("a missing home-relative source fails before any model call", async () => {
		let modelCalls = 0;
		const engine = fauxEngine([]);
		engine.streamFn = () => {
			modelCalls++;
			throw new Error("the model must not be called");
		};
		const missing = path.join("Course notes", "missing.pdf");
		const result = await runPdfReaderAgent({ path: missing, question: "anything" }, { engine });
		assert.equal(result.path, path.join(home, missing));
		assert.match(result.brief, /^PDF failed:.*ENOENT/);
		assert.equal(modelCalls, 0);
		assert.deepEqual(result.pagesRead, []);
		assert.deepEqual(result.pagesConsulted, []);
	});
});

describe("pdf-reader loop (faux engine)", () => {
	it("continues past fourteen tool turns to the natural final brief", async () => {
		const engine = fauxEngine([
			fauxAssistantMessage([fauxToolCall("pdf_extract", { pages: "1" }, { id: "read" })], { stopReason: "toolUse" }),
			...Array.from({ length: 14 }, (_, index) => fauxAssistantMessage([
				fauxText(`Progress ${index}, not the final brief.`),
				fauxToolCall("pdf_info", {}, { id: `info_${index}` }),
			], { stopReason: "toolUse" })),
			fauxAssistantMessage("Final brief from page 1 (p. 1)."),
		]);
		let calls = 0;
		const result = await runPdfReaderAgent({ path: FIXTURE, question: "Read page one" }, { engine, onUsage: () => calls++ });
		assert.equal(result.brief, "Final brief from page 1 (p. 1).");
		assert.equal(calls, 16);
		assert.deepEqual(result.pagesRead, [1]);
		assert.deepEqual(result.pagesConsulted, [1]);
	});

	it("triage → extract → final brief: pagesConsulted tracks the extract", async () => {
		const engine = fauxEngine([
			fauxAssistantMessage([fauxToolCall("pdf_info", {}, { id: "i1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage(
				[fauxToolCall("pdf_extract", { pages: "1-2" }, { id: "e1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("The integral rule appears on page 1 (p. 1). Pages consulted: 1, 2")]),
		]);
		const result = await runPdfReaderAgent(
			{ path: FIXTURE, question: "what is the integral of x?" },
			{ engine },
		);
		assert.equal(result.path, FIXTURE);
		assert.match(result.brief, /integral rule/);
		assert.deepEqual(result.pagesRead, [1, 2], "extracted pages are read pages");
		assert.deepEqual(result.pagesConsulted, [1, 2]);
	});

	it("the unread-finish gate: a brief with zero consultation is bounced, not delivered", async () => {
		let nudged = false;
		const engine = fauxEngine([
			// first finish attempt with NOTHING read — the loop must inject the
			// nudge and keep going rather than deliver invention
			fauxAssistantMessage([fauxText("The answer is 42, trust me.")]),
			// after the nudge: consult, then brief honestly
			fauxAssistantMessage(
				[fauxToolCall("pdf_search", { query: "integral", literal: false }, { id: "s1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Found it on page 1 (p. 1): the integral of x dx.")]),
		]);
		const result = await runPdfReaderAgent(
			{ path: FIXTURE, question: "integral of x?" },
			{ engine, onActivity: (line) => void (line && (nudged ||= line.startsWith("pdf_search"))) },
		);
		assert.match(result.brief, /Found it on page 1/);
		assert.deepEqual(result.pagesRead, [], "search hits consult but do not read (the split)");
		assert.deepEqual(result.pagesConsulted, [1]);
		// and the gate lets it through: search hits ARE genuine consultation
		// the first (invention) answer must NOT be the delivered brief
		assert.notEqual(result.brief, "The answer is 42, trust me.");
	});

	it("the render path: images ride a user message after tool results; pages counted", async () => {
		const headless = fakeHeadless();
		const engine = fauxEngine([
			fauxAssistantMessage([fauxToolCall("pdf_render", { pages: "2-3", dpi: 150 }, { id: "r1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxText("The physics formula is visible on page 2 (p. 2).")]),
		]);
		const result = await runPdfReaderAgent(
			{ path: FIXTURE, question: "what is the force formula?" },
			{ engine, headless },
		);
		assert.deepEqual(result.pagesRead, [2, 3], "rendered pages are read pages");
		assert.deepEqual(result.pagesConsulted, [2, 3]);
		assert.deepEqual(headless.calls, ["render:2,3"]);
	});

	it("no Chrome: render calls degrade to an error note, text tools still work", async () => {
		const engine = fauxEngine([
			fauxAssistantMessage([fauxToolCall("pdf_render", { pages: "1", dpi: 150 }, { id: "r1" })], {
				stopReason: "toolUse",
			}),
			// the reader adapts after the error: extract instead, then brief
			fauxAssistantMessage([fauxToolCall("pdf_extract", { pages: "1" }, { id: "e1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxText("Extracted instead: the calculus line (p. 1).")]),
		]);
		const result = await runPdfReaderAgent(
			{ path: FIXTURE, question: "page 1 content?" },
			{
				engine,
				headless: {
					available: () => false,
					unavailableReason: () => "No Chrome found",
					runDemo: async () => {
						throw new Error("unused");
					},
					renderSvg: async () => {
						throw new Error("unused");
					},
					renderPdfPages: async () => {
						throw new Error("should not render");
					},
				},
			},
		);
		assert.match(result.brief, /Extracted instead/);
		assert.deepEqual(result.pagesRead, [1]);
		assert.deepEqual(result.pagesConsulted, [1]);
	});

	it("an unreadable source fails deterministically before any model call", async () => {
		const engine = fauxEngine([fauxAssistantMessage([fauxText("never reached")])]);
		const result = await runPdfReaderAgent(
			{ path: path.join(import.meta.dirname, "fixtures", "not-a-pdf.txt"), question: "anything" },
			{ engine },
		);
		// had the model been consulted, the brief would be its text instead
		assert.match(result.brief, /^PDF failed:/);
		assert.ok(!result.brief.includes("never reached"));
		assert.deepEqual(result.pagesRead, []);
		assert.deepEqual(result.pagesConsulted, []);
	});

	it("uses MinerU preprocessing when available, attaches cache paths, and supports non-PDF Office files + fallback", async () => {
		const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "lh-pdf-mineru-")));
		const prevHome = process.env.HOME;
		const prevProfile = process.env.USERPROFILE;
		process.env.HOME = tmp;
		process.env.USERPROFILE = tmp;
		try {
			const cacheDir = path.join(tmp, "cache");
			const pptxPath = path.join(tmp, "lecture.pptx");
			const pdfPath = path.join(tmp, "notes.pdf");
			fs.writeFileSync(pptxPath, "PK\x03\x04pptx-content");
			fs.copyFileSync(FIXTURE, pdfPath);

			const mineruExecutor: MineruBridgeExecutor = async (req) => {
				if (req.sourcePath.endsWith(".fail.pdf")) {
					return { ok: false, code: "failed", error: "synthetic mineru failure" };
				}
				fs.mkdirSync(path.join(req.stagingDir, "images"), { recursive: true });
				fs.writeFileSync(path.join(req.stagingDir, "images", "slide1.png"), PNG_1PX);
				fs.writeFileSync(
					path.join(req.stagingDir, "markdown.md"),
					"--- Page 1 ---\n\n# Deck Title\n\nKey equation $E=mc^2$.\n\n![Slide 1](images/slide1.png)\n",
					"utf8",
				);
				fs.writeFileSync(
					path.join(req.stagingDir, "pages.json"),
					JSON.stringify({
						pageCount: 1,
						pages: [
							{
								page: 1,
								markdown: "# Deck Title\n\nKey equation $E=mc^2$.\n\n![Slide 1](images/slide1.png)\n",
								textLength: 36,
								imageCount: 1,
								mathDensity: 0.2,
								images: ["images/slide1.png"],
							},
						],
					}),
					"utf8",
				);
				return { ok: true, backend: "local", tier: req.tier, pageCount: 1, imageFiles: ["images/slide1.png"] };
			};

			// 1. PDF with MinerU: populates parser/tier/markdownPath/imagesDir and brief footer.
			const pdfEngine = fauxEngine([
				fauxAssistantMessage([fauxToolCall("pdf_info", {}, { id: "i1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("pdf_extract", { pages: "1" }, { id: "e1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("Summarized from MinerU markdown (p. 1).")]),
			]);
			const pdfRes = await runPdfReaderAgent(
				{ path: pdfPath, question: "summarize" },
				{ engine: pdfEngine, mineru: { enabled: true, tier: "standard" }, mineruCacheDir: cacheDir, mineruExecutor },
			);
			assert.equal(pdfRes.parser, "mineru");
			assert.equal(pdfRes.tier, "standard");
			assert.ok(pdfRes.markdownPath?.startsWith(cacheDir));
			assert.ok(pdfRes.imagesDir?.startsWith(cacheDir));
			assert.match(pdfRes.brief, /Cached Markdown:/);
			assert.match(pdfRes.brief, /Extracted images:/);
			assert.deepEqual(pdfRes.pagesRead, [1]);

			// 2. PPTX via MinerU Flash: pdf_render serves extracted images from cache without Chromium/pdfjs.
			const pptEngine = fauxEngine([
				fauxAssistantMessage([fauxToolCall("pdf_info", {}, { id: "i2" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("pdf_search", { query: "Deck Title", literal: true }, { id: "s2" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("pdf_render", { pages: "1" }, { id: "r2" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("Slide 1 diagram and title checked (p. 1).")]),
			]);
			const pptRes = await runPdfReaderAgent(
				{ path: pptxPath, question: "what is on slide 1?" },
				{ engine: pptEngine, mineru: { enabled: true, tier: "advanced" }, mineruCacheDir: cacheDir, mineruExecutor },
			);
			assert.equal(pptRes.parser, "mineru");
			assert.equal(pptRes.tier, "flash");
			assert.deepEqual(pptRes.pagesRead, [1]);
			assert.match(pptRes.brief, /Slide 1 diagram and title checked/);

			// 3. Disabled MinerU rejects PPTX deterministically before model call.
			const disabledEngine = fauxEngine([fauxAssistantMessage([fauxText("never reached")])]);
			const disabledRes = await runPdfReaderAgent(
				{ path: pptxPath, question: "read" },
				{ engine: disabledEngine, mineru: { enabled: false }, mineruCacheDir: cacheDir, mineruExecutor },
			);
			assert.match(disabledRes.brief, /^PDF failed:/);
			assert.ok(!disabledRes.brief.includes("never reached"));

			// 4. Failing MinerU on a PDF falls back gracefully to pdfjs-dist and records a notice.
			const failPdf = path.join(tmp, "fallback.fail.pdf");
			fs.copyFileSync(FIXTURE, failPdf);
			const fbEngine = fauxEngine([
				fauxAssistantMessage([fauxToolCall("pdf_extract", { pages: "1" }, { id: "e3" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("Read via built-in pdfjs fallback (p. 1).")]),
			]);
			const fbRes = await runPdfReaderAgent(
				{ path: failPdf, question: "read page 1" },
				{ engine: fbEngine, mineru: { enabled: true }, mineruCacheDir: path.join(tmp, "cache-fallback"), mineruExecutor },
			);
			assert.equal(fbRes.parser, "pdfjs");
			assert.ok(fbRes.notices?.some((n) => n.includes("fell back to built-in PDF reader")));
			assert.match(fbRes.brief, /Read via built-in pdfjs fallback/);
		} finally {
			if (prevHome === undefined) delete process.env.HOME;
			else process.env.HOME = prevHome;
			if (prevProfile === undefined) delete process.env.USERPROFILE;
			else process.env.USERPROFILE = prevProfile;
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("prefers archived original when rendering PDF pages from a MinerU parse archive", async () => {
		const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "lh-pdf-archived-")));
		const prevHome = process.env.HOME;
		const prevProfile = process.env.USERPROFILE;
		process.env.HOME = tmp;
		process.env.USERPROFILE = tmp;
		const { headlessOverride } = await import("../src/agent/subagents/headless.ts");
		const prevHeadless = headlessOverride.current;
		try {
			const cacheDir = path.join(tmp, "cache");
			const pdfPath = path.join(tmp, "external-source.pdf");
			fs.copyFileSync(FIXTURE, pdfPath);
			const mineruExecutor: MineruBridgeExecutor = async (req) => {
				fs.writeFileSync(path.join(req.stagingDir, "markdown.md"), "--- Page 1 ---\n\n# Archived Reader Paper\n\nBody.\n", "utf8");
				fs.writeFileSync(
					path.join(req.stagingDir, "pages.json"),
					JSON.stringify({
						pageCount: 1,
						pages: [{ page: 1, markdown: "# Archived Reader Paper\n\nBody.\n", textLength: 30, imageCount: 0, mathDensity: 0, images: [] }],
					}),
					"utf8",
				);
				return { ok: true, backend: "local", tier: req.tier, pageCount: 1, imageFiles: [] };
			};
			const { prepareMineruDocument } = await import("../src/agent/subagents/mineru.ts");
			const prep = await prepareMineruDocument(pdfPath, { enabled: true, tier: "standard" }, { cacheDir, executor: mineruExecutor });
			assert.ok(prep.ok);
			assert.ok(prep.originalPath);

			const renderedFrom: string[] = [];
			headlessOverride.current = {
				available: () => true,
				unavailableReason: () => null,
				runDemo: async () => { throw new Error("unused"); },
				renderSvg: async () => { throw new Error("unused"); },
				renderPdfPages: async (p, pages) => {
					renderedFrom.push(p);
					return pages.map((page) => ({ page, png: PNG_1PX }));
				},
			};
			const engine = fauxEngine([
				fauxAssistantMessage([fauxToolCall("pdf_render", { pages: "1" }, { id: "r_arch" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("Rendered archived original (p. 1).")]),
			]);
			const res = await runPdfReaderAgent(
				{ path: pdfPath, question: "render page 1" },
				{ engine, mineru: { enabled: true, tier: "standard" }, mineruCacheDir: cacheDir, mineruExecutor },
			);
			assert.equal(res.parser, "mineru");
			assert.equal(renderedFrom.length, 1);
			assert.equal(fs.realpathSync(renderedFrom[0]!), fs.realpathSync(prep.originalPath!));
		} finally {
			headlessOverride.current = prevHeadless;
			if (prevHome === undefined) delete process.env.HOME;
			else process.env.HOME = prevHome;
			if (prevProfile === undefined) delete process.env.USERPROFILE;
			else process.env.USERPROFILE = prevProfile;
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
/**
 * Backend integration & core seam tests for Paper Figure Grounding (Ticket 01):
 * - Canonical figure key parsing, subpanel range expansion, natural logical sorting & fusion
 * - Per-page vision calibration (PDF full-page + crops vs no-PDF degradation)
 * - Model slot priority (vision -> session -> strong) & honest no-vision degradation
 * - Strict JSON validation & single-page failure isolation
 * - Single-flight dedup, bounded concurrency, per-page priority wait & cross-session reuse
 * - Dual persistence (managed archive figures.json vs external ChatRecord.paper.figureIndex)
 * - Archive delete / forced reparse / replacePaperSource invalidation & batch preparse isolation
 * - Non-blocking GET /api/chats/[id]/paper/document fusion & calibration progress snapshot
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import {
	createFauxCore,
	createProvider,
	fauxAssistantMessage,
	fauxText,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { HeadlessApi } from "../src/agent/subagents/headless.ts";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-paper-fig-grounding-"));
process.env.LH_DATA_DIR = tempDataDir;
process.env.LH_AUTH_FILE = path.join(tempDataDir, "auth.json");
const prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_API_KEY;

const { PATHS } = await import("../config.ts");
const {
	comparePaperFigures,
	extractFigureReferences,
	fusePaperFiguresWithIndex,
	matchFigureClaim,
	normalizeFigureRelativePath,
	parseFigureReference,
	stableFigureId,
} = await import("../src/core/index.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { settingsStore } = await import("../src/store/settings.ts");
const { headlessOverride } = await import("../src/agent/subagents/headless.ts");
const { piModels } = await import("../src/agent/models.ts");
const {
	clearAllPaperFigureCalibrationsForTest,
	paperFigureVisionEngineOverride,
	waitForPageCalibration,
	waitForPaperFigureCalibrationIdle,
} = await import("../src/agent/subagents/paper-figures.ts");
const { loadPaperDocument } = await import("../src/agent/tools/paper-document.ts");
const { resolveProductionPaperVisionEngine } = await import("../src/server/paper-figures.ts");
const { GET: getPaperDocument } = await import("../app/api/chats/[id]/paper/document/route.ts");

const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

function seedArchiveWithImages(opts: {
	title: string;
	pages: Array<{ page: number; markdown: string; imageFiles?: string[] }>;
	withPdf?: boolean;
}) {
	const fullMd = opts.pages.map((p) => p.markdown).join("\n\n");
	const hash = crypto.createHash("sha256").update(opts.title + fullMd + Math.random()).digest("hex");
	const cacheKey = `${hash}_standard`;
	const dir = path.join(PATHS.mineruCache, cacheKey);
	const imagesDir = path.join(dir, "images");
	fs.mkdirSync(imagesDir, { recursive: true });

	const allImageFiles: string[] = [];
	for (const p of opts.pages) {
		for (const file of p.imageFiles ?? []) {
			const rel = file.startsWith("images/") ? file.slice("images/".length) : file;
			const target = path.join(imagesDir, rel);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, PNG_1X1);
			allImageFiles.push(`images/${rel}`);
		}
	}

	const markdownPath = path.join(dir, "markdown.md");
	fs.writeFileSync(markdownPath, fullMd, "utf8");
	const pagesJsonPath = path.join(dir, "pages.json");
	fs.writeFileSync(
		pagesJsonPath,
		JSON.stringify(
			{
				pageCount: opts.pages.length,
				pages: opts.pages.map((p) => ({
					page: p.page,
					markdown: p.markdown,
					textLength: p.markdown.length,
					imageCount: (p.imageFiles ?? []).length,
					mathDensity: 0,
					images: (p.imageFiles ?? []).map((f) => (f.startsWith("images/") ? f : `images/${f}`)),
				})),
			},
			null,
			2,
		),
		"utf8",
	);

	let pdfPath: string | undefined;
	if (opts.withPdf) {
		pdfPath = path.join(dir, "source.pdf");
		fs.writeFileSync(pdfPath, "%PDF-1.4\n%fake\n", "utf8");
	}

	fs.writeFileSync(
		path.join(dir, "meta.json"),
		JSON.stringify({
			version: 1,
			sha256: hash,
			tier: "standard",
			parser: "mineru",
			backend: "local",
			title: opts.title,
			pageCount: opts.pages.length,
			sourcePaths: pdfPath ? [pdfPath] : [],
			imageFiles: allImageFiles,
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			dirName: cacheKey,
			markdownFile: "markdown.md",
			...(opts.withPdf ? { originalFile: "source.pdf" } : {}),
		}),
		"utf8",
	);

	return { cacheKey, dir, imagesDir, markdownPath, pagesJsonPath, pdfPath };
}

function makeFakeHeadless(calls: Array<{ pdfPath: string; pages: number[]; dpi?: number }>): HeadlessApi {
	return {
		available: () => true,
		unavailableReason: () => null,
		runDemo: async () => {
			throw new Error("unused");
		},
		renderSvg: async () => {
			throw new Error("unused");
		},
		renderPdfPages: async (pdfPath, pages, opts) => {
			calls.push({ pdfPath, pages, dpi: opts?.dpi });
			return pages.map((page) => ({ page, png: PNG_1X1 }));
		},
	};
}

beforeEach(() => {
	paperFigureVisionEngineOverride.current = undefined;
	headlessOverride.current = undefined;
	clearAllPaperFigureCalibrationsForTest();
});

after(() => {
	paperFigureVisionEngineOverride.current = undefined;
	headlessOverride.current = undefined;
	clearAllPaperFigureCalibrationsForTest();
	if (prevAnthropicKey !== undefined) process.env.ANTHROPIC_API_KEY = prevAnthropicKey;
	else delete process.env.ANTHROPIC_API_KEY;
	fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe("Core figure key engine, range expansion & natural sorting", () => {
	it("parses English and Chinese figure/table prefixes, single subpanels, and multi-panel ranges", () => {
		const fig1b = parseFigureReference("Fig. 1b");
		assert.ok(fig1b);
		assert.equal(fig1b.kind, "fig");
		assert.equal(fig1b.category, "figure");
		assert.equal(fig1b.primaryKey, "fig:1b");
		assert.equal(fig1b.parentKey, "fig:1");
		assert.deepEqual(fig1b.keys, ["fig:1b"]);

		const cnFig1d = parseFigureReference("图 1d");
		assert.ok(cnFig1d);
		assert.equal(cnFig1d.primaryKey, "fig:1d");
		assert.equal(cnFig1d.parentKey, "fig:1");
		assert.deepEqual(cnFig1d.keys, ["fig:1d"]);

		const spacedPanel = parseFigureReference("Figure 1 d");
		assert.ok(spacedPanel);
		assert.equal(spacedPanel.primaryKey, "fig:1d");
		assert.equal(spacedPanel.parentKey, "fig:1");

		// Must NOT swallow the start of an English word after a figure number.
		const notSubpanel = parseFigureReference("Fig. 1 illustrates the synthesis");
		assert.ok(notSubpanel);
		assert.equal(notSubpanel.primaryKey, "fig:1");
		assert.equal(notSubpanel.parentKey, undefined);
		assert.deepEqual(notSubpanel.keys, ["fig:1"]);

		const range = parseFigureReference("Fig. 5d–f");
		assert.ok(range);
		assert.equal(range.primaryKey, "fig:5d-f");
		assert.equal(range.parentKey, "fig:5");
		assert.deepEqual(range.keys, ["fig:5d-f", "fig:5d", "fig:5e", "fig:5f"]);

		const rangeRepeatedNum = parseFigureReference("图 5d-5f");
		assert.ok(rangeRepeatedNum);
		assert.equal(rangeRepeatedNum.primaryKey, "fig:5d-f");
		assert.equal(rangeRepeatedNum.parentKey, "fig:5");
		assert.deepEqual(rangeRepeatedNum.keys, ["fig:5d-f", "fig:5d", "fig:5e", "fig:5f"]);

		const edFig = parseFigureReference("Extended Data Fig. 2b");
		assert.ok(edFig);
		assert.equal(edFig.kind, "edfig");
		assert.equal(edFig.primaryKey, "edfig:2b");
		assert.equal(edFig.parentKey, "edfig:2");
		assert.deepEqual(edFig.keys, ["edfig:2b"]);

		const suppEn = parseFigureReference("Supplementary Fig. 3a");
		const suppS = parseFigureReference("Fig. S3a");
		const suppCn = parseFigureReference("补充图 3a");
		assert.equal(suppEn?.primaryKey, "sfig:3a");
		assert.equal(suppEn?.parentKey, "sfig:3");
		assert.equal(suppS?.primaryKey, "sfig:3a");
		assert.equal(suppCn?.primaryKey, "sfig:3a");

		const tableEn = parseFigureReference("Table 2");
		const tableTab = parseFigureReference("Tab. 2");
		const tableCn = parseFigureReference("表 2");
		assert.equal(tableEn?.category, "table");
		assert.equal(tableEn?.primaryKey, "table:2");
		assert.equal(tableEn?.parentKey, undefined);
		assert.equal(tableTab?.primaryKey, "table:2");
		assert.equal(tableCn?.primaryKey, "table:2");
	});

	it("extracts multiple figure references from prose captions and evaluates claims accurately", () => {
		const refs = extractFigureReferences("如 图 1d 所示（对照 Extended Data Fig. 2b 与 Fig. 5e）");
		assert.deepEqual(
			refs.map((r) => r.primaryKey),
			["fig:1d", "edfig:2b", "fig:5e"],
		);

		const entry5df = {
			label: "Fig. 5d–f",
			primaryKey: "fig:5d-f",
			parentKey: "fig:5",
			keys: ["fig:5d-f", "fig:5d", "fig:5e", "fig:5f"],
			category: "figure" as const,
			status: "verified" as const,
		};
		assert.equal(matchFigureClaim("图 5e 的谱图对比", entry5df).kind, "match");
		assert.equal(matchFigureClaim("图 5a 的谱图对比", entry5df).kind, "conflict");

		const entry1a = {
			label: "Fig. 1a",
			primaryKey: "fig:1a",
			parentKey: "fig:1",
			keys: ["fig:1a"],
			category: "figure" as const,
			status: "verified" as const,
		};
		assert.equal(matchFigureClaim("Fig. 1 整体示意图", entry1a).kind, "parent_only");
		assert.equal(matchFigureClaim("Fig. 1d 局部细节", entry1a).kind, "conflict");
	});

	it("sorts figures by category -> primary number -> subpanel letter and creates deterministic IDs", () => {
		assert.equal(normalizeFigureRelativePath(".\\images\\fig1b.png"), "images/fig1b.png");
		assert.equal(stableFigureId("images/fig1b.png"), stableFigureId("./images\\fig1b.png"));
		assert.notEqual(stableFigureId("images/fig1a.png"), stableFigureId("images/fig1b.png"));

		const unsorted = [
			{ path: "images/unnum.png", category: "unnumbered" as const, label: undefined },
			{ path: "images/s3.png", category: "figure" as const, label: "Supplementary Fig. 3" },
			{ path: "images/ed2a.png", category: "figure" as const, label: "Extended Data Fig. 2a" },
			{ path: "images/t1.png", category: "table" as const, label: "Table 1" },
			{ path: "images/f10.png", category: "figure" as const, label: "Fig. 10a" },
			{ path: "images/f1d.png", category: "figure" as const, label: "Fig. 1d" },
			{ path: "images/f1b.png", category: "figure" as const, label: "Fig. 1b" },
			{ path: "images/f1.png", category: "figure" as const, label: "Fig. 1" },
			{ path: "images/f2a.png", category: "figure" as const, label: "Fig. 2a" },
			{ path: "images/f1a.png", category: "figure" as const, label: "Fig. 1a" },
			{ path: "images/f5df.png", category: "figure" as const, label: "Fig. 5d–f" },
			{ path: "images/f5c.png", category: "figure" as const, label: "Fig. 5c" },
		];

		const sorted = [...unsorted].sort(comparePaperFigures);
		assert.deepEqual(
			sorted.map((x) => x.label ?? x.path),
			[
				"Fig. 1",
				"Fig. 1a",
				"Fig. 1b",
				"Fig. 1d",
				"Fig. 2a",
				"Fig. 5c",
				"Fig. 5d–f",
				"Fig. 10a",
				"Table 1",
				"Extended Data Fig. 2a",
				"Supplementary Fig. 3",
				"images/unnum.png",
			],
		);
	});

	it("fuses raw figures with persisted index, filters decorative items, and degrades uncalibrated figures honestly", () => {
		const rawGroups = [
			{
				page: 1,
				items: [
					{ id: stableFigureId("images/logo.png"), page: 1, path: "images/logo.png", caption: "Check for updates", paragraphId: "p1" },
					{ id: stableFigureId("images/crop_d.png"), page: 1, path: "images/crop_d.png", caption: "Fig. 1: Multi-panel", paragraphId: "p2" },
					{ id: stableFigureId("images/crop_a.png"), page: 1, path: "images/crop_a.png", caption: "Fig. 1: Multi-panel", paragraphId: "p3" },
				],
			},
			{
				page: 2,
				items: [
					{ id: stableFigureId("images/uncal.png"), page: 2, path: "images/uncal.png", caption: "Fig. 2: Uncalibrated caption", paragraphId: "p4" },
				],
			},
		];

		const index = {
			version: 1 as const,
			updatedAt: "2026-12-03T00:00:00.000Z",
			pages: {
				"1": { page: 1, status: "completed" as const, model: "faux:vision", usedPdf: true, updatedAt: "2026-12-03T00:00:00.000Z" },
			},
			entries: {
				"images/logo.png": {
					id: stableFigureId("images/logo.png"),
					page: 1,
					path: "images/logo.png",
					category: "decorative" as const,
					keys: [],
					summary: "Journal Check for updates badge",
					status: "verified" as const,
					source: "vision" as const,
				},
				"images/crop_d.png": {
					id: stableFigureId("images/crop_d.png"),
					page: 1,
					path: "images/crop_d.png",
					category: "figure" as const,
					label: "Fig. 1d",
					primaryKey: "fig:1d",
					parentKey: "fig:1",
					keys: ["fig:1d"],
					summary: "XRD spectrum",
					status: "verified" as const,
					source: "vision" as const,
				},
				"images/crop_a.png": {
					id: stableFigureId("images/crop_a.png"),
					page: 1,
					path: "images/crop_a.png",
					category: "figure" as const,
					label: "Fig. 1a",
					primaryKey: "fig:1a",
					parentKey: "fig:1",
					keys: ["fig:1a"],
					summary: "Synthesis schematic",
					status: "verified" as const,
					source: "vision" as const,
				},
			},
		};

		const fused = fusePaperFiguresWithIndex(rawGroups, index, (p) => `/asset?path=${encodeURIComponent(p)}`);
		assert.equal(fused.figures.length, 2);
		assert.deepEqual(
			fused.figures[0]!.items.map((i) => i.label),
			["Fig. 1a", "Fig. 1d"],
		);
		assert.equal(fused.ignoredFigures.length, 1);
		assert.equal(fused.ignoredFigures[0]!.path, "images/logo.png");
		assert.equal(fused.ignoredFigures[0]!.category, "decorative");

		const uncal = fused.figures[1]!.items[0]!;
		assert.equal(uncal.status, "unverified");
		assert.equal(uncal.source, "heuristic");
		assert.equal(uncal.label, undefined);
		assert.deepEqual(uncal.keys, []);
		assert.equal(uncal.caption, "Fig. 2: Uncalibrated caption");
	});
});

describe("Per-page vision calibration, slot priority, strict JSON validation & dual persistence", () => {
	it("calibrates two-column out-of-order archive with full PDF page + crops, skips text-only pages, sorts logically, and persists figures.json", async () => {
		const archive = seedArchiveWithImages({
			title: "Two-Column Composite Paper",
			withPdf: true,
			pages: [
				{
					page: 1,
					imageFiles: ["crop_d.png", "crop_logo.png", "crop_a.png", "crop_e.png", "crop_b.png", "crop_c.png", "crop_tab1.png"],
					markdown: [
						"# Two-Column Composite Paper",
						"",
						"![](images/crop_logo.png)",
						"",
						"![](images/crop_d.png)",
						"",
						"![](images/crop_a.png)",
						"",
						"![](images/crop_e.png)",
						"",
						"![](images/crop_b.png)",
						"",
						"![](images/crop_c.png)",
						"",
						"**Fig. 1 | Multi-panel composite.** a, Schematic. b, TEM. c, HRTEM. d, XRD. e, Raman.",
						"",
						"![](images/crop_tab1.png)",
						"",
						"**Table 1 | Summary of reaction yields.**",
					].join("\n"),
				},
				{
					page: 2,
					imageFiles: [],
					markdown: "## 2 Text-Only Discussion\n\nNo images appear on this page at all.",
				},
				{
					page: 3,
					imageFiles: ["crop_5df.png", "crop_ga.png"],
					markdown: [
						"## 3 Spectroscopy",
						"",
						"![](images/crop_5df.png)",
						"",
						"**Fig. 5 | Optical spectra.** d–f, Transient absorption maps.",
						"",
						"![](images/crop_ga.png)",
					].join("\n"),
				},
			],
		});

		const chat = chatStore.createChat("Composite Paper", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "composite.pdf" },
			status: "ready",
			artifacts: {
				markdownPath: archive.markdownPath,
				pagesJsonPath: archive.pagesJsonPath,
				imagesDir: archive.imagesDir,
				pdfPath: archive.pdfPath,
				pageCount: 3,
				cacheKey: archive.cacheKey,
				title: "Two-Column Composite Paper",
			},
		});

		const pdfCalls: Array<{ pdfPath: string; pages: number[]; dpi?: number }> = [];
		headlessOverride.current = makeFakeHeadless(pdfCalls);

		const seenPrompts: Array<{ text: string; imageCount: number }> = [];
		const faux = createFauxCore({});
		const pageHandler = async (ctx: TranscriptContext) => {
			const userMsg = ctx.messages.find((m) => m.role === "user")!;
			const parts = Array.isArray(userMsg.content) ? userMsg.content : [];
			const text = parts
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			const imageCount = parts.filter((p) => p.type === "image").length;
			seenPrompts.push({ text, imageCount });

			if (text.includes("Target page: 1 ")) {
				return fauxAssistantMessage([
					fauxText(
						JSON.stringify({
							figures: [
								{ path: "images/crop_logo.png", category: "decorative", label: null, summary: "Check for updates badge", status: "verified" },
								{ path: "images/crop_d.png", category: "figure", label: "Fig. 1d", summary: "XRD diffraction spectrum", status: "verified" },
								{ path: "images/crop_a.png", category: "figure", label: "Fig. 1a", summary: "Catalyst synthesis schematic", status: "verified" },
								{ path: "images/crop_e.png", category: "figure", label: "Fig. 1e", summary: "Raman shift comparison", status: "verified" },
								{ path: "images/crop_b.png", category: "figure", label: "Fig. 1b", summary: "TEM micrograph", status: "verified" },
								{ path: "images/crop_c.png", category: "figure", label: "Fig. 1c", summary: "HRTEM lattice fringes", status: "verified" },
								{ path: "images/crop_tab1.png", category: "table", label: "Table 1", summary: "Reaction yield table", status: "verified" },
							],
						}),
					),
				]);
			}
			return fauxAssistantMessage([
				fauxText(
					JSON.stringify({
						figures: [
							{ path: "images/crop_5df.png", category: "figure", label: "Fig. 5d–f", summary: "Transient absorption maps d to f", status: "verified" },
							{ path: "images/crop_ga.png", category: "unnumbered", label: null, summary: "Graphical abstract overview", status: "verified" },
						],
					}),
				),
			]);
		};
		faux.setResponses([pageHandler, pageHandler]);

		paperFigureVisionEngineOverride.current = async () => ({
			ok: true,
			engine: { model: faux.getModel(), streamFn: faux.streamSimple, level: "off" },
			modelId: "faux:vision-v1",
			tier: "vision",
		});

		const firstRes = await getPaperDocument(new Request(`http://localhost/api/chats/${chat.id}/paper/document`), {
			params: Promise.resolve({ id: chat.id }),
		});
		assert.equal(firstRes.status, 200);
		await waitForPaperFigureCalibrationIdle({ chatId: chat.id, artifacts: chat.paper!.artifacts! });

		// Text-only page 2 must NOT have been rendered or sent to the vision model.
		assert.deepEqual(
			pdfCalls.flatMap((c) => c.pages).sort((a, b) => a - b),
			[1, 3],
		);
		assert.equal(seenPrompts.length, 2);
		// Page 1 has 1 full PDF page + 7 extracted crops = 8 images; Page 3 has 1 full PDF page + 2 crops = 3 images.
		assert.deepEqual(
			seenPrompts.map((p) => p.imageCount).sort((a, b) => a - b),
			[3, 8],
		);

		// Verify figures.json persisted inside managed archive dir.
		const persistedPath = path.join(archive.dir, "figures.json");
		assert.ok(fs.existsSync(persistedPath), "figures.json must be persisted inside managed archive directory");
		const persisted = JSON.parse(fs.readFileSync(persistedPath, "utf8")) as { version: number; entries: Record<string, unknown> };
		assert.equal(persisted.version, 1);
		assert.ok(persisted.entries["images/crop_b.png"]);

		// Second GET /paper/document fuses persisted index cleanly.
		const secondRes = await getPaperDocument(new Request(`http://localhost/api/chats/${chat.id}/paper/document`), {
			params: Promise.resolve({ id: chat.id }),
		});
		assert.equal(secondRes.status, 200);
		const body = (await secondRes.json()) as {
			figures: Array<{ page: number; items: Array<{ id: string; path: string; label?: string; primaryKey?: string; parentKey?: string; keys: string[]; category: string; status: string; source: string; summary: string }> }>;
			ignoredFigures: Array<{ path: string; category: string; assetUrl: string }>;
			figureCalibration: { status: string; totalPages: number; completedPages: number; failedPages: number };
		};

		assert.equal(body.figureCalibration.status, "completed");
		assert.equal(body.figureCalibration.totalPages, 2);
		assert.equal(body.figureCalibration.completedPages, 2);
		assert.equal(body.figureCalibration.failedPages, 0);

		assert.equal(body.figures.length, 2);
		assert.equal(body.figures[0]!.page, 1);
		assert.deepEqual(
			body.figures[0]!.items.map((i) => i.label),
			["Fig. 1a", "Fig. 1b", "Fig. 1c", "Fig. 1d", "Fig. 1e", "Table 1"],
		);
		assert.equal(body.ignoredFigures.length, 1);
		assert.equal(body.ignoredFigures[0]!.path, "images/crop_logo.png");
		assert.equal(body.ignoredFigures[0]!.category, "decorative");
		assert.ok(body.ignoredFigures[0]!.assetUrl.includes("crop_logo.png"));

		const fig5 = body.figures[1]!.items[0]!;
		assert.equal(fig5.label, "Fig. 5d–f");
		assert.equal(fig5.primaryKey, "fig:5d-f");
		assert.equal(fig5.parentKey, "fig:5");
		assert.deepEqual(fig5.keys, ["fig:5d-f", "fig:5d", "fig:5e", "fig:5f"]);
		assert.equal(fig5.status, "verified");
		assert.equal(fig5.source, "vision");

		const ga = body.figures[1]!.items[1]!;
		assert.equal(ga.category, "unnumbered");
		assert.equal(ga.label, undefined);
		assert.match(ga.summary, /Graphical abstract/);
	});

	it("calibrates external Markdown directory without PDF, persists to ChatRecord.paper.figureIndex, and never writes into external dir", async () => {
		const extDir = fs.mkdtempSync(path.join(tempDataDir, "ext-paper-"));
		const extImagesDir = path.join(extDir, "images");
		fs.mkdirSync(extImagesDir, { recursive: true });
		fs.writeFileSync(path.join(extImagesDir, "panel_x.png"), PNG_1X1);
		const mdPath = path.join(extDir, "full.md");
		fs.writeFileSync(
			mdPath,
			"# External Paper\n\n![](images/panel_x.png)\n\n**Extended Data Fig. 2b | Thermal cycling stability.**\n",
			"utf8",
		);

		const chat = chatStore.createChat("External Paper", "paper", {
			source: { kind: "mineru-dir", sourcePath: extDir, label: "ext-paper" },
			status: "ready",
			artifacts: {
				markdownPath: mdPath,
				imagesDir: extImagesDir,
				title: "External Paper",
			},
		});

		const pdfCalls: Array<{ pdfPath: string; pages: number[]; dpi?: number }> = [];
		headlessOverride.current = makeFakeHeadless(pdfCalls);

		let receivedImageCount = 0;
		const faux = createFauxCore({});
		faux.setResponses([
			async (ctx: TranscriptContext) => {
				const userMsg = ctx.messages.find((m) => m.role === "user")!;
				const parts = Array.isArray(userMsg.content) ? userMsg.content : [];
				receivedImageCount = parts.filter((p) => p.type === "image").length;
				return fauxAssistantMessage([
					fauxText(
						JSON.stringify({
							figures: [
								{
									path: "images/panel_x.png",
									category: "figure",
									label: "Extended Data Fig. 2b",
									summary: "Thermal cycling stability curve",
									status: "verified",
								},
							],
						}),
					),
				]);
			},
		]);

		paperFigureVisionEngineOverride.current = async () => ({
			ok: true,
			engine: { model: faux.getModel(), streamFn: faux.streamSimple, level: "off" },
			modelId: "faux:vision-ext",
			tier: "vision",
		});

		const res1 = await getPaperDocument(new Request(`http://localhost/api/chats/${chat.id}/paper/document`), {
			params: Promise.resolve({ id: chat.id }),
		});
		assert.equal(res1.status, 200);
		await waitForPaperFigureCalibrationIdle({ chatId: chat.id, artifacts: chat.paper!.artifacts! });

		assert.equal(pdfCalls.length, 0, "must not call PDF renderer when no original PDF exists");
		assert.equal(receivedImageCount, 1, "should send only the extracted crop image without PDF page");

		// External folder must remain completely clean — no figures.json or temp files!
		const extFiles = fs.readdirSync(extDir);
		assert.deepEqual(extFiles.sort(), ["full.md", "images"]);

		// Persisted on ChatRecord.paper.figureIndex instead.
		const savedChat = chatStore.getChat(chat.id);
		assert.ok(savedChat?.paper?.figureIndex?.entries["images/panel_x.png"]);
		assert.equal(savedChat!.paper!.figureIndex!.entries["images/panel_x.png"]!.primaryKey, "edfig:2b");
	});

	it("resolves vision slot first, falls back to vision-capable session/strong model, skips text-only/missing-key slots, and degrades honestly", async () => {
		const providerId = `test-fig-vision-${Date.now()}`;
		const fauxVision = createFauxCore({});
		const fauxSession = createFauxCore({});
		const fauxStrong = createFauxCore({});
		const fauxTextOnly = createFauxCore({});

		const visionModel = { ...fauxVision.getModel(), provider: providerId, id: "m-vision", input: ["text", "image"] as ("text" | "image")[] };
		const sessionModel = { ...fauxSession.getModel(), provider: providerId, id: "m-session-vision", input: ["text", "image"] as ("text" | "image")[] };
		const strongModel = { ...fauxStrong.getModel(), provider: providerId, id: "m-strong-vision", input: ["text", "image"] as ("text" | "image")[] };
		const textOnlyModel = { ...fauxTextOnly.getModel(), provider: providerId, id: "m-text-only", input: ["text"] as ("text" | "image")[] };

		piModels().setProvider(
			createProvider({
				id: providerId,
				models: [visionModel, sessionModel, strongModel, textOnlyModel],
				auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } },
				api: { stream: fauxVision.stream, streamSimple: fauxVision.streamSimple },
			}),
		);

		try {
			// 1. Prefers vision slot over session and strong
			settingsStore.writeSettings({
				version: 1,
				models: {
					vision: { model: { provider: providerId, id: "m-vision" } },
					strong: { model: { provider: providerId, id: "m-strong-vision" } },
				},
			});
			const r1 = await resolveProductionPaperVisionEngine({
				chatSettings: { model: { provider: providerId, id: "m-session-vision" } },
			});
			assert.equal(r1.ok, true);
			if (r1.ok) {
				assert.equal(r1.modelId, `${providerId}:m-vision`);
				assert.equal(r1.tier, "vision");
			}

			// 2. Falls back to vision-capable session model when vision slot unset
			settingsStore.writeSettings({
				version: 1,
				models: {
					strong: { model: { provider: providerId, id: "m-strong-vision" } },
				},
			});
			const r2 = await resolveProductionPaperVisionEngine({
				chatSettings: { model: { provider: providerId, id: "m-session-vision" } },
			});
			assert.equal(r2.ok, true);
			if (r2.ok) assert.equal(r2.modelId, `${providerId}:m-session-vision`);

			// 3. Skips text-only session model and falls back to vision-capable strong slot
			const r3 = await resolveProductionPaperVisionEngine({
				chatSettings: { model: { provider: providerId, id: "m-text-only" } },
			});
			assert.equal(r3.ok, true);
			if (r3.ok) assert.equal(r3.modelId, `${providerId}:m-strong-vision`);

			// 4. Skips missing-key curated provider in vision slot and falls back to strong
			settingsStore.writeSettings({
				version: 1,
				models: {
					vision: { model: { provider: "anthropic", id: "claude-sonnet-4-5" } },
					strong: { model: { provider: providerId, id: "m-strong-vision" } },
				},
			});
			const r4 = await resolveProductionPaperVisionEngine({});
			assert.equal(r4.ok, true);
			if (r4.ok) assert.equal(r4.modelId, `${providerId}:m-strong-vision`);

			// 5. Only text-only models configured -> honest no_vision_model unavailable status
			settingsStore.writeSettings({
				version: 1,
				models: {
					vision: { model: { provider: providerId, id: "m-text-only" } },
					strong: { model: { provider: providerId, id: "m-text-only" } },
				},
			});
			const r5 = await resolveProductionPaperVisionEngine({
				chatSettings: { model: { provider: providerId, id: "m-text-only" } },
			});
			assert.equal(r5.ok, false);
			if (!r5.ok) assert.equal(r5.code, "no_vision_model");

			// Document endpoint degrades cleanly to unverified without fabricating labels
			const archive = seedArchiveWithImages({
				title: "No Vision Paper",
				pages: [{ page: 1, imageFiles: ["c1.png"], markdown: "![](images/c1.png)\n\nFig. 1: Some caption." }],
			});
			const chat = chatStore.createChat("No Vision Paper", "paper", {
				source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "nv.pdf" },
				status: "ready",
				artifacts: {
					markdownPath: archive.markdownPath,
					pagesJsonPath: archive.pagesJsonPath,
					imagesDir: archive.imagesDir,
					cacheKey: archive.cacheKey,
					pageCount: 1,
				},
			});
			const docRes = await getPaperDocument(new Request(`http://localhost/api/chats/${chat.id}/paper/document`), {
				params: Promise.resolve({ id: chat.id }),
			});
			assert.equal(docRes.status, 200);
			const docBody = (await docRes.json()) as {
				figures: Array<{ page: number; items: Array<{ status: string; source: string; label?: string; caption: string }> }>;
				figureCalibration: { status: string; unavailableCode?: string };
			};
			assert.equal(docBody.figureCalibration.status, "unavailable");
			assert.equal(docBody.figureCalibration.unavailableCode, "no_vision_model");
			assert.equal(docBody.figures[0]!.items[0]!.status, "unverified");
			assert.equal(docBody.figures[0]!.items[0]!.source, "heuristic");
			assert.equal(docBody.figures[0]!.items[0]!.label, undefined);
		} finally {
			piModels().deleteProvider(providerId);
			settingsStore.writeSettings({ version: 1 });
		}
	});

	it("isolates single-page JSON/path validation failures while persisting valid pages and avoiding infinite auto-retry", async () => {
		const archive = seedArchiveWithImages({
			title: "Partial Failure Paper",
			pages: [
				{ page: 1, imageFiles: ["p1_crop.png"], markdown: "![](images/p1_crop.png)\n\nFig. 1: Bad page." },
				{ page: 2, imageFiles: ["p2_crop.png"], markdown: "![](images/p2_crop.png)\n\nFig. 2: Good page." },
			],
		});
		const chat = chatStore.createChat("Partial Failure Paper", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "pf.pdf" },
			status: "ready",
			artifacts: {
				markdownPath: archive.markdownPath,
				pagesJsonPath: archive.pagesJsonPath,
				imagesDir: archive.imagesDir,
				cacheKey: archive.cacheKey,
				pageCount: 2,
			},
		});

		let modelCalls = 0;
		const faux = createFauxCore({});
		const handler = async (ctx: TranscriptContext) => {
			modelCalls += 1;
			const userMsg = ctx.messages.find((m) => m.role === "user")!;
			const parts = Array.isArray(userMsg.content) ? userMsg.content : [];
			const text = parts
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			if (text.includes("Target page: 1 ")) {
				// Fabricated path not present on page 1 -> strict validator must reject page 1!
				return fauxAssistantMessage([
					fauxText(
						JSON.stringify({
							figures: [
								{ path: "images/fabricated_ghost.png", category: "figure", label: "Fig. 1a", summary: "Fake", status: "verified" },
							],
						}),
					),
				]);
			}
			return fauxAssistantMessage([
				fauxText(
					JSON.stringify({
						figures: [
							{ path: "images/p2_crop.png", category: "figure", label: "Fig. 2a", summary: "Valid page 2 spectrum", status: "verified" },
						],
					}),
				),
			]);
		};
		faux.setResponses([handler, handler, handler]);

		paperFigureVisionEngineOverride.current = async () => ({
			ok: true,
			engine: { model: faux.getModel(), streamFn: faux.streamSimple, level: "off" },
			modelId: "faux:strict",
			tier: "vision",
		});

		await getPaperDocument(new Request(`http://localhost/api/chats/${chat.id}/paper/document`), {
			params: Promise.resolve({ id: chat.id }),
		});
		await waitForPaperFigureCalibrationIdle({ chatId: chat.id, artifacts: chat.paper!.artifacts! });

		assert.equal(modelCalls, 2);

		const res = await getPaperDocument(new Request(`http://localhost/api/chats/${chat.id}/paper/document`), {
			params: Promise.resolve({ id: chat.id }),
		});
		const body = (await res.json()) as {
			figures: Array<{ page: number; items: Array<{ path: string; label?: string; status: string }> }>;
			figureCalibration: {
				status: string;
				completedPages: number;
				failedPages: number;
				pages: Array<{ page: number; status: string; error?: string }>;
			};
		};

		assert.equal(body.figureCalibration.status, "partial");
		assert.equal(body.figureCalibration.completedPages, 1);
		assert.equal(body.figureCalibration.failedPages, 1);
		const p1Status = body.figureCalibration.pages.find((p) => p.page === 1);
		const p2Status = body.figureCalibration.pages.find((p) => p.page === 2);
		assert.equal(p1Status?.status, "failed");
		assert.ok(p1Status?.error);
		assert.equal(p2Status?.status, "completed");

		// Page 1 crop stays unverified; Page 2 crop is verified.
		assert.equal(body.figures[0]!.items[0]!.status, "unverified");
		assert.equal(body.figures[0]!.items[0]!.label, undefined);
		assert.equal(body.figures[1]!.items[0]!.status, "verified");
		assert.equal(body.figures[1]!.items[0]!.label, "Fig. 2a");

		// Subsequent GET must NOT auto-retry failed page 1 in an infinite loop.
		await waitForPaperFigureCalibrationIdle({ chatId: chat.id, artifacts: chat.paper!.artifacts! });
		assert.equal(modelCalls, 2);
	});
});

describe("Single-flight dedup, bounded concurrency, per-page priority wait & cross-session reuse", () => {
	it("returns non-blocking running state, deduplicates across sessions, bounds concurrency to 2, promotes priority page 5, and reuses figures.json", async () => {
		const archive = seedArchiveWithImages({
			title: "Five Page Concurrency Paper",
			pages: [1, 2, 3, 4, 5].map((p) => ({
				page: p,
				imageFiles: [`p${p}.png`],
				markdown: `## Section ${p}\n\n![](images/p${p}.png)\n\nFig. ${p}: Panel ${p}a.`,
			})),
		});

		const artifacts = {
			markdownPath: archive.markdownPath,
			pagesJsonPath: archive.pagesJsonPath,
			imagesDir: archive.imagesDir,
			cacheKey: archive.cacheKey,
			pageCount: 5,
			title: "Five Page Concurrency Paper",
		};
		const chatA = chatStore.createChat("Session A", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "5p.pdf" },
			status: "ready",
			artifacts,
		});
		const chatB = chatStore.createChat("Session B", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "5p.pdf" },
			status: "ready",
			artifacts,
		});

		const gates = new Map<number, () => void>();
		const startedResolvers = new Map<number, () => void>();
		const startedPromises = new Map<number, Promise<void>>();
		for (const p of [1, 2, 3, 4, 5]) {
			startedPromises.set(
				p,
				new Promise<void>((res) => {
					startedResolvers.set(p, res);
				}),
			);
		}
		const gatePromises = new Map<number, Promise<void>>();
		for (const p of [1, 2, 3, 4, 5]) {
			gatePromises.set(
				p,
				new Promise<void>((res) => {
					gates.set(p, res);
				}),
			);
		}

		let active = 0;
		let maxConcurrent = 0;
		let totalCalls = 0;
		const startOrder: number[] = [];

		const faux = createFauxCore({});
		const pageGateHandler = async (ctx: TranscriptContext) => {
			const userMsg = ctx.messages.find((m) => m.role === "user")!;
			const parts = Array.isArray(userMsg.content) ? userMsg.content : [];
			const text = parts
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			const m = /Target page:\s*(\d+)/.exec(text);
			const page = Number.parseInt(m![1]!, 10);

			totalCalls += 1;
			active += 1;
			if (active > maxConcurrent) maxConcurrent = active;
			startOrder.push(page);
			startedResolvers.get(page)?.();

			await gatePromises.get(page);
			active -= 1;

			return fauxAssistantMessage([
				fauxText(
					JSON.stringify({
						figures: [
							{
								path: `images/p${page}.png`,
								category: "figure",
								label: `Fig. ${page}a`,
								summary: `Verified panel ${page}a`,
								status: "verified",
							},
						],
					}),
				),
			]);
		};
		faux.setResponses(Array.from({ length: 10 }, () => pageGateHandler));

		paperFigureVisionEngineOverride.current = async () => ({
			ok: true,
			engine: { model: faux.getModel(), streamFn: faux.streamSimple, level: "off" },
			modelId: "faux:concurrent",
			tier: "vision",
		});

		// Fire concurrent document GETs from two sessions bound to the same archive.
		const [resA, resB] = await Promise.all([
			getPaperDocument(new Request(`http://localhost/api/chats/${chatA.id}/paper/document`), {
				params: Promise.resolve({ id: chatA.id }),
			}),
			getPaperDocument(new Request(`http://localhost/api/chats/${chatB.id}/paper/document`), {
				params: Promise.resolve({ id: chatB.id }),
			}),
		]);
		assert.equal(resA.status, 200);
		assert.equal(resB.status, 200);
		const bodyA = (await resA.json()) as {
			figureCalibration: { status: string; totalPages: number; completedPages: number; inFlightPages: number };
		};
		assert.equal(bodyA.figureCalibration.status, "running");
		assert.equal(bodyA.figureCalibration.totalPages, 5);
		assert.equal(bodyA.figureCalibration.completedPages, 0);

		// Wait until first 2 bounded-concurrency workers have started (pages 1 & 2).
		await Promise.all([startedPromises.get(1), startedPromises.get(2)]);
		assert.equal(maxConcurrent, 2);
		assert.equal(startOrder.length, 2);

		// Request priority wait on page 5 while pages 3 & 4 are queued behind.
		const doc = await loadPaperDocument(artifacts);
		const page5WaitPromise = waitForPageCalibration(
			{ chatId: chatA.id, artifacts, chatStore },
			doc,
			5,
		);

		// Release page 1 -> free worker slot MUST pick page 5 next (ahead of 3 & 4)!
		gates.get(1)!();
		await startedPromises.get(5);
		assert.equal(startOrder[2], 5, `expected page 5 promoted to index 2, got ${startOrder.join(",")}`);

		// Release page 5 -> waitForPageCalibration(5) MUST settle while pages 2, 3, 4 are still blocked!
		gates.get(5)!();
		const waitRes = await page5WaitPromise;
		assert.equal(waitRes.status, "ready");
		assert.equal(waitRes.index?.entries["images/p5.png"]?.label, "Fig. 5a");

		// Mid-flight GET /paper/document shows incremental progress (2 completed, 3 remaining).
		const midRes = await getPaperDocument(new Request(`http://localhost/api/chats/${chatA.id}/paper/document`), {
			params: Promise.resolve({ id: chatA.id }),
		});
		const midBody = (await midRes.json()) as {
			figures: Array<{ page: number; items: Array<{ label?: string; status: string }> }>;
			figureCalibration: { status: string; completedPages: number; inFlightPages: number };
		};
		assert.equal(midBody.figureCalibration.status, "running");
		assert.equal(midBody.figureCalibration.completedPages, 2);
		assert.equal(midBody.figures.find((g) => g.page === 5)?.items[0]?.label, "Fig. 5a");
		assert.equal(midBody.figures.find((g) => g.page === 2)?.items[0]?.status, "unverified");

		// Unblock remaining pages 2, 3, 4 and wait for full completion.
		gates.get(2)!();
		gates.get(3)!();
		gates.get(4)!();
		await waitForPaperFigureCalibrationIdle({ chatId: chatA.id, artifacts });

		assert.equal(totalCalls, 5, "single-flight must execute exactly 1 vision call per page across concurrent sessions");
		assert.ok(maxConcurrent <= 2, `concurrency must stay bounded <= 2, observed ${maxConcurrent}`);

		// Cross-session reuse: brand-new session C bound to same cacheKey triggers ZERO vision calls.
		const chatC = chatStore.createChat("Session C", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "5p.pdf" },
			status: "ready",
			artifacts,
		});
		const resC = await getPaperDocument(new Request(`http://localhost/api/chats/${chatC.id}/paper/document`), {
			params: Promise.resolve({ id: chatC.id }),
		});
		const bodyC = (await resC.json()) as {
			figureCalibration: { status: string; completedPages: number; totalPages: number };
			figures: Array<{ page: number; items: Array<{ label?: string }> }>;
		};
		assert.equal(bodyC.figureCalibration.status, "completed");
		assert.equal(bodyC.figureCalibration.completedPages, 5);
		assert.equal(bodyC.figures.length, 5);
		assert.equal(totalCalls, 5, "cross-session reuse must spend zero additional vision calls");
	});

	it("respects AbortSignal and timeout on waitForPageCalibration without crashing background flight", async () => {
		const archive = seedArchiveWithImages({
			title: "Abort Timeout Paper",
			pages: [{ page: 1, imageFiles: ["slow.png"], markdown: "![](images/slow.png)\n\nFig. 1: Slow." }],
		});
		const artifacts = {
			markdownPath: archive.markdownPath,
			pagesJsonPath: archive.pagesJsonPath,
			imagesDir: archive.imagesDir,
			cacheKey: archive.cacheKey,
			pageCount: 1,
		};
		const chat = chatStore.createChat("Slow Paper", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "slow.pdf" },
			status: "ready",
			artifacts,
		});

		let release!: () => void;
		const gate = new Promise<void>((res) => {
			release = res;
		});
		const faux = createFauxCore({});
		faux.setResponses([
			async () => {
				await gate;
				return fauxAssistantMessage([
					fauxText(
						JSON.stringify({
							figures: [{ path: "images/slow.png", category: "figure", label: "Fig. 1a", summary: "Slow fig", status: "verified" }],
						}),
					),
				]);
			},
		]);
		paperFigureVisionEngineOverride.current = async () => ({
			ok: true,
			engine: { model: faux.getModel(), streamFn: faux.streamSimple, level: "off" },
			modelId: "faux:slow",
			tier: "vision",
		});

		const doc = await loadPaperDocument(artifacts);
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 15);
		const abortedRes = await waitForPageCalibration({ chatId: chat.id, artifacts, chatStore }, doc, 1, {
			signal: ac.signal,
		});
		assert.equal(abortedRes.status, "aborted");

		const timedOutRes = await waitForPageCalibration({ chatId: chat.id, artifacts, chatStore }, doc, 1, {
			timeoutMs: 15,
		});
		assert.equal(timedOutRes.status, "timeout");

		release();
		await waitForPaperFigureCalibrationIdle({ chatId: chat.id, artifacts });
		const finalRes = await waitForPageCalibration({ chatId: chat.id, artifacts, chatStore }, doc, 1);
		assert.equal(finalRes.status, "ready");
		assert.equal(finalRes.index?.entries["images/slow.png"]?.label, "Fig. 1a");
	});

	it("aborts in-flight calibration and removes figures.json when deleting a MinerU archive", async () => {
		const { deleteMineruCacheEntry } = await import("../src/agent/subagents/mineru.ts");
		const archive = seedArchiveWithImages({
			title: "Delete Archive Paper",
			pages: [{ page: 1, imageFiles: ["p1.png"], markdown: "![](images/p1.png)\n\nFig. 1: Test." }],
		});
		const archDir = path.dirname(archive.markdownPath);
		fs.writeFileSync(path.join(archDir, "figures.json"), JSON.stringify({ version: 1, entries: {} }));

		const deleted = await deleteMineruCacheEntry(archive.cacheKey, PATHS.mineruCache);
		assert.equal(deleted, true);
		assert.equal(fs.existsSync(archDir), false);
		assert.equal(fs.existsSync(path.join(archDir, "figures.json")), false);
	});
});

describe("Ticket 02: Paper Agent figure grounding & show_image guards", () => {
	it("paper_outline includes canonical label, status, summary, and path from Figure Index and excludes decorative images", async () => {
		const archive = seedArchiveWithImages({
			title: "Outline Figure Index Paper",
			pages: [
				{
					page: 1,
					imageFiles: ["logo.png", "p1_a.png", "p1_b.png"],
					markdown: [
						"## 1 Results",
						"",
						"![](images/logo.png)",
						"",
						"![](images/p1_a.png)",
						"",
						"![](images/p1_b.png)",
					].join("\n"),
				},
				{
					page: 2,
					imageFiles: ["uncal.png"],
					markdown: ["## 2 Discussion", "", "![](images/uncal.png)"].join("\n"),
				},
			],
		});

		const artifacts = {
			markdownPath: archive.markdownPath,
			pagesJsonPath: archive.pagesJsonPath,
			imagesDir: archive.imagesDir,
			pageCount: 2,
			tier: "standard" as const,
			cacheKey: archive.cacheKey,
		};

		const chat = chatStore.createChat("Outline Grounding", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "outline.pdf" },
			status: "ready",
			artifacts,
		});

		const { mutatePaperFigureIndex } = await import("../src/agent/subagents/paper-figures.ts");
		await mutatePaperFigureIndex({ chatId: chat.id, artifacts, chatStore }, () => ({
			version: 1,
			updatedAt: new Date().toISOString(),
			entries: {
				"images/logo.png": {
					id: "fig-logo",
					page: 1,
					path: "images/logo.png",
					category: "decorative",
					keys: [],
					summary: "Journal header logo",
					status: "verified",
					source: "vision",
				},
				"images/p1_a.png": {
					id: "fig-1d",
					page: 1,
					path: "images/p1_a.png",
					category: "figure",
					label: "Fig. 1d",
					primaryKey: "fig:1d",
					parentKey: "fig:1",
					keys: ["fig:1d"],
					summary: "Accuracy bar chart across four benchmarks",
					status: "verified",
					source: "vision",
				},
				"images/p1_b.png": {
					id: "fig-1b",
					page: 1,
					path: "images/p1_b.png",
					category: "figure",
					label: "Fig. 1b",
					primaryKey: "fig:1b",
					parentKey: "fig:1",
					keys: ["fig:1b"],
					summary: "Encoder block diagram with residual path",
					status: "verified",
					source: "vision",
				},
			},
			pages: {
				"1": { page: 1, status: "completed", updatedAt: new Date().toISOString() },
			},
		}));

		const { createPaperTools } = await import("../src/agent/tools/paper.ts");
		const tools = createPaperTools({
			chatId: chat.id,
			chatStore,
			jobStore: { list: () => [], get: () => null, create: () => { throw new Error("unused"); }, update: () => {}, delete: () => false } as never,
			spawn: () => {},
		});

		const res = await tools.paper_outline!.execute!("tc-outline", {});
		const text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("");

		assert.ok(text.includes("Fig. 1b"), "includes canonical label Fig. 1b");
		assert.ok(text.includes("Fig. 1d"), "includes canonical label Fig. 1d");
		assert.ok(text.includes("verified"), "includes verification status");
		assert.ok(text.includes("Encoder block diagram with residual path"), "includes summary");
		assert.ok(text.includes("p1_b.png"), "includes path");
		assert.equal(text.includes("logo.png"), false, "excludes decorative image path");
		assert.equal(text.includes("Journal header logo"), false, "excludes decorative image summary");
		assert.ok(text.includes("unverified"), "degrades uncalibrated page 2 figure honestly");
		assert.ok(text.includes("uncal.png"), "includes uncalibrated figure path");
	});

	it("paper_read prioritizes and awaits in-flight page calibration, returns verified metadata, and excludes decorative images", async () => {
		const archive = seedArchiveWithImages({
			title: "Read Priority Wait Paper",
			pages: [
				{
					page: 1,
					imageFiles: ["p1_slow.png"],
					markdown: ["## 1 Intro", "", "Intro text.", "", "![](images/p1_slow.png)"].join("\n"),
				},
				{
					page: 2,
					imageFiles: ["p2_logo.png", "p2_fig.png"],
					markdown: ["## 2 Method", "", "Method text.", "", "![](images/p2_logo.png)", "", "![](images/p2_fig.png)"].join("\n"),
				},
			],
		});
		const artifacts = {
			markdownPath: archive.markdownPath,
			pagesJsonPath: archive.pagesJsonPath,
			imagesDir: archive.imagesDir,
			pageCount: 2,
			tier: "standard" as const,
			cacheKey: archive.cacheKey,
		};
		const chat = chatStore.createChat("Read Priority Wait", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "read.pdf" },
			status: "ready",
			artifacts,
		});

		let releasePage1!: () => void;
		const page1Gate = new Promise<void>((r) => {
			releasePage1 = r;
		});
		const faux = createFauxCore({});
		const seenPages: number[] = [];
		const pageHandler = async (context: TranscriptContext) => {
			const userMsg = context.messages.find((m) => m.role === "user")!;
			const parts = Array.isArray(userMsg.content) ? userMsg.content : [];
			const text = parts
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			const page = Number.parseInt(/Target page:\s*(\d+)/.exec(text)![1]!, 10);
			seenPages.push(page);
			if (page === 1) {
				await page1Gate;
				return fauxAssistantMessage([
					fauxText(
						JSON.stringify({
							figures: [{ path: "images/p1_slow.png", category: "figure", label: "Fig. 1", summary: "Slow intro figure", status: "verified" }],
						}),
					),
				]);
			}
			return fauxAssistantMessage([
				fauxText(
					JSON.stringify({
						figures: [
							{ path: "images/p2_logo.png", category: "decorative", summary: "Publisher badge", status: "verified" },
							{ path: "images/p2_fig.png", category: "figure", label: "Fig. 2a", summary: "Pipeline overview diagram", status: "verified" },
						],
					}),
				),
			]);
		};
		faux.setResponses([pageHandler, pageHandler]);
		paperFigureVisionEngineOverride.current = async () => ({
			ok: true,
			engine: { model: faux.getModel(), streamFn: faux.streamSimple, level: "off" },
			modelId: "faux:vision",
			tier: "vision",
		});

		const { loadPaperDocument } = await import("../src/agent/tools/paper-document.ts");
		const { startPaperFigureCalibration, waitForPaperFigureCalibrationIdle, readPaperFigureIndex } = await import("../src/agent/subagents/paper-figures.ts");
		const doc = await loadPaperDocument(artifacts);
		// Start background calibration with maxConcurrency=1 so page 1 is running and page 2 is queued
		const started = await startPaperFigureCalibration({ chatId: chat.id, artifacts, chatStore }, doc, { maxConcurrency: 1 });
		assert.equal(started.started, true, `expected calibration to start, got: ${JSON.stringify(started.snapshot)}`);

		const { createPaperTools } = await import("../src/agent/tools/paper.ts");
		const tools = createPaperTools({
			chatId: chat.id,
			chatStore,
			jobStore: { list: () => [], get: () => null, create: () => { throw new Error("unused"); }, update: () => {}, delete: () => false } as never,
			spawn: () => {},
		});

		// Release page 1 shortly after calling paper_read(page 2)
		setTimeout(() => releasePage1(), 30);
		const res = await tools.paper_read!.execute!("tc-read", { pageStart: 2, pageEnd: 2 });
		const idxAfter = await readPaperFigureIndex({ chatId: chat.id, artifacts, chatStore });
		assert.equal(idxAfter?.pages["2"]?.status, "completed", `page 2 status: ${JSON.stringify(idxAfter?.pages["2"])}`);
		const text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("");

		const figuresFooter = text.split("\n---\n")[1] ?? "";
		assert.ok(text.includes("Method text."));
		assert.ok(figuresFooter.includes("Fig. 2a"), `includes calibrated label Fig. 2a, got:\n${text}`);
		assert.ok(figuresFooter.includes("verified"), "includes verified status");
		assert.ok(figuresFooter.includes("Pipeline overview diagram"), "includes visual summary");
		assert.ok(figuresFooter.includes("p2_fig.png"), "includes path");
		assert.equal(figuresFooter.includes("p2_logo.png"), false, "excludes decorative logo from Figures footer");
		assert.equal(figuresFooter.includes("Publisher badge"), false, "excludes decorative summary");

		await waitForPaperFigureCalibrationIdle({ chatId: chat.id, artifacts });
	});

	it("show_image supports figureId/label resolution, rejects decorative images, enforces Guard 1 conflict block with correction, and Guard 2 range/parent rules", async () => {
		const archive = seedArchiveWithImages({
			title: "Show Image Guards 1 & 2",
			pages: [
				{
					page: 1,
					imageFiles: ["logo.png", "fig1a.png", "fig1b.png", "fig1d.png", "fig5df.png"],
					markdown: [
						"![](images/logo.png)",
						"![](images/fig1a.png)",
						"![](images/fig1b.png)",
						"![](images/fig1d.png)",
						"![](images/fig5df.png)",
					].join("\n\n"),
				},
			],
		});
		const artifacts = {
			markdownPath: archive.markdownPath,
			pagesJsonPath: archive.pagesJsonPath,
			imagesDir: archive.imagesDir,
			pageCount: 1,
			tier: "standard" as const,
			cacheKey: archive.cacheKey,
		};
		const chat = chatStore.createChat("Guards 1 & 2", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "guards12.pdf" },
			status: "ready",
			artifacts,
		});

		const { mutatePaperFigureIndex } = await import("../src/agent/subagents/paper-figures.ts");
		await mutatePaperFigureIndex({ chatId: chat.id, artifacts, chatStore }, () => ({
			version: 1,
			updatedAt: new Date().toISOString(),
			entries: {
				"images/logo.png": {
					id: "fig_logo",
					page: 1,
					path: "images/logo.png",
					category: "decorative",
					keys: [],
					summary: "Journal header logo",
					status: "verified",
					source: "vision",
				},
				"images/fig1a.png": {
					id: "fig_1a_id",
					page: 1,
					path: "images/fig1a.png",
					category: "figure",
					label: "Fig. 1a",
					primaryKey: "fig:1a",
					parentKey: "fig:1",
					keys: ["fig:1a"],
					summary: "Overall system input",
					status: "verified",
					source: "vision",
				},
				"images/fig1b.png": {
					id: "fig_1b_id",
					page: 1,
					path: "images/fig1b.png",
					category: "figure",
					label: "Fig. 1b",
					primaryKey: "fig:1b",
					parentKey: "fig:1",
					keys: ["fig:1b"],
					summary: "Encoder block diagram",
					status: "verified",
					source: "vision",
				},
				"images/fig1d.png": {
					id: "fig_1d_id",
					page: 1,
					path: "images/fig1d.png",
					category: "figure",
					label: "Fig. 1d",
					primaryKey: "fig:1d",
					parentKey: "fig:1",
					keys: ["fig:1d"],
					summary: "Accuracy comparison bar chart",
					status: "verified",
					source: "vision",
				},
				"images/fig5df.png": {
					id: "fig_5df_id",
					page: 1,
					path: "images/fig5df.png",
					category: "figure",
					label: "Fig. 5d–f",
					primaryKey: "fig:5d-f",
					parentKey: "fig:5",
					keys: ["fig:5d-f", "fig:5d", "fig:5e", "fig:5f"],
					summary: "Ablation spectra d to f",
					status: "verified",
					source: "vision",
				},
			},
			pages: {
				"1": { page: 1, status: "completed", updatedAt: new Date().toISOString() },
			},
		}));

		const { createPaperTools } = await import("../src/agent/tools/paper.ts");
		const tools = createPaperTools({
			chatId: chat.id,
			chatStore,
			jobStore: { list: () => [], get: () => null, create: () => { throw new Error("unused"); }, update: () => {}, delete: () => false } as never,
			spawn: () => {},
		});

		// 1. Resolve by canonical label via figureId
		const resById = await tools.show_image!.execute!("tc-1", { figureId: "Fig. 1d", caption: "Fig. 1d 准确率" });
		assert.equal(Boolean(resById.isError), false, "figureId resolution succeeds");
		assert.ok((resById.details as { path: string; snapshotId: string }).path.endsWith("fig1d.png"));
		assert.ok((resById.details as { snapshotId: string }).snapshotId);

		const snapshotsBeforeBlocked = Object.keys(chatStore.getChat(chat.id)?.imageSnapshots ?? {}).length;

		// 2. Decorative guard
		const resDeco = await tools.show_image!.execute!("tc-2", { path: path.join(archive.imagesDir, "logo.png"), caption: "Logo" });
		assert.equal(resDeco.isError, true, "decorative image is rejected");
		const decoText = resDeco.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		assert.ok(decoText.toLowerCase().includes("decorative"), "mentions decorative");

		// 3. Guard 1: mismatch conflict hard block + corrective guidance
		const resConflict = await tools.show_image!.execute!("tc-3", {
			path: path.join(archive.imagesDir, "fig1b.png"),
			caption: "图 1d 准确率对比",
		});
		assert.equal(resConflict.isError, true, "mismatched figure caption is rejected");
		const conflictText = resConflict.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		assert.ok(conflictText.includes("Fig. 1b"), "explains actual label Fig. 1b");
		assert.ok(conflictText.includes("Encoder block diagram"), "explains actual summary");
		assert.ok(conflictText.includes("fig1d.png"), "suggests correct path for Fig. 1d");
		assert.ok(conflictText.includes("Accuracy comparison bar chart"), "includes correct summary for Fig. 1d");

		// Ensure blocked calls did not persist snapshots
		assert.equal(Object.keys(chatStore.getChat(chat.id)?.imageSnapshots ?? {}).length, snapshotsBeforeBlocked);

		// 4. Guard 2a: multi-panel range inclusion
		const resRange = await tools.show_image!.execute!("tc-4", {
			path: path.join(archive.imagesDir, "fig5df.png"),
			caption: "图 5e 光谱对比",
		});
		assert.equal(Boolean(resRange.isError), false, "multi-panel range inclusion is allowed");

		// 5. Guard 2b: parent-only soft hint
		const resParent = await tools.show_image!.execute!("tc-5", {
			path: path.join(archive.imagesDir, "fig1a.png"),
			caption: "Fig. 1 整体示意图",
		});
		assert.equal(Boolean(resParent.isError), false, "parent-only citation on single subpanel is allowed");
		const parentText = resParent.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		assert.ok(parentText.includes("Fig. 1a") || parentText.includes("1a"), "includes soft hint to mention subpanel 1a");
	});

	it("show_image Guard 3 blocks unverified/uncertain images until inspected via read or paper_render_page on vision models, allows with honest PDF hint on text-only models, and preserves Markdown export", async () => {
		const archive = seedArchiveWithImages({
			title: "Guard 3 Inspect-Before-Show Paper",
			withPdf: true,
			pages: [
				{ page: 1, imageFiles: ["uncal1.png"], markdown: "![](images/uncal1.png)\n\nText 1." },
				{ page: 2, imageFiles: ["uncert2.png"], markdown: "![](images/uncert2.png)\n\nText 2." },
			],
		});
		const artifacts = {
			markdownPath: archive.markdownPath,
			pagesJsonPath: archive.pagesJsonPath,
			imagesDir: archive.imagesDir,
			pdfPath: archive.pdfPath,
			pageCount: 2,
			tier: "standard" as const,
			cacheKey: archive.cacheKey,
		};

		// Vision-capable session
		const visionChat = chatStore.createChat("Guard 3 Vision", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "g3v.pdf" },
			status: "ready",
			artifacts,
		});
		const { mutatePaperFigureIndex } = await import("../src/agent/subagents/paper-figures.ts");
		await mutatePaperFigureIndex({ chatId: visionChat.id, artifacts, chatStore }, () => ({
			version: 1,
			updatedAt: new Date().toISOString(),
			entries: {
				"images/uncert2.png": {
					id: "fig_uncert2",
					page: 2,
					path: "images/uncert2.png",
					category: "figure",
					label: "Fig. 2",
					primaryKey: "fig:2",
					keys: ["fig:2"],
					summary: "Uncertain noisy plot",
					status: "uncertain",
					source: "vision",
				},
			},
			pages: {
				"2": { page: 2, status: "completed", updatedAt: new Date().toISOString() },
			},
		}));

		const fauxVision = createFauxCore({});
		const visionModel = { ...fauxVision.getModel(), input: ["text", "image"] as ("text" | "image")[] };
		const { createPaperTools } = await import("../src/agent/tools/paper.ts");
		const visionTools = createPaperTools(
			{
				chatId: visionChat.id,
				chatStore,
				jobStore: { list: () => [], get: () => null, create: () => { throw new Error("unused"); }, update: () => {}, delete: () => false } as never,
				spawn: () => {},
			},
			undefined,
			visionModel,
		);

		// Unverified on page 1 -> blocked before read/render
		const blockedUnverified = await visionTools.show_image!.execute!("tc-u1", {
			path: path.join(archive.imagesDir, "uncal1.png"),
			caption: "Fig. 1",
		});
		assert.equal(blockedUnverified.isError, true, "unverified image blocked before read/render");
		const blockedText = blockedUnverified.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		assert.ok(blockedText.includes("read") || blockedText.includes("paper_render_page"), "instructs AI to inspect first");

		// Inspect uncal1.png via read -> now show_image succeeds
		await visionTools.read!.execute!("tc-r1", { path: path.join(archive.imagesDir, "uncal1.png") });
		const allowedAfterRead = await visionTools.show_image!.execute!("tc-u2", {
			path: path.join(archive.imagesDir, "uncal1.png"),
			caption: "Fig. 1",
		});
		assert.equal(Boolean(allowedAfterRead.isError), false, "unverified image allowed after read");

		// Uncertain on page 2 -> blocked before read/render
		const blockedUncertain = await visionTools.show_image!.execute!("tc-u3", {
			path: path.join(archive.imagesDir, "uncert2.png"),
			caption: "Fig. 2",
		});
		assert.equal(blockedUncertain.isError, true, "uncertain image blocked before read/render");

		// Render page 2 via paper_render_page -> now show_image succeeds
		headlessOverride.current = makeFakeHeadless([]);
		await visionTools.paper_render_page!.execute!("tc-rp2", { pages: [2] });
		const allowedAfterRender = await visionTools.show_image!.execute!("tc-u4", {
			path: path.join(archive.imagesDir, "uncert2.png"),
			caption: "Fig. 2",
		});
		assert.equal(Boolean(allowedAfterRender.isError), false, "uncertain image allowed after paper_render_page");

		// Text-only session -> not blocked, returns honest PDF verification hint
		const textChat = chatStore.createChat("Guard 3 TextOnly", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "g3t.pdf" },
			status: "ready",
			artifacts,
		});
		const textModel = { ...fauxVision.getModel(), input: ["text"] as ("text" | "image")[] };
		const textTools = createPaperTools(
			{
				chatId: textChat.id,
				chatStore,
				jobStore: { list: () => [], get: () => null, create: () => { throw new Error("unused"); }, update: () => {}, delete: () => false } as never,
				spawn: () => {},
			},
			undefined,
			textModel,
		);
		const textAllowed = await textTools.show_image!.execute!("tc-t1", {
			path: path.join(archive.imagesDir, "uncal1.png"),
			caption: "Fig. 1",
		});
		assert.equal(Boolean(textAllowed.isError), false, "text-only model is not blocked on unverified image");
		const textHint = textAllowed.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		assert.ok(textHint.includes("Page 1") && textHint.includes("archived original PDF"), "includes honest PDF page cross-check hint when hasPdf=true");

		// External non-PDF paper on text-only session -> does NOT claim an archived original PDF exists
		const extDir = fs.mkdtempSync(path.join(tempDataDir, "ext-nopdf-"));
		const extImgDir = path.join(extDir, "images");
		fs.mkdirSync(extImgDir, { recursive: true });
		fs.writeFileSync(path.join(extImgDir, "ext1.png"), PNG_1X1);
		const extMdPath = path.join(extDir, "paper.md");
		fs.writeFileSync(extMdPath, "# External Paper\n\n![Figure 1](images/ext1.png)\n", "utf8");
		const extChat = chatStore.createChat("Guard 3 TextOnly NoPDF", "paper", {
			source: { kind: "mineru-dir", sourcePath: extDir, label: "ext-nopdf" },
			status: "ready",
			artifacts: {
				markdownPath: extMdPath,
				imagesDir: extImgDir,
				title: "External Paper",
			},
		});
		const extTools = createPaperTools(
			{
				chatId: extChat.id,
				chatStore,
				jobStore: { list: () => [], get: () => null, create: () => { throw new Error("unused"); }, update: () => {}, delete: () => false } as never,
				spawn: () => {},
			},
			undefined,
			textModel,
		);
		const extAllowed = await extTools.show_image!.execute!("tc-t2", {
			path: path.join(extImgDir, "ext1.png"),
			caption: "Fig. 1",
		});
		assert.equal(Boolean(extAllowed.isError), false, "text-only model is not blocked on non-PDF unverified image");
		const extHint = extAllowed.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		assert.ok(!extHint.includes("archived original PDF"), "does not claim archived original PDF when !doc.hasPdf");
		assert.ok(extHint.includes("source paper"), "uses honest non-PDF source paper phrasing when !doc.hasPdf");
	});

	it("Paper Agent prompt includes Figure Index guidance, agent recovers from Guard 1 mismatch, Markdown export stays compatible, and Teach show_image is unaffected", async () => {
		const archive = seedArchiveWithImages({
			title: "End-to-End Paper Grounding",
			pages: [
				{
					page: 1,
					imageFiles: ["fig1b.png", "fig1d.png"],
					markdown: "![](images/fig1b.png)\n\n![](images/fig1d.png)",
				},
			],
		});
		const artifacts = {
			markdownPath: archive.markdownPath,
			pagesJsonPath: archive.pagesJsonPath,
			imagesDir: archive.imagesDir,
			pageCount: 1,
			tier: "standard" as const,
			cacheKey: archive.cacheKey,
		};
		const chat = chatStore.createChat("E2E Paper Grounding", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "e2e.pdf" },
			status: "ready",
			artifacts,
		});
		const { mutatePaperFigureIndex } = await import("../src/agent/subagents/paper-figures.ts");
		await mutatePaperFigureIndex({ chatId: chat.id, artifacts, chatStore }, () => ({
			version: 1,
			updatedAt: new Date().toISOString(),
			entries: {
				"images/fig1b.png": {
					id: "fig_1b",
					page: 1,
					path: "images/fig1b.png",
					category: "figure",
					label: "Fig. 1b",
					primaryKey: "fig:1b",
					parentKey: "fig:1",
					keys: ["fig:1b"],
					summary: "Architecture diagram",
					status: "verified",
					source: "vision",
				},
				"images/fig1d.png": {
					id: "fig_1d",
					page: 1,
					path: "images/fig1d.png",
					category: "figure",
					label: "Fig. 1d",
					primaryKey: "fig:1d",
					parentKey: "fig:1",
					keys: ["fig:1d"],
					summary: "Benchmark chart",
					status: "verified",
					source: "vision",
				},
			},
			pages: { "1": { page: 1, status: "completed", updatedAt: new Date().toISOString() } },
		}));

		const { createPaperAgent } = await import("../src/agent/teacher-agent.ts");
		const { fauxToolCall } = await import("@earendil-works/pi-ai");
		const faux = createFauxCore({});
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("show_image", { path: path.join(archive.imagesDir, "fig1b.png"), caption: "Fig. 1d Benchmark" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("show_image", { path: path.join(archive.imagesDir, "fig1d.png"), caption: "Fig. 1d Benchmark" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("已展示 Fig. 1d。")]),
		]);

		const agent = createPaperAgent(
			{
				chatId: chat.id,
				chatStore,
				jobStore: { list: () => [], get: () => null, create: () => { throw new Error("unused"); }, update: () => {}, delete: () => false } as never,
				spawn: () => {},
			},
			{ engine: { model: faux.getModel(), streamFn: faux.streamSimple, level: "off" } },
		);

		assert.ok(agent.state.systemPrompt.includes("Figure Index"), "Paper system prompt mentions Figure Index");
		assert.ok(agent.state.systemPrompt.includes("decorative"), "Paper system prompt warns against decorative images");

		await agent.prompt("讲解 Fig. 1d");
		const toolResults = agent.state.messages.filter((m) => m.role === "toolResult");
		assert.equal(toolResults.length, 2);
		assert.equal(toolResults[0]!.isError, true, "first mismatched show_image is blocked");
		assert.equal(toolResults[1]!.isError, false, "corrected show_image succeeds");

		// Markdown export compatibility
		const { sessionMarkdown } = await import("../src/core/session-markdown.ts");
		const exportedMd = sessionMarkdown(agent.state.messages as unknown as Parameters<typeof sessionMarkdown>[0], { title: chat.title });
		assert.ok(exportedMd.includes("Fig. 1d Benchmark"), "Markdown export preserves show_image caption");
		assert.ok(exportedMd.includes("fig1d.png"), "Markdown export preserves show_image path");

		// Non-paper (Teach) show_image remains unaffected
		const { createShowImageTool } = await import("../src/agent/tools/show-image.ts");
		const teachChat = chatStore.createChat("Teach Chat");
		const teachShowImage = createShowImageTool({ chatId: teachChat.id, chatStore });
		const teachRes = await teachShowImage.execute!("tc-teach", {
			path: path.join(archive.imagesDir, "fig1b.png"),
			caption: "Fig. 1d",
		});
		assert.equal(Boolean(teachRes.isError), false, "Teach mode show_image is completely unaffected");
	});
});

describe("Manual figure override and recalibration controls (Ticket 04)", () => {
	it("POST /api/chats/:id/paper/figures/calibrate recalibrates full doc preserving manual entries, overrides single page when page is given, and returns 503 without destroying index when no vision model is available", async () => {
		const { POST: postCalibrate } = await import("../app/api/chats/[id]/paper/figures/calibrate/route.ts");
		const archive = seedArchiveWithImages({
			title: "Recalibrate Paper",
			pages: [
				{ page: 1, imageFiles: ["p1.png"], markdown: "![](images/p1.png)\n\nFig. 1: First." },
				{ page: 2, imageFiles: ["p2.png"], markdown: "![](images/p2.png)\n\nFig. 2: Second." },
			],
		});
		const artifacts = {
			markdownPath: archive.markdownPath,
			pagesJsonPath: archive.pagesJsonPath,
			imagesDir: archive.imagesDir,
			cacheKey: archive.cacheKey,
			pageCount: 2,
		};
		const chat = chatStore.createChat("Recalibrate Paper", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "recal.pdf" },
			status: "ready",
			artifacts,
		});

		// Seed initial figures.json with a manual entry on page 1 and an auto entry on page 2
		const archDir = path.dirname(archive.markdownPath);
		fs.writeFileSync(
			path.join(archDir, "figures.json"),
			JSON.stringify({
				version: 1,
				updatedAt: "2026-12-03T00:00:00.000Z",
				entries: {
					"images/p1.png": {
						id: stableFigureId("images/p1.png"),
						page: 1,
						path: "images/p1.png",
						category: "figure",
						label: "Fig. 1a",
						primaryKey: "fig:1a",
						parentKey: "fig:1",
						keys: ["fig:1a"],
						summary: "Manual summary on page 1",
						status: "verified",
						source: "manual",
					},
					"images/p2.png": {
						id: stableFigureId("images/p2.png"),
						page: 2,
						path: "images/p2.png",
						category: "figure",
						label: "Fig. 2a",
						primaryKey: "fig:2a",
						parentKey: "fig:2",
						keys: ["fig:2a"],
						summary: "Old auto summary on page 2",
						status: "verified",
						source: "vision",
					},
				},
				pages: {
					"1": { page: 1, status: "completed", model: "old:model", updatedAt: "2026-12-03T00:00:00.000Z" },
					"2": { page: 2, status: "completed", model: "old:model", updatedAt: "2026-12-03T00:00:00.000Z" },
				},
			}),
		);

		// 1. Unavailable vision model returns 503 with clear error and does not destroy existing figures.json
		paperFigureVisionEngineOverride.current = async () => ({
			ok: false,
			code: "no_vision_model",
			reason: "未配置支持图像输入的视觉模型。",
		});
		const unavailRes = await postCalibrate(
			new Request("http://localhost/api/chats/x/paper/figures/calibrate", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(unavailRes.status, 503);
		const unavailBody = await unavailRes.json();
		assert.match(unavailBody.error, /视觉模型/);
		const preservedRaw = JSON.parse(fs.readFileSync(path.join(archDir, "figures.json"), "utf8"));
		assert.equal(preservedRaw.entries["images/p1.png"].summary, "Manual summary on page 1");

		// 2. Full-doc recalibration preserves manual entry on page 1, updates auto entry on page 2
		const faux = createFauxCore({});
		const respondByPage = (ctx: TranscriptContext) => {
			const promptText = JSON.stringify(ctx.messages);
			if (promptText.includes("Target page: 1 of")) {
				return fauxAssistantMessage([
					fauxText(
						JSON.stringify({
							figures: [{ path: "images/p1.png", category: "figure", label: "Fig. 1b", summary: "Model tried overwrite", status: "verified" }],
						}),
					),
				]);
			}
			return fauxAssistantMessage([
				fauxText(
					JSON.stringify({
						figures: [{ path: "images/p2.png", category: "figure", label: "Fig. 2b", summary: "Updated auto summary on page 2", status: "verified" }],
					}),
				),
			]);
		};
		faux.setResponses([respondByPage, respondByPage]);
		paperFigureVisionEngineOverride.current = async () => ({
			ok: true,
			engine: { model: faux.getModel(), streamFn: faux.streamSimple, level: "off" },
			modelId: "faux:recal",
			tier: "vision",
		});

		const fullRes = await postCalibrate(
			new Request("http://localhost/api/chats/x/paper/figures/calibrate", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(fullRes.status, 200);
		await waitForPaperFigureCalibrationIdle({ chatId: chat.id, artifacts });

		const afterFull = JSON.parse(fs.readFileSync(path.join(archDir, "figures.json"), "utf8"));
		assert.equal(afterFull.entries["images/p1.png"].source, "manual");
		assert.equal(afterFull.entries["images/p1.png"].label, "Fig. 1a");
		assert.equal(afterFull.entries["images/p1.png"].summary, "Manual summary on page 1");
		assert.equal(afterFull.entries["images/p2.png"].source, "vision");
		assert.equal(afterFull.entries["images/p2.png"].label, "Fig. 2b");

		// 3. Single-page recalibration for page 1 explicitly overrides the manual entry on page 1
		faux.setResponses([
			() =>
				fauxAssistantMessage([
					fauxText(
						JSON.stringify({
							figures: [{ path: "images/p1.png", category: "figure", label: "Fig. 1c", summary: "Single-page override", status: "verified" }],
						}),
					),
				]),
		]);
		const pageRes = await postCalibrate(
			new Request("http://localhost/api/chats/x/paper/figures/calibrate", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ page: 1 }),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(pageRes.status, 200);
		await waitForPaperFigureCalibrationIdle({ chatId: chat.id, artifacts });

		const afterPage1 = JSON.parse(fs.readFileSync(path.join(archDir, "figures.json"), "utf8"));
		assert.equal(afterPage1.entries["images/p1.png"].source, "vision");
		assert.equal(afterPage1.entries["images/p1.png"].label, "Fig. 1c");
		assert.equal(afterPage1.entries["images/p1.png"].summary, "Single-page override");
	});

	it("PATCH /api/chats/:id/paper/figures validates path boundaries, persists manual label/summary/decorative/reset to figures.json, and reflects immediately in GET /document", async () => {
		const { PATCH: patchFigure } = await import("../app/api/chats/[id]/paper/figures/route.ts");
		const archive = seedArchiveWithImages({
			title: "Patch Archive Paper",
			pages: [
				{ page: 1, imageFiles: ["imgA.png", "imgB.png"], markdown: "![](images/imgA.png)\n\n![](images/imgB.png)\n\nFig. 1: Pair." },
			],
		});
		const artifacts = {
			markdownPath: archive.markdownPath,
			pagesJsonPath: archive.pagesJsonPath,
			imagesDir: archive.imagesDir,
			cacheKey: archive.cacheKey,
			pageCount: 1,
		};
		const chat = chatStore.createChat("Patch Archive Paper", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "patch.pdf" },
			status: "ready",
			artifacts,
		});

		// Reject path traversal
		const traversalRes = await patchFigure(
			new Request("http://localhost/api/chats/x/paper/figures", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ path: "../outside.png", label: "Fig. 1a" }),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(traversalRes.status, 400);

		// Reject unknown figure path not in document
		const missingFigRes = await patchFigure(
			new Request("http://localhost/api/chats/x/paper/figures", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ path: "images/does-not-exist.png", label: "Fig. 1a" }),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(missingFigRes.status, 404);

		// Manual edit label (range) + summary
		const editRes = await patchFigure(
			new Request("http://localhost/api/chats/x/paper/figures", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					path: "images/imgA.png",
					label: "Fig. 5d–f",
					summary: "Manual range summary",
				}),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(editRes.status, 200);
		const editBody = await editRes.json();
		assert.equal(editBody.entry.source, "manual");
		assert.equal(editBody.entry.status, "verified");
		assert.equal(editBody.entry.label, "Fig. 5d–f");
		assert.equal(editBody.entry.parentKey, "fig:5");
		assert.deepEqual(editBody.entry.keys, ["fig:5d-f", "fig:5d", "fig:5e", "fig:5f"]);

		// Verify GET /document reflects it immediately without needing recalibration
		paperFigureVisionEngineOverride.current = async () => ({
			ok: false,
			code: "no_vision_model",
			reason: "none",
		});
		const docRes1 = await getPaperDocument(new Request("http://localhost/api/chats/x/paper/document"), {
			params: Promise.resolve({ id: chat.id }),
		});
		const docBody1 = await docRes1.json();
		const figA1 = docBody1.figures[0].items.find((i: { path: string }) => i.path === "images/imgA.png");
		assert.equal(figA1.label, "Fig. 5d–f");
		assert.equal(figA1.summary, "Manual range summary");
		assert.equal(figA1.source, "manual");
		assert.equal(figA1.status, "verified");

		// Mark imgB as decorative -> moves to ignoredFigures
		const decoRes = await patchFigure(
			new Request("http://localhost/api/chats/x/paper/figures", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ path: "images/imgB.png", decorative: true }),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(decoRes.status, 200);
		const docRes2 = await getPaperDocument(new Request("http://localhost/api/chats/x/paper/document"), {
			params: Promise.resolve({ id: chat.id }),
		});
		const docBody2 = await docRes2.json();
		assert.equal(docBody2.figures[0].items.length, 1);
		assert.equal(docBody2.ignoredFigures.length, 1);
		assert.equal(docBody2.ignoredFigures[0].path, "images/imgB.png");
		assert.equal(docBody2.ignoredFigures[0].source, "manual");

		// Restore imgB from decorative -> returns to main figures
		const restoreRes = await patchFigure(
			new Request("http://localhost/api/chats/x/paper/figures", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ path: "images/imgB.png", decorative: false }),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(restoreRes.status, 200);
		const docRes3 = await getPaperDocument(new Request("http://localhost/api/chats/x/paper/document"), {
			params: Promise.resolve({ id: chat.id }),
		});
		const docBody3 = await docRes3.json();
		assert.equal(docBody3.figures[0].items.length, 2);
		assert.equal(docBody3.ignoredFigures.length, 0);

		// Reset imgA -> returns to heuristic/unverified
		const resetRes = await patchFigure(
			new Request("http://localhost/api/chats/x/paper/figures", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ path: "images/imgA.png", reset: true }),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(resetRes.status, 200);
		const docRes4 = await getPaperDocument(new Request("http://localhost/api/chats/x/paper/document"), {
			params: Promise.resolve({ id: chat.id }),
		});
		const docBody4 = await docRes4.json();
		const figA4 = docBody4.figures[0].items.find((i: { path: string }) => i.path === "images/imgA.png");
		assert.equal(figA4.source, "heuristic");
		assert.equal(figA4.status, "unverified");
	});

	it("PATCH /api/chats/:id/paper/figures persists external paper edits to ChatRecord.paper.figureIndex without touching external folder", async () => {
		const { PATCH: patchFigure } = await import("../app/api/chats/[id]/paper/figures/route.ts");
		const extDir = fs.mkdtempSync(path.join(tempDataDir, "ext-patch-"));
		const imagesDir = path.join(extDir, "images");
		fs.mkdirSync(imagesDir, { recursive: true });
		fs.writeFileSync(path.join(imagesDir, "ext1.png"), PNG_1X1);
		const mdPath = path.join(extDir, "paper.md");
		fs.writeFileSync(mdPath, "# Ext Paper\n\n![](images/ext1.png)\n\nFig. 1: External.\n", "utf8");

		const artifacts = {
			markdownPath: mdPath,
			imagesDir,
			pageCount: 1,
		};
		const chat = chatStore.createChat("Ext Patch Paper", "paper", {
			source: { kind: "mineru-dir", sourcePath: extDir, label: "paper.md" },
			status: "ready",
			artifacts,
		});

		const res = await patchFigure(
			new Request("http://localhost/api/chats/x/paper/figures", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ path: "images/ext1.png", label: "Table 2", summary: "External table" }),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(res.status, 200);
		assert.equal(fs.existsSync(path.join(extDir, "figures.json")), false, "must never write into external dir");
		const updatedChat = chatStore.getChat(chat.id);
		assert.equal(updatedChat?.paper?.figureIndex?.entries["images/ext1.png"]?.label, "Table 2");
		assert.equal(updatedChat?.paper?.figureIndex?.entries["images/ext1.png"]?.primaryKey, "table:2");
		assert.equal(updatedChat?.paper?.figureIndex?.entries["images/ext1.png"]?.source, "manual");
	});
});

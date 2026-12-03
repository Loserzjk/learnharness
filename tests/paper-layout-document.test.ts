import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, it } from "node:test";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "lh-layout-document-"));
process.env.LH_DATA_DIR = root;
const { loadPaperDocument, capturePaperParagraphSnapshot } = await import("../src/agent/tools/paper-document.ts");
const { setFileAccessPolicy } = await import("../src/agent/tools/file-access.ts");
setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
after(() => fs.rm(root, { recursive: true, force: true }));

async function fixture(name: string) {
	const dir = path.join(root, name);
	await fs.mkdir(dir);
	const markdownPath = path.join(dir, "paper.md");
	const pagesJsonPath = path.join(dir, "pages.json");
	const pages = [{ page: 1, markdown: "# Paper\n\nA paragraph begins\n\nin the next column." }];
	await fs.writeFile(markdownPath, pages[0]!.markdown);
	await fs.writeFile(pagesJsonPath, JSON.stringify({ pages }));
	await fs.writeFile(path.join(dir, "blocks.json"), JSON.stringify({
		version: 1, pages: [{ page: 1, width: 600, height: 800 }],
		blocks: [
			{ page: 1, blockIndex: 0, blockType: "heading", bbox: [0.1, 0.05, 0.9, 0.1], markdown: "# Paper" },
			{ page: 1, blockIndex: 1, blockType: "paragraph", bbox: [0.1, 0.8, 0.45, 0.9], markdown: "A paragraph begins" },
			{ page: 1, blockIndex: 2, blockType: "paragraph", bbox: [0.55, 0.1, 0.9, 0.2], markdown: "in the next column.", continuesPrev: true },
		],
	}));
	return { markdownPath, pagesJsonPath };
}

it("new layout-based papers merge continuation regions without losing physical coordinates", async () => {
	const artifacts = await fixture("native");
	const doc = await loadPaperDocument({ ...artifacts, paragraphSource: "layout" });
	assert.deepEqual(doc.paragraphs.map(p => [p.id, p.text]), [["p1", "# Paper"], ["p2", "A paragraph begins in the next column."]]);
	assert.deepEqual(doc.paragraphs[1]!.regions, [
		{ page: 1, blockIndex: 1, blockType: "paragraph", bbox: [0.1, 0.8, 0.45, 0.9] },
		{ page: 1, blockIndex: 2, blockType: "paragraph", bbox: [0.55, 0.1, 0.9, 0.2] },
	]);
	assert.equal(doc.hasLayoutIndex, true);
});

it("historical papers retain every original pN and project precise regions without merging", async () => {
	const artifacts = await fixture("legacy");
	const before = await loadPaperDocument(artifacts);
	assert.deepEqual(before.paragraphs.map(p => [p.id, p.text]), [
		["p1", "# Paper"], ["p2", "A paragraph begins"], ["p3", "in the next column."],
	]);
	assert.equal(before.paragraphs[1]!.regions?.[0]?.blockIndex, 1);
	assert.equal(before.paragraphs[2]!.regions?.[0]?.blockIndex, 2);
});

it("recognizes anchored layout headings without splitting their native paragraph or snapshot", async () => {
	const artifacts = await fixture("anchored-heading");
	const indexPath = path.join(path.dirname(artifacts.markdownPath), "blocks.json");
	const layout = JSON.parse(await fs.readFile(indexPath, "utf8"));
	const heading = '<a id="results"></a>\n## Results';
	layout.blocks[0].markdown = heading;
	await fs.writeFile(indexPath, JSON.stringify(layout));
	const nativeArtifacts = { ...artifacts, paragraphSource: "layout" as const };
	const native = await loadPaperDocument(nativeArtifacts);
	assert.deepEqual(native.sections.map(s => [s.title, s.depth, s.paragraphStart, s.paragraphEnd]), [["Results", 2, 1, 2]]);
	assert.deepEqual(native.paragraphs.map(p => [p.id, p.text, p.sectionTitle]), [
		["p1", heading, "Results"], ["p2", "A paragraph begins in the next column.", "Results"],
	]);
	const paragraphSnapshot = await capturePaperParagraphSnapshot(nativeArtifacts);
	const frozen = await loadPaperDocument({ ...nativeArtifacts, paragraphSnapshot });
	assert.deepEqual(frozen.sections, native.sections);
	assert.deepEqual(frozen.paragraphs.map(p => [p.id, p.text, p.sectionTitle]), native.paragraphs.map(p => [p.id, p.text, p.sectionTitle]));
});

it("projects high-confidence OCR differences without assigning unmatched historical text", async () => {
	const artifacts = await fixture("legacy-ocr");
	const markdown = "The efficiency of the material is significantly improved at room temperature.\n\nThis historical note has no corresponding source region.";
	await fs.writeFile(artifacts.pagesJsonPath, JSON.stringify({ pages: [{ page: 1, markdown }] }));
	await fs.writeFile(path.join(path.dirname(artifacts.markdownPath), "blocks.json"), JSON.stringify({
		version: 1, pages: [{ page: 1, width: 600, height: 800 }], blocks: [
			{ page: 1, blockIndex: 0, blockType: "paragraph", bbox: [0.1, 0.2, 0.45, 0.4], markdown: "The efflciency of the material is significantly improved at roorn temperature." },
		],
	}));
	const doc = await loadPaperDocument(artifacts);
	assert.equal(doc.paragraphs[0]!.regions?.[0]?.blockIndex, 0);
	assert.equal(doc.paragraphs[1]!.regions, undefined);
	assert.deepEqual(doc.paragraphs.map(p => p.text), markdown.split("\n\n"));
});

it("projects repeated historical paragraphs onto successive physical blocks", async () => {
	const artifacts = await fixture("repeated-paragraphs");
	const repeated = "This identical paragraph occurs twice in the source.";
	await fs.writeFile(artifacts.pagesJsonPath, JSON.stringify({ pages: [{ page: 1, markdown: `${repeated}\n\n${repeated}` }] }));
	await fs.writeFile(path.join(path.dirname(artifacts.markdownPath), "blocks.json"), JSON.stringify({
		version: 1, pages: [{ page: 1, width: 600, height: 800 }], blocks: [
			{ page: 1, blockIndex: 0, blockType: "paragraph", bbox: [.1, .1, .4, .2], markdown: repeated },
			{ page: 1, blockIndex: 1, blockType: "paragraph", bbox: [.1, .3, .4, .4], markdown: repeated },
		],
	}));
	const doc = await loadPaperDocument(artifacts);
	assert.deepEqual(doc.paragraphs.map(p => [p.id, p.regions?.[0]?.blockIndex, p.regions?.[0]?.bbox]), [
		["p1", 0, [.1, .1, .4, .2]], ["p2", 1, [.1, .3, .4, .4]],
	]);
});

it("shares a physical region across distinct historical subparagraphs before advancing to the next block", async () => {
	const artifacts = await fixture("shared-physical-block");
	const first = "The first historical paragraph describes the measurement.";
	const second = "The second historical paragraph explains its uncertainty.";
	const third = "The following physical block describes the control.";
	await fs.writeFile(artifacts.pagesJsonPath, JSON.stringify({ pages: [{ page: 1, markdown: `${first}\n\n${second}\n\n${third}` }] }));
	await fs.writeFile(path.join(path.dirname(artifacts.markdownPath), "blocks.json"), JSON.stringify({
		version: 1, pages: [{ page: 1, width: 600, height: 800 }], blocks: [
			{ page: 1, blockIndex: 0, blockType: "paragraph", bbox: [.1, .1, .4, .3], markdown: `${first} ${second}` },
			{ page: 1, blockIndex: 1, blockType: "paragraph", bbox: [.1, .4, .4, .5], markdown: third },
		],
	}));
	const doc = await loadPaperDocument(artifacts);
	assert.deepEqual(doc.paragraphs.map(p => [p.id, p.text, p.regions?.[0]?.blockIndex]), [
		["p1", first, 0], ["p2", second, 0], ["p3", third, 1],
	]);
});

it("snapshots freeze both legacy and layout paragraph boundaries across replacement and repeat capture", async () => {
	const artifacts = { ...await fixture("snapshot"), paragraphSource: "layout" as const };
	const snapshot = await capturePaperParagraphSnapshot(artifacts);
	await fs.writeFile(artifacts.pagesJsonPath, JSON.stringify({ pages: [{ page: 1, markdown: "Replacement text" }] }));
	const frozen = { ...artifacts, paragraphSnapshot: snapshot };
	const doc = await loadPaperDocument(frozen);
	assert.deepEqual(doc.paragraphs.map(p => p.text), ["# Paper", "A paragraph begins in the next column."]);
	assert.deepEqual(await capturePaperParagraphSnapshot(frozen), snapshot);
});

it("frozen cross-page paragraphs keep all continuation regions and section page coverage", async () => {
	const artifacts = { ...await fixture("cross-page-snapshot"), paragraphSource: "layout" as const };
	const dir = path.dirname(artifacts.markdownPath);
	const layout = JSON.parse(await fs.readFile(path.join(dir, "blocks.json"), "utf8"));
	layout.pages.push({ page: 2, width: 600, height: 800 });
	layout.blocks[2].page = 2;
	await fs.writeFile(path.join(dir, "blocks.json"), JSON.stringify(layout));
	const snapshot = await capturePaperParagraphSnapshot(artifacts);
	const doc = await loadPaperDocument({ ...artifacts, paragraphSnapshot: snapshot });
	assert.deepEqual(doc.paragraphs.map(p => p.id), ["p1", "p2"]);
	assert.deepEqual(doc.paragraphs[1]!.regions?.map(r => r.page), [1, 2]);
	assert.equal(doc.sections[0]!.pageEnd, 2);
});

it("reads external MinerU middle JSON in memory with point coordinates and preserves its directory", async () => {
	const artifacts = await fixture("external-middle");
	const dir = path.dirname(artifacts.markdownPath);
	await fs.unlink(path.join(dir, "blocks.json"));
	await fs.writeFile(path.join(dir, "paper_middle.json"), JSON.stringify({ pdf_info: [{ page_idx: 0, page_size: [600, 800], para_blocks: [
		{ type: "text", bbox: [60, 80, 270, 160], lines: [{ spans: [{ type: "text", content: "External paragraph" }] }] },
		{ type: "interline_equation", bbox: [60, 200, 270, 260], lines: [{ spans: [{ type: "interline_equation", content: "x^2" }] }] },
	] }] }));
	const before = await fs.readdir(dir);
	const doc = await loadPaperDocument({ ...artifacts, paragraphSource: "layout" });
	assert.deepEqual(doc.paragraphs.map(p => p.text), ["External paragraph", "$$\nx^2\n$$"]);
	assert.deepEqual(doc.paragraphs[0]!.regions?.[0]?.bbox, [0.1, 0.1, 0.45, 0.2]);
	assert.deepEqual(await fs.readdir(dir), before);
});

it("reads external content-list geometry and associates image/caption regions with its figure", async () => {
	const artifacts = await fixture("external-content-list");
	const dir = path.dirname(artifacts.markdownPath);
	await fs.unlink(path.join(dir, "blocks.json"));
	await fs.mkdir(path.join(dir, "images"));
	await fs.writeFile(path.join(dir, "images/fig.png"), "fixture");
	await fs.writeFile(path.join(dir, "paper_content_list.json"), JSON.stringify([
		{ type: "image", img_path: "images/fig.png", img_caption: ["Fig. 1. Sample"], bbox: [100, 100, 500, 400], page_idx: 0, page_size: [1000, 1000] },
		{ type: "text", text: "Next paragraph", bbox: [100, 500, 500, 600], page_idx: 0, page_size: [1000, 1000] },
	]));
	const doc = await loadPaperDocument({ ...artifacts, paragraphSource: "layout" });
	assert.equal(doc.paragraphs.length, 2);
	assert.deepEqual(doc.figures[0]?.items[0]?.regions?.[0]?.bbox, [0.1, 0.1, 0.5, 0.4]);
	assert.equal(doc.figures[0]?.items[0]?.caption, "Fig. 1. Sample");
});

it("retains standard external image, table and code captions, bodies and footnotes in reading order", async () => {
	const artifacts = await fixture("external-content-fields");
	const dir = path.dirname(artifacts.markdownPath);
	await fs.unlink(path.join(dir, "blocks.json"));
	await fs.writeFile(path.join(dir, "paper_content_list.json"), JSON.stringify([
		{ type: "image", img_path: "images/fig.png", image_caption: ["Fig. 1. First caption", "Second caption"], image_footnote: ["Image footnote"], bbox: [.1, .1, .5, .3], page_idx: 0, page_size: [600, 800] },
		{ type: "table", table_body: "<table><tr><td>42</td></tr></table>", table_caption: ["Table 1. Caption"], table_footnote: ["Table footnote"], bbox: [.1, .4, .5, .6], page_idx: 0, page_size: [600, 800] },
		{ type: "code", code_body: "print(42)", code_caption: ["Example 1"], code_footnote: ["Code footnote"], bbox: [.1, .7, .5, .8], page_idx: 0, page_size: [600, 800] },
	]));
	const before = await fs.readdir(dir);
	const doc = await loadPaperDocument({ ...artifacts, paragraphSource: "layout" });
	assert.deepEqual(doc.paragraphs.map(p => [p.text, p.regions?.[0]?.blockType]), [
		["![](images/fig.png)\n\nFig. 1. First caption\n\nSecond caption\n\nImage footnote", "image"],
		["Table 1. Caption\n\n<table><tr><td>42</td></tr></table>\n\nTable footnote", "table"],
		["Example 1\n\n```\nprint(42)\n```\n\nCode footnote", "code"],
	]);
	assert.deepEqual(await fs.readdir(dir), before);
});

it("preserves heading and list semantics in external layout JSON", async () => {
	const artifacts = await fixture("external-list");
	const dir = path.dirname(artifacts.markdownPath);
	await fs.unlink(path.join(dir, "blocks.json"));
	await fs.writeFile(path.join(dir, "paper_content_list.json"), JSON.stringify([
		{ type: "text", text_level: 1, text: "Results", bbox: [0.1, 0.1, 0.9, 0.2], page_idx: 0, page_size: [600, 800] },
		{ type: "list", bbox: [0.1, 0.3, 0.9, 0.5], page_idx: 0, page_size: [600, 800], content: [
			{ type: "text", index: 2, content: [{ type: "text", content: "First item" }] },
			{ type: "text", index: 3, content: [{ type: "text", content: "Second item" }] },
		] },
	]));
	const doc = await loadPaperDocument({ ...artifacts, paragraphSource: "layout" });
	assert.equal(doc.paragraphs[0]!.regions?.[0]?.blockType, "heading");
	assert.equal(doc.paragraphs[1]!.text, "- First item\n- Second item");
});

it("freezes new session paragraph source at creation and exposes precise document capability", async () => {
	const { resolvePaperCreation } = await import("../src/server/paper.ts");
	const { chatStore } = await import("../src/store/chats.ts");
	const { getPaperDocumentResponse } = await import("../src/server/paper-figures.ts");
	setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
	const artifacts = await fixture("creation");
	const resolution = await resolvePaperCreation({ sourcePath: artifacts.markdownPath });
	assert.equal(resolution.ok, true);
	if (!resolution.ok) return;
	assert.equal(resolution.paper.artifacts?.paragraphSource, "layout");
	const chat = chatStore.createChat("Layout", "paper", resolution.paper);
	const response = await getPaperDocumentResponse(chat.id);
	const payload = await response.json();
	assert.equal(payload.hasLayoutIndex, true);
	assert.equal(payload.canUpgradeLayoutIndex, false);
	assert.equal(payload.canUpgradeLayoutIndexFromCache, false);
	assert.equal(payload.paragraphs.length, 2);
});

it("document capability probes a managed archive without changing historical paragraphs", async () => {
	const { prepareMineruDocument, mineruRunnerOverride } = await import("../src/agent/subagents/mineru.ts");
	const { resolvePaperCreation } = await import("../src/server/paper.ts");
	const { chatStore } = await import("../src/store/chats.ts");
	const { getPaperDocumentResponse } = await import("../src/server/paper-figures.ts");
	setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
	const sourcePath = path.join(root, "managed.pdf");
	await fs.writeFile(sourcePath, "%PDF managed");
	const prepared = await prepareMineruDocument(sourcePath, { enabled: true }, { executor: async request => {
		await fs.mkdir(request.stagingDir, { recursive: true });
		await fs.writeFile(path.join(request.stagingDir, "markdown.md"), "Historical paragraph");
		await fs.writeFile(path.join(request.stagingDir, "pages.json"), JSON.stringify({ pages: [{ page: 1, markdown: "Historical paragraph", images: [] }] }));
		return { ok: true, tier: request.tier, backend: "local", pageCount: 1, imageFiles: [] };
	} });
	assert.ok(prepared.ok);
	const resolution = await resolvePaperCreation({ cacheKey: prepared.cacheKey });
	assert.ok(resolution.ok);
	const chat = chatStore.createChat("Managed", "paper", resolution.paper);
	let available = true;
	let probes = 0;
	mineruRunnerOverride.current = async request => {
		assert.equal(request.mode, "probe-layout");
		probes++;
		return { ok: true, tier: request.tier, backend: "doclib", pageCount: 1, imageFiles: [], layoutAvailable: available };
	};
	try {
		const payload = await (await getPaperDocumentResponse(chat.id)).json();
		assert.equal(payload.hasLayoutIndex, false);
		assert.equal(payload.canUpgradeLayoutIndex, true);
		assert.equal(payload.canUpgradeLayoutIndexFromCache, true);
		assert.deepEqual(payload.paragraphs.map((p: { id: string; text: string }) => [p.id, p.text]), [["p1", "Historical paragraph"]]);
		assert.equal(await fs.stat(path.join(prepared.cacheDir, "blocks.json")).then(() => true, () => false), false);
		available = false;
		const unavailable = await (await getPaperDocumentResponse(chat.id)).json();
		assert.equal(unavailable.canUpgradeLayoutIndexFromCache, false);
		assert.equal(probes, 2);
	} finally { delete mineruRunnerOverride.current; }
});

it("document figures preserve modern nested body and caption regions through fusion", async () => {
	const { resolvePaperCreation } = await import("../src/server/paper.ts");
	const { chatStore } = await import("../src/store/chats.ts");
	const { getPaperDocumentResponse } = await import("../src/server/paper-figures.ts");
	setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
	const artifacts = await fixture("modern-figure");
	const dir = path.dirname(artifacts.markdownPath);
	await fs.unlink(path.join(dir, "blocks.json"));
	await fs.mkdir(path.join(dir, "images"));
	await fs.writeFile(path.join(dir, "images/figure.png"), "fixture");
	await fs.writeFile(path.join(dir, "paper_middle.json"), JSON.stringify({
		extensions: { docvortex_layout: { pages: [{ page_idx: 0, width_pt: 600, height_pt: 800 }] } },
		pages: [{ page_idx: 0, blocks: [{ type: "image", index: 0, bbox: [0.1, 0.2, 0.9, 0.5], content: [
			{ type: "image_body", index: 0, bbox: [0.1, 0.2, 0.9, 0.5], content: "", image_path: "images/figure.png" },
			{ type: "image_caption", index: 1, bbox: [0.1, 0.5, 0.9, 0.6], content: [{ type: "text", content: "Fig. 1. Nested figure" }] },
		] }] }],
	}));
	const resolution = await resolvePaperCreation({ sourcePath: artifacts.markdownPath });
	assert.ok(resolution.ok);
	const chat = chatStore.createChat("Modern figure", "paper", resolution.paper);
	const payload = await (await getPaperDocumentResponse(chat.id)).json();
	assert.equal(payload.figures[0].items[0].caption, "Fig. 1. Nested figure");
	assert.deepEqual(payload.figures[0].items[0].regions.map((r: { blockType: string; bbox: number[] }) => [r.blockType, r.bbox]), [
		["image", [0.1, 0.2, 0.9, 0.5]], ["image", [0.1, 0.2, 0.9, 0.5]], ["caption", [0.1, 0.5, 0.9, 0.6]],
	]);
});

it("figure regions include a preceding shared caption across adjacent image blocks", async () => {
	const artifacts = await fixture("caption-before-images");
	const dir = path.dirname(artifacts.markdownPath);
	await fs.mkdir(path.join(dir, "images"));
	await fs.writeFile(path.join(dir, "images/a.png"), "fixture");
	await fs.writeFile(path.join(dir, "images/b.png"), "fixture");
	await fs.writeFile(path.join(dir, "blocks.json"), JSON.stringify({
		version: 1, pages: [{ page: 1, width: 600, height: 800 }], blocks: [
			{ page: 1, blockType: "caption", blockIndex: 0, bbox: [0.1, 0.1, 0.9, 0.2], markdown: "Fig. 1. Shared caption" },
			{ page: 1, blockType: "image", blockIndex: 1, bbox: [0.1, 0.3, 0.45, 0.5], markdown: "![](images/a.png)", images: ["images/a.png"] },
			{ page: 1, blockType: "image", blockIndex: 2, bbox: [0.55, 0.3, 0.9, 0.5], markdown: "![](images/b.png)", images: ["images/b.png"] },
		],
	}));
	const doc = await loadPaperDocument({ ...artifacts, paragraphSource: "layout" });
	assert.deepEqual(doc.figures[0]!.items.map(f => f.regions?.map(r => r.blockIndex)), [[1, 0], [2, 0]]);
});

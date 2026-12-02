import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { MineruProgress } from "../src/core/mineru.ts";
import { spawnMineruBridge } from "../src/agent/subagents/mineru.ts";

const BRIDGE_SCRIPT_PATH = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../src/agent/subagents/mineru-bridge.py",
);

const PNG_1PX = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
	0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
	0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
	0x42, 0x60, 0x82,
]);

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lh-mineru-stream-")));

after(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

function resolvePythonBin(): string {
	return process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
}

describe("spawnMineruBridge NDJSON streaming & compatibility", () => {
	it("streams progress events in real time before exit and parses final envelope", async () => {
		const stubPath = path.join(root, "stream-stub.py");
		await fs.writeFile(
			stubPath,
			[
				"import json, sys, time",
				"_ = sys.stdin.read()",
				'print(json.dumps({"type": "progress", "stage": "preflight", "label": "Preflight: 10 pages", "total": 10, "unit": "pages"}), flush=True)',
				"time.sleep(0.05)",
				'print(json.dumps({"type": "progress", "stage": "parsing", "label": "Parsing 5/10 pages (50%)", "completed": 5, "total": 10, "unit": "pages", "percent": 50}), flush=True)',
				"time.sleep(0.05)",
				'print(json.dumps({"ok": True, "backend": "doclib", "tier": "standard", "pageCount": 10, "imageFiles": []}), flush=True)',
			].join("\n"),
			"utf8",
		);

		const seen: MineruProgress[] = [];
		const ctx = {
			pythonPath: resolvePythonBin(),
			scriptPath: stubPath,
			onProgress: (p: MineruProgress) => seen.push(p),
		};
		const res = await spawnMineruBridge(
			{
				sourcePath: path.join(root, "dummy.pdf"),
				stagingDir: path.join(root, "staging"),
				tier: "standard",
				preferServer: true,
				autoStartServer: false,
			},
			ctx,
		);

		assert.equal(res.ok, true);
		if (res.ok) {
			assert.equal(res.backend, "doclib");
			assert.equal(res.pageCount, 10);
		}
		assert.equal(seen.length, 2);
		assert.deepEqual(seen[0], {
			stage: "preflight",
			label: "Preflight: 10 pages",
			total: 10,
			unit: "pages",
		});
		assert.deepEqual(seen[1], {
			stage: "parsing",
			label: "Parsing 5/10 pages (50%)",
			completed: 5,
			total: 10,
			unit: "pages",
			percent: 50,
		});
	});

	it("remains backwards-compatible with stubs that emit only a single result envelope", async () => {
		const stubPath = path.join(root, "legacy-stub.py");
		await fs.writeFile(
			stubPath,
			[
				"import json, sys",
				"_ = sys.stdin.read()",
				'print("noisy warning before json")',
				'print(json.dumps({"ok": True, "backend": "local", "tier": "flash", "pageCount": 2, "imageFiles": []}))',
			].join("\n"),
			"utf8",
		);

		const seen: MineruProgress[] = [];
		const res = await spawnMineruBridge(
			{
				sourcePath: path.join(root, "dummy.pdf"),
				stagingDir: path.join(root, "staging-legacy"),
				tier: "flash",
				preferServer: false,
				autoStartServer: false,
			},
			{
				pythonPath: resolvePythonBin(),
				scriptPath: stubPath,
				onProgress: (p: MineruProgress) => seen.push(p),
			} as Parameters<typeof spawnMineruBridge>[1],
		);

		assert.equal(res.ok, true);
		assert.equal(seen.length, 0);
	});
});

async function setupMockDoclibSite(
	siteDir: string,
	opts: { pageCount: number; imageCount: number; callsLogPath: string; assetPngPath: string },
): Promise<void> {
	await fs.mkdir(path.join(siteDir, "mineru", "doclib"), { recursive: true });
	await fs.mkdir(path.join(siteDir, "mineru", "parser"), { recursive: true });
	await fs.mkdir(path.join(siteDir, "docvortex", "document"), { recursive: true });
	await fs.mkdir(path.join(siteDir, "docvortex", "render"), { recursive: true });
	await fs.mkdir(path.join(siteDir, "pypdfium2"), { recursive: true });
	await fs.writeFile(opts.assetPngPath, PNG_1PX);

	await fs.writeFile(
		path.join(siteDir, "pypdfium2", "__init__.py"),
		[
			"class PdfiumError(Exception):",
			"    def __init__(self, msg='', err_code=0):",
			"        super().__init__(msg)",
			"        self.err_code = err_code",
			"class _Raw:",
			"    FPDF_ERR_PASSWORD = 4",
			"    FPDF_ERR_FORMAT = 3",
			"raw = _Raw()",
		].join("\n"),
		"utf8",
	);

	await fs.writeFile(path.join(siteDir, "docvortex", "__init__.py"), "", "utf8");
	await fs.writeFile(path.join(siteDir, "docvortex", "document", "__init__.py"), "", "utf8");
	await fs.writeFile(
		path.join(siteDir, "docvortex", "document", "pdf.py"),
		[
			"import os",
			"class PDFDocument:",
			"    def __init__(self, data):",
			`        self.page_count = int(os.environ.get('MOCK_PDF_PAGES', '${opts.pageCount}'))`,
			"    def __enter__(self): return self",
			"    def __exit__(self, *a): return False",
			"    def close(self): pass",
			"    @classmethod",
			"    def from_image(cls, data): return cls(data)",
		].join("\n"),
		"utf8",
	);

	await fs.writeFile(path.join(siteDir, "mineru", "__init__.py"), "", "utf8");
	await fs.writeFile(
		path.join(siteDir, "mineru", "filetypes.py"),
		[
			"PARSEABLE_EXTENSIONS = {'pdf', 'png', 'docx'}",
			"HTML_EXTENSIONS = {'html'}",
			"IMAGE_EXTENSIONS = {'png', 'jpg'}",
			"def normalize_parse_extension(p): return str(p).rsplit('.', 1)[-1].lower() if '.' in str(p) else ''",
			"def batch_effective_parse_tier(tier, p): return tier if normalize_parse_extension(p) == 'pdf' else 'flash'",
		].join("\n"),
		"utf8",
	);
	await fs.writeFile(
		path.join(siteDir, "mineru", "errors.py"),
		[
			"class MineruError(Exception):",
			"    def __init__(self, code='error', message='err'):",
			"        super().__init__(message)",
			"        self.code = code",
			"        self.message = message",
			"class ServerNotRunningError(MineruError): pass",
			"class InvalidRequestError(MineruError): pass",
		].join("\n"),
		"utf8",
	);
	await fs.writeFile(path.join(siteDir, "mineru", "doclib", "__init__.py"), "", "utf8");
	await fs.writeFile(
		path.join(siteDir, "mineru", "doclib", "types.py"),
		[
			"class ParseRequest:",
			"    def __init__(self, path, tier, page_range=None):",
			"        self.path = path",
			"        self.tier = tier",
			"        self.page_range = page_range",
		].join("\n"),
		"utf8",
	);
	await fs.writeFile(
		path.join(siteDir, "mineru", "doclib", "client.py"),
		[
			"import json, os",
			`LOG_PATH = ${JSON.stringify(opts.callsLogPath)}`,
			`ASSET_PATH = ${JSON.stringify(opts.assetPngPath)}`,
			"class _Obj:",
			"    def __init__(self, **kw): self.__dict__.update(kw)",
			"class DoclibClient:",
			"    def __init__(self, timeout=5): self.timeout = timeout",
			"    def close(self): pass",
			"    def get_server_status(self): return {'ok': True}",
			"    def ensure_parse(self, req):",
			"        with open(LOG_PATH, 'a', encoding='utf-8') as f:",
			"            f.write(json.dumps({'page_range': req.page_range, 'tier': req.tier}) + '\\n')",
			"        return _Obj(sha256='a'*64, wait_parse_ids=['task_1'])",
			"    def list_parses(self, ids=None, limit=50):",
			"        return _Obj(parses=[_Obj(id=i, status='done', error_code=None, error_msg=None) for i in (ids or [])])",
			"    def get_doc(self, sha256):",
			`        return _Obj(page_count=int(os.environ.get('MOCK_PDF_PAGES', '${opts.pageCount}')))`,
			"    def get_doc_content(self, sha256, tier='standard', page_range=None, after=None, limit=100000, format='markdown', no_marker=False):",
			`        pages = int(os.environ.get('MOCK_PDF_PAGES', '${opts.pageCount}'))`,
			`        imgs = int(os.environ.get('MOCK_IMAGE_COUNT', '${opts.imageCount}'))`,
			"        lines = []",
			"        for p in range(1, pages + 1):",
			"            lines.append(f'<!-- page {p} of {pages} -->')",
			"            lines.append(f'Page {p} body')",
			"            if p == 1:",
			"                for b in range(1, imgs + 1):",
			"                    lines.append(f'![](doc:' + 'a'*64 + f'/tier:{tier}/page:1/block:{b})')",
			"        return _Obj(content='\\n'.join(lines), next_request=None)",
			"    def read_content(self, locator, format='image', image_format='png'):",
			"        return _Obj(asset=_Obj(path=ASSET_PATH))",
		].join("\n"),
		"utf8",
	);
}

describe("mineru-bridge.py doclib 5-page batching & streaming progress", () => {
	it("batches >5 page PDFs by 5 pages and emits preflight -> connecting -> parsing -> fetching -> images -> finalizing", async () => {
		const caseDir = path.join(root, "doclib-12p");
		const siteDir = path.join(caseDir, "site");
		const callsLog = path.join(caseDir, "calls.jsonl");
		const assetPng = path.join(caseDir, "asset.png");
		const pdfPath = path.join(caseDir, "paper.pdf");
		const stagingDir = path.join(caseDir, "staging");
		await fs.mkdir(caseDir, { recursive: true });
		await fs.writeFile(pdfPath, "%PDF-1.4\n", "utf8");
		await setupMockDoclibSite(siteDir, { pageCount: 12, imageCount: 2, callsLogPath: callsLog, assetPngPath: assetPng });

		const prevPythonPath = process.env.PYTHONPATH;
		const prevPages = process.env.MOCK_PDF_PAGES;
		const prevImgs = process.env.MOCK_IMAGE_COUNT;
		process.env.PYTHONPATH = siteDir;
		process.env.MOCK_PDF_PAGES = "12";
		process.env.MOCK_IMAGE_COUNT = "2";
		const seen: MineruProgress[] = [];
		try {
			const res = await spawnMineruBridge(
				{
					sourcePath: pdfPath,
					stagingDir,
					tier: "standard",
					preferServer: true,
					autoStartServer: false,
				},
				{
					pythonPath: resolvePythonBin(),
					scriptPath: BRIDGE_SCRIPT_PATH,
					onProgress: (p) => seen.push(p),
				},
			);
			assert.equal(res.ok, true);
			if (res.ok) {
				assert.equal(res.backend, "doclib");
				assert.equal(res.pageCount, 12);
				assert.equal(res.imageFiles.length, 2);
			}
		} finally {
			if (prevPythonPath === undefined) delete process.env.PYTHONPATH;
			else process.env.PYTHONPATH = prevPythonPath;
			if (prevPages === undefined) delete process.env.MOCK_PDF_PAGES;
			else process.env.MOCK_PDF_PAGES = prevPages;
			if (prevImgs === undefined) delete process.env.MOCK_IMAGE_COUNT;
			else process.env.MOCK_IMAGE_COUNT = prevImgs;
		}

		const calls = (await fs.readFile(callsLog, "utf8"))
			.trim()
			.split(/\r?\n/)
			.map((l) => JSON.parse(l) as { page_range: string | null });
		assert.deepEqual(
			calls.map((c) => c.page_range),
			["1-5", "6-10", "11-12"],
		);

		const stages = seen.map((p) => p.stage);
		assert.ok(stages.includes("preflight"));
		assert.ok(stages.includes("connecting"));
		assert.ok(stages.includes("parsing"));
		assert.ok(stages.includes("fetching"));
		assert.ok(stages.includes("images"));
		assert.ok(stages.includes("finalizing"));

		const parsingEvents = seen.filter((p) => p.stage === "parsing");
		assert.deepEqual(
			parsingEvents.map((p) => ({ completed: p.completed, total: p.total, percent: p.percent })),
			[
				{ completed: 0, total: 12, percent: 0 },
				{ completed: 5, total: 12, percent: 42 },
				{ completed: 10, total: 12, percent: 83 },
				{ completed: 12, total: 12, percent: 100 },
			],
		);

		const imageEvents = seen.filter((p) => p.stage === "images");
		assert.deepEqual(
			imageEvents.map((p) => ({ completed: p.completed, total: p.total, unit: p.unit })),
			[
				{ completed: 1, total: 2, unit: "images" },
				{ completed: 2, total: 2, unit: "images" },
			],
		);
	});

	it("submits <=5 page PDFs as a single batch", async () => {
		const caseDir = path.join(root, "doclib-4p");
		const siteDir = path.join(caseDir, "site");
		const callsLog = path.join(caseDir, "calls.jsonl");
		const assetPng = path.join(caseDir, "asset.png");
		const pdfPath = path.join(caseDir, "short.pdf");
		const stagingDir = path.join(caseDir, "staging");
		await fs.mkdir(caseDir, { recursive: true });
		await fs.writeFile(pdfPath, "%PDF-1.4\n", "utf8");
		await setupMockDoclibSite(siteDir, { pageCount: 4, imageCount: 0, callsLogPath: callsLog, assetPngPath: assetPng });

		const prevPythonPath = process.env.PYTHONPATH;
		const prevPages = process.env.MOCK_PDF_PAGES;
		const prevImgs = process.env.MOCK_IMAGE_COUNT;
		process.env.PYTHONPATH = siteDir;
		process.env.MOCK_PDF_PAGES = "4";
		process.env.MOCK_IMAGE_COUNT = "0";
		try {
			const res = await spawnMineruBridge(
				{
					sourcePath: pdfPath,
					stagingDir,
					tier: "standard",
					preferServer: true,
					autoStartServer: false,
				},
				{
					pythonPath: resolvePythonBin(),
					scriptPath: BRIDGE_SCRIPT_PATH,
				},
			);
			assert.equal(res.ok, true);
		} finally {
			if (prevPythonPath === undefined) delete process.env.PYTHONPATH;
			else process.env.PYTHONPATH = prevPythonPath;
			if (prevPages === undefined) delete process.env.MOCK_PDF_PAGES;
			else process.env.MOCK_PDF_PAGES = prevPages;
			if (prevImgs === undefined) delete process.env.MOCK_IMAGE_COUNT;
			else process.env.MOCK_IMAGE_COUNT = prevImgs;
		}

		const calls = (await fs.readFile(callsLog, "utf8"))
			.trim()
			.split(/\r?\n/)
			.map((l) => JSON.parse(l) as { page_range: string | null });
		assert.deepEqual(
			calls.map((c) => c.page_range),
			["all"],
		);
	});
});

describe("mineru-bridge.py local MinerUParser stage logs & abort cleanup", () => {
	it("captures MinerUParser stage logs (render/layout/ocr/formula/table/vlm) and window progress on doclib fallback", async () => {
		const caseDir = path.join(root, "local-fallback");
		const siteDir = path.join(caseDir, "site");
		const callsLog = path.join(caseDir, "calls.jsonl");
		const assetPng = path.join(caseDir, "asset.png");
		const pdfPath = path.join(caseDir, "fallback.pdf");
		const stagingDir = path.join(caseDir, "staging");
		await fs.mkdir(caseDir, { recursive: true });
		await fs.writeFile(pdfPath, "%PDF-1.4\n", "utf8");
		await setupMockDoclibSite(siteDir, { pageCount: 3, imageCount: 0, callsLogPath: callsLog, assetPngPath: assetPng });

		// Make doclib fail with ServerNotRunningError so bridge falls back to MinerUParser
		await fs.writeFile(
			path.join(siteDir, "mineru", "doclib", "client.py"),
			[
				"from mineru.errors import ServerNotRunningError",
				"class DoclibClient:",
				"    def __init__(self, timeout=5): pass",
				"    def close(self): pass",
				"    def get_server_status(self): raise ServerNotRunningError('down', 'not running')",
			].join("\n"),
			"utf8",
		);
		await fs.writeFile(
			path.join(siteDir, "docvortex", "assets.py"),
			"def parse_image_data_uri_strict(s): return (b'', 'png')\n",
			"utf8",
		);
		await fs.writeFile(
			path.join(siteDir, "docvortex", "export.py"),
			[
				"def materialize_middle(middle_json, image_resolver=None, asset_resolver=None):",
				"    return middle_json, {}",
				"def validate_materialized_assets(middle_json, assets): pass",
			].join("\n"),
			"utf8",
		);
		await fs.writeFile(
			path.join(siteDir, "docvortex", "options.py"),
			"class LatexDelimitersConfig: pass\n",
			"utf8",
		);
		await fs.writeFile(
			path.join(siteDir, "docvortex", "schema.py"),
			"class ChartBodyBlock: pass\nclass ImageBodyBlock: pass\n",
			"utf8",
		);
		await fs.writeFile(
			path.join(siteDir, "docvortex", "render", "__init__.py"),
			"",
			"utf8",
		);
		await fs.writeFile(
			path.join(siteDir, "docvortex", "render", "markdown.py"),
			"def render_single_block(block, delimiters=None, asset_base_url=''): return getattr(block, 'text', '')\n",
			"utf8",
		);
		await fs.writeFile(
			path.join(siteDir, "mineru", "parser", "__init__.py"),
			"",
			"utf8",
		);
		await fs.writeFile(
			path.join(siteDir, "mineru", "parser", "mineru_parser.py"),
			[
				"import logging, sys",
				"class _Block:",
				"    def __init__(self, text): self.text = text",
				"class _Page:",
				"    def __init__(self, idx, text): self.page_idx = idx; self.blocks = [_Block(text)]",
				"class _Middle:",
				"    def __init__(self): self.pages = [_Page(0, '# Local Parsed')]",
				"class _Res:",
				"    def __init__(self): self.middle_json = _Middle()",
				"class MinerUParser:",
				"    def __init__(self, tier='standard'): self.tier = tier",
				"    def parse(self, source_path, page_range=''):",
				"        print('[stage_timer] window 1/2: rendering pages', flush=True)",
				"        print('[stage_timer] layout analysis', flush=True)",
				"        sys.stderr.write('[stage_timer] ocr pass\\n')",
				"        sys.stderr.flush()",
				"        logging.warning('formula recognition step')",
				"        print('[stage_timer] table recognition', flush=True)",
				"        print('[stage_timer] window 2/2: vlm inference', flush=True)",
				"        return _Res()",
			].join("\n"),
			"utf8",
		);

		const prevPythonPath = process.env.PYTHONPATH;
		const prevPages = process.env.MOCK_PDF_PAGES;
		process.env.PYTHONPATH = siteDir;
		process.env.MOCK_PDF_PAGES = "3";
		const seen: MineruProgress[] = [];
		try {
			const res = await spawnMineruBridge(
				{
					sourcePath: pdfPath,
					stagingDir,
					tier: "standard",
					preferServer: true,
					autoStartServer: false,
				},
				{
					pythonPath: resolvePythonBin(),
					scriptPath: BRIDGE_SCRIPT_PATH,
					onProgress: (p) => seen.push(p),
				},
			);
			assert.equal(res.ok, true);
			if (res.ok) assert.equal(res.backend, "local");
		} finally {
			if (prevPythonPath === undefined) delete process.env.PYTHONPATH;
			else process.env.PYTHONPATH = prevPythonPath;
			if (prevPages === undefined) delete process.env.MOCK_PDF_PAGES;
			else process.env.MOCK_PDF_PAGES = prevPages;
		}

		const parsingEvents = seen.filter((p) => p.stage === "parsing");
		const details = parsingEvents.map((p) => p.detail).filter(Boolean);
		assert.ok(details.some((d) => /render/i.test(d!)), `expected render detail in ${JSON.stringify(details)}`);
		assert.ok(details.some((d) => /layout/i.test(d!)), `expected layout detail in ${JSON.stringify(details)}`);
		assert.ok(details.some((d) => /ocr/i.test(d!)), `expected ocr detail in ${JSON.stringify(details)}`);
		assert.ok(details.some((d) => /formula/i.test(d!)), `expected formula detail in ${JSON.stringify(details)}`);
		assert.ok(details.some((d) => /table/i.test(d!)), `expected table detail in ${JSON.stringify(details)}`);
		assert.ok(details.some((d) => /vlm/i.test(d!)), `expected vlm detail in ${JSON.stringify(details)}`);
		assert.ok(parsingEvents.some((p) => p.percent === 50));
		assert.ok(parsingEvents.some((p) => p.percent === 100));
	});

	it("aborts a running spawnMineruBridge child cleanly via AbortSignal", async () => {
		const stubPath = path.join(root, "slow-stub.py");
		await fs.writeFile(
			stubPath,
			[
				"import json, sys, time",
				"_ = sys.stdin.read()",
				'print(json.dumps({"type": "progress", "stage": "parsing", "label": "Parsing 0/10 pages (0%)", "percent": 0}), flush=True)',
				"time.sleep(10)",
			].join("\n"),
			"utf8",
		);

		const controller = new AbortController();
		const seen: MineruProgress[] = [];
		const promise = spawnMineruBridge(
			{
				sourcePath: path.join(root, "dummy.pdf"),
				stagingDir: path.join(root, "staging-abort"),
				tier: "standard",
				preferServer: false,
				autoStartServer: false,
			},
			{
				pythonPath: resolvePythonBin(),
				scriptPath: stubPath,
				signal: controller.signal,
				onProgress: (p) => {
					seen.push(p);
					controller.abort();
				},
			},
		);

		await assert.rejects(promise, (err: Error) => err.name === "AbortError");
		assert.equal(seen.length, 1);
	});

	it("keeps the rolling tail of stderr and strips ANSI codes when bridge exits without JSON", async () => {
		const stubPath = path.join(root, "noisy-crash-stub.py");
		await fs.writeFile(
			stubPath,
			[
				"import sys",
				"_ = sys.stdin.read()",
				'for i in range(400):',
				'    sys.stderr.write(f"\\x1b[32m2026-12-02 09:25:00\\x1b[0m | INFO | early noisy line {i}\\n")',
				'sys.stderr.write("\\x1b[31mRuntimeError: fatal GPU OOM at tail\\x1b[0m\\n")',
				"sys.stderr.flush()",
				"sys.exit(1)",
			].join("\n"),
			"utf8",
		);

		const res = await spawnMineruBridge(
			{
				sourcePath: path.join(root, "dummy.pdf"),
				stagingDir: path.join(root, "staging-crash"),
				tier: "standard",
				preferServer: false,
				autoStartServer: false,
			},
			{
				pythonPath: resolvePythonBin(),
				scriptPath: stubPath,
			},
		);

		assert.equal(res.ok, false);
		if (!res.ok) {
			assert.match(res.error, /RuntimeError: fatal GPU OOM at tail/);
			assert.doesNotMatch(res.error, /\x1b\[/);
			assert.doesNotMatch(res.error, /early noisy line 0\b/);
		}
	});
});

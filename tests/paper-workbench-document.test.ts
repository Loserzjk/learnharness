/**
 * Backend seam tests for GET /api/chats/[id]/paper/document and Markdown export preservation (Ticket 01).
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-paper-workbench-doc-"));
process.env.LH_DATA_DIR = tempDataDir;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const { PATHS } = await import("../config.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { GET: getPaperDocument } = await import("../app/api/chats/[id]/paper/document/route.ts");
const { GET: getChatMarkdown } = await import("../app/api/chats/[id]/markdown/route.ts");

function seedMineruArchive(opts: {
	markdown: string;
	pages?: Array<{ page: number; markdown: string }>;
	withPdf?: boolean;
	title?: string;
	language?: string;
}) {
	const hash = crypto.createHash("sha256").update(opts.markdown + Math.random()).digest("hex");
	const cacheKey = `${hash}_standard`;
	const dir = path.join(PATHS.mineruCache, cacheKey);
	fs.mkdirSync(path.join(dir, "images"), { recursive: true });
	const markdownPath = path.join(dir, "markdown.md");
	fs.writeFileSync(markdownPath, opts.markdown, "utf8");
	const pagesJsonPath = path.join(dir, "pages.json");
	const pages = (opts.pages ?? [{ page: 1, markdown: opts.markdown }]).map((p) => ({ ...p, images: [] as string[] }));
	fs.writeFileSync(pagesJsonPath, JSON.stringify({ pages }, null, 2), "utf8");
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
			cacheKey,
			tier: "standard",
			parser: "mineru",
			title: opts.title ?? "Test Paper",
			language: opts.language ?? "en",
			pageCount: pages.length,
			sourcePaths: pdfPath ? [pdfPath] : [],
			imageFiles: [],
			markdownFile: "markdown.md",
			...(opts.withPdf ? { originalFile: "source.pdf" } : {}),
		}),
		"utf8",
	);
	return { cacheKey, dir, markdownPath, pagesJsonPath, pdfPath };
}

after(() => {
	fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe("GET /api/chats/[id]/paper/document", () => {
	it("returns 404 for unknown chat and 409 for non-paper or non-ready paper sessions", async () => {
		const missingRes = await getPaperDocument(new Request("http://localhost/api/chats/missing/paper/document"), {
			params: Promise.resolve({ id: "missing" }),
		});
		assert.equal(missingRes.status, 404);

		const teachChat = await chatStore.createChat("Teach Chat");
		const teachRes = await getPaperDocument(new Request(`http://localhost/api/chats/${teachChat.id}/paper/document`), {
			params: Promise.resolve({ id: teachChat.id }),
		});
		assert.equal(teachRes.status, 409);

		const parsingChat = await chatStore.createChat("Parsing Paper", "paper", {
			source: { kind: "pdf", sourcePath: "/tmp/a.pdf", label: "a.pdf" },
			status: "parsing",
		});
		const parsingRes = await getPaperDocument(
			new Request(`http://localhost/api/chats/${parsingChat.id}/paper/document`),
			{ params: Promise.resolve({ id: parsingChat.id }) },
		);
		assert.equal(parsingRes.status, 409);
	});

	it("returns structured document, merged historical translations, stale-path relocation, and preserves full Markdown export", async () => {
		const archive = seedMineruArchive({
			title: "Attention Is All You Need",
			language: "en",
			withPdf: true,
			pages: [
				{
					page: 1,
					markdown: "# Attention Is All You Need\n\n## 1 Introduction\n\nRecurrent models factor computation.\n\nAttention mechanisms allow modeling.",
				},
				{
					page: 2,
					markdown: "## 2 Architecture\n\n$$\\text{Attention}(Q,K,V) = \\text{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V$$",
				},
			],
			markdown:
				"# Attention Is All You Need\n\n## 1 Introduction\n\nRecurrent models factor computation.\n\nAttention mechanisms allow modeling.\n\n## 2 Architecture\n\n$$\\text{Attention}(Q,K,V) = \\text{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V$$",
		});

		const chat = await chatStore.createChat("Attention Is All You Need", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "Attention" },
			status: "ready",
			artifacts: {
				markdownPath: path.join(tempDataDir, "nonexistent-old-dir", "markdown.md"),
				pagesJsonPath: path.join(tempDataDir, "nonexistent-old-dir", "pages.json"),
				pdfPath: path.join(tempDataDir, "nonexistent-old-dir", "source.pdf"),
				cacheKey: archive.cacheKey,
				title: "Attention Is All You Need",
				language: "en",
				pageCount: 2,
			},
		});

		await chatStore.saveMessages(chat.id, [
			{
				id: "msg_a1",
				role: "assistant",
				api: "openai-completions",
				provider: "openrouter",
				model: "test",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "toolUse",
				timestamp: 1,
				content: [
					{
						type: "toolCall",
						id: "call_ex_1",
						name: "paper_bilingual_excerpt",
						arguments: { paragraphStart: 3, paragraphEnd: 4, translations: ["循环模型将计算分解。", "注意力机制允许建模。"] },
					},
				],
			},
			{
				id: "msg_r1",
				role: "toolResult",
				toolCallId: "call_ex_1",
				toolName: "paper_bilingual_excerpt",
				isError: false,
				timestamp: 2,
				content: [{ type: "text", text: "Presented bilingual excerpt p3..p4" }],
				details: {
					paragraphStart: 3,
					paragraphEnd: 4,
					pageStart: 1,
					pageEnd: 1,
					sectionTitle: "1 Introduction",
					bilingual: true,
					items: [
						{ id: "p3", page: 1, original: "Recurrent models factor computation.", translation: "循环模型将计算分解。" },
						{ id: "p4", page: 1, original: "Attention mechanisms allow modeling.", translation: "注意力机制允许建模。" },
					],
				},
			},
			{
				id: "msg_a2",
				role: "assistant",
				api: "openai-completions",
				provider: "openrouter",
				model: "test",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
				timestamp: 3,
				content: [{ type: "text", text: "精读拆解：这里解释了循环模型的顺序瓶颈。" }],
			},
		]);

		const res = await getPaperDocument(new Request(`http://localhost/api/chats/${chat.id}/paper/document`), {
			params: Promise.resolve({ id: chat.id }),
		});
		assert.equal(res.status, 200);
		const body = (await res.json()) as {
			title: string;
			pageCount: number;
			hasPdf: boolean;
			bilingual: boolean;
			sections: Array<{ id: string; title: string; paragraphStart: number; paragraphEnd: number }>;
			paragraphs: Array<{ id: string; index: number; page: number; text: string }>;
			translations: Record<string, string>;
		};

		assert.equal(body.title, "Attention Is All You Need");
		assert.equal(body.pageCount, 2);
		assert.equal(body.hasPdf, true);
		assert.equal(body.bilingual, true);
		assert.ok(body.sections.length >= 2);
		assert.equal(body.paragraphs.length, 6);
		assert.equal(body.paragraphs[0]?.id, "p1");
		assert.equal(body.paragraphs[5]?.id, "p6");
		assert.equal(body.paragraphs[5]?.page, 2);
		assert.equal(body.translations.p3, "循环模型将计算分解。");
		assert.equal(body.translations.p4, "注意力机制允许建模。");

		const mdRes = await getChatMarkdown(new Request(`http://localhost/api/chats/${chat.id}/markdown`), {
			params: Promise.resolve({ id: chat.id }),
		});
		assert.equal(mdRes.status, 200);
		const md = await mdRes.text();
		assert.match(md, /Recurrent models factor computation\./);
		assert.match(md, /循环模型将计算分解。/);
		assert.match(md, /精读拆解：这里解释了循环模型的顺序瓶颈。/);
	});

	it("blocks sensitive file paths via resolveSourcePath guard", async () => {
		const chat = await chatStore.createChat("Blocked Path Paper", "paper", {
			source: { kind: "pdf", sourcePath: "/tmp/evil.md", label: "evil.md" },
			status: "ready",
			artifacts: {
				markdownPath: path.join(tempDataDir, ".env"),
			},
		});

		const res = await getPaperDocument(new Request(`http://localhost/api/chats/${chat.id}/paper/document`), {
			params: Promise.resolve({ id: chat.id }),
		});
		assert.equal(res.status, 403);
	});

	it("returns page-grouped figures catalog with heuristic captions and multi-subfigure shared captions", async () => {
		const page1Md = [
			"# Figure Catalog Paper",
			"",
			"![](images/fig1a.png)",
			"",
			"![](images/fig1b.png)",
			"",
			"**Fig. 1: Multi-panel synthesis.** a, TEM morphology. b, XRD pattern.",
		].join("\n");
		const page2Md = [
			"Figure 2: Optical absorption spectrum.",
			"",
			"![](images/fig2.jpg)",
			"",
			"Some unrelated discussion paragraph.",
		].join("\n");
		const archive = seedMineruArchive({
			title: "Figure Catalog Paper",
			language: "en",
			markdown: `${page1Md}\n\n${page2Md}`,
			pages: [
				{ page: 1, markdown: page1Md },
				{ page: 2, markdown: page2Md },
			],
		});

		const chat = await chatStore.createChat("Figure Catalog Paper", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "Figure Catalog Paper" },
			status: "ready",
			artifacts: {
				markdownPath: archive.markdownPath,
				pagesJsonPath: archive.pagesJsonPath,
				imagesDir: path.join(archive.dir, "images"),
				cacheKey: archive.cacheKey,
				pageCount: 2,
				title: "Figure Catalog Paper",
			},
		});

		const res = await getPaperDocument(new Request(`http://localhost/api/chats/${chat.id}/paper/document`), {
			params: Promise.resolve({ id: chat.id }),
		});
		assert.equal(res.status, 200);
		const body = (await res.json()) as {
			figures: Array<{
				page: number;
				items: Array<{
					id: string;
					page: number;
					path: string;
					assetUrl: string;
					caption: string;
					paragraphId?: string;
				}>;
			}>;
		};

		assert.equal(body.figures.length, 2);
		assert.equal(body.figures[0]?.page, 1);
		assert.equal(body.figures[0]?.items.length, 2);
		const [fig1a, fig1b] = body.figures[0]!.items;
		assert.ok(fig1a!.id.length > 0);
		assert.ok(fig1b!.id.length > 0);
		assert.notEqual(fig1a!.id, fig1b!.id);
		assert.equal(fig1a!.page, 1);
		assert.equal(fig1a!.path, "images/fig1a.png");
		assert.equal(
			fig1a!.assetUrl,
			`/api/chats/${encodeURIComponent(chat.id)}/paper/asset?kind=image&path=${encodeURIComponent("images/fig1a.png")}`,
		);
		assert.match(fig1a!.caption, /Fig\. 1: Multi-panel synthesis\./);
		assert.match(fig1b!.caption, /Fig\. 1: Multi-panel synthesis\./);

		assert.equal(body.figures[1]?.page, 2);
		assert.equal(body.figures[1]?.items.length, 1);
		const fig2 = body.figures[1]!.items[0]!;
		assert.equal(fig2.path, "images/fig2.jpg");
		assert.match(fig2.caption, /Figure 2: Optical absorption spectrum\./);
	});
});
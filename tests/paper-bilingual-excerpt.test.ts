/**
 * Paper verbatim bilingual excerpt tool tests (Ticket 03):
 * Exercises paper_bilingual_excerpt verbatim disk slicing from MinerU markdown,
 * bounds & translation-count validation, compact model text vs full details,
 * and self-correction retry in handleChatRequest with a scripted faux PiEngine.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type AssistantMessage,
	type FauxResponseFactory,
	type FauxResponseStep,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { LhMessage } from "../src/core/native-messages.ts";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-paper-excerpt-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const { PATHS } = await import("../config.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { createPaperAgent } = await import("../src/agent/teacher-agent.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");

function seedFakePaper(sha = "c".repeat(64)) {
	const cacheKey = `${sha}_standard`;
	const cacheDir = path.join(PATHS.mineruCache, cacheKey);
	const imagesDir = path.join(cacheDir, "images");
	fs.mkdirSync(imagesDir, { recursive: true });
	const sourcePdf = path.join(TMP_DATA, "paper.pdf");
	fs.writeFileSync(sourcePdf, "%PDF-1.4\n%fake\n");

	const page1Md = [
		"# Deep Reading Test Paper",
		"",
		"## 1 Method",
		"",
		"We compute scaled dot-product attention [1] across\nmultiple heads:",
		"",
		"$$\\mathrm{Attn}(Q, K, V) = \\mathrm{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V$$",
		"",
		"| Layer | Dim |",
		"| --- | --- |",
		"| Enc | 512 |",
	].join("\n");

	fs.writeFileSync(path.join(cacheDir, "markdown.md"), `${page1Md}\n`, "utf8");
	fs.writeFileSync(
		path.join(cacheDir, "pages.json"),
		JSON.stringify({
			pageCount: 1,
			pages: [{ page: 1, markdown: page1Md, images: [] }],
		}),
		"utf8",
	);
	const now = new Date().toISOString();
	fs.writeFileSync(
		path.join(cacheDir, "meta.json"),
		JSON.stringify({
			version: 1,
			parser: "mineru",
			sha256: sha,
			tier: "standard",
			backend: "pipeline",
			pageCount: 1,
			sourcePaths: [sourcePdf],
			imageFiles: [],
			createdAt: now,
			updatedAt: now,
		}),
		"utf8",
	);

	return {
		cacheKey,
		markdownPath: path.join(cacheDir, "markdown.md"),
		pagesJsonPath: path.join(cacheDir, "pages.json"),
		imagesDir,
		pdfPath: sourcePdf,
	};
}

function scripted(steps: FauxResponseStep[]) {
	const calls: Array<{ messages: TranscriptContext["messages"] }> = [];
	const faux = createFauxCore({});
	const wrap = (step: FauxResponseStep) =>
		async (context: TranscriptContext): Promise<AssistantMessage> => {
			calls.push({ messages: context.messages });
			return typeof step === "function"
				? await (step as FauxResponseFactory)(context, undefined, undefined as never, undefined as never)
				: step;
		};
	faux.setResponses(steps.map(wrap));
	return { engine: { model: faux.getModel(), streamFn: faux.streamSimple }, calls };
}

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

describe("paper_bilingual_excerpt tool (Ticket 03)", () => {
	it("slices verbatim paragraphs from disk MinerU markdown, returns compact model text, and writes full details", async () => {
		const seeded = seedFakePaper("c".repeat(64));
		const chat = chatStore.createChat("Deep Reading Test Paper", "paper", {
			source: { kind: "mineru-cache", cacheKey: seeded.cacheKey, label: "paper.pdf" },
			status: "ready",
			artifacts: {
				markdownPath: seeded.markdownPath,
				pagesJsonPath: seeded.pagesJsonPath,
				imagesDir: seeded.imagesDir,
				pdfPath: seeded.pdfPath,
				pageCount: 1,
				tier: "standard",
				cacheKey: seeded.cacheKey,
			},
		});

		const { engine } = scripted([fauxAssistantMessage([fauxText("ok")])]);
		const agent = createPaperAgent(
			{
				chatId: chat.id,
				chatStore,
				jobStore: { list: () => [], get: () => null, create: () => { throw new Error("unused"); }, update: () => {}, delete: () => false } as never,
				spawn: () => {},
			},
			{ engine },
		);

		const excerptTool = agent.state.tools.find((t) => t.name === "paper_bilingual_excerpt");
		assert.ok(excerptTool, "paper_bilingual_excerpt tool should be registered on paper agent");

		// Paragraphs in page1Md:
		// p1: # Deep Reading Test Paper
		// p2: ## 1 Method
		// p3: We compute scaled dot-product attention [1] across\nmultiple heads:
		// p4: $$\mathrm{Attn}(Q, K, V) = ...$$
		// p5: | Layer | Dim |\n| --- | --- |\n| Enc | 512 |
		const res = await excerptTool.execute("tc_excerpt_1", {
			paragraphStart: 3,
			paragraphEnd: 5,
			translations: [
				"我们在多个头上计算缩放点积注意力 [1]：",
				"$$\\mathrm{Attn}(Q, K, V) = \\mathrm{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V$$",
				"| 层 | 维度 |\n| --- | --- |\n| 编码器 | 512 |",
			],
		});

		const text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
		assert.ok(!text.includes("We compute scaled dot-product attention"), "model-facing text should be compact, not echo full verbatim paragraphs");
		assert.ok(text.includes("p3..p5"), "compact confirmation should cite paragraph range");

		const details = res.details as {
			paragraphStart: number;
			paragraphEnd: number;
			pageStart: number;
			pageEnd: number;
			sectionTitle?: string;
			bilingual: boolean;
			items: Array<{ id: string; page: number; original: string; translation?: string }>;
		};
		assert.equal(details.paragraphStart, 3);
		assert.equal(details.paragraphEnd, 5);
		assert.equal(details.pageStart, 1);
		assert.equal(details.pageEnd, 1);
		assert.equal(details.sectionTitle, "1 Method");
		assert.equal(details.bilingual, true);
		assert.equal(details.items.length, 3);
		assert.equal(details.items[0]?.id, "p3");
		assert.equal(details.items[0]?.original, "We compute scaled dot-product attention [1] across\nmultiple heads:");
		assert.equal(details.items[0]?.translation, "我们在多个头上计算缩放点积注意力 [1]：");
		assert.equal(
			details.items[1]?.original,
			"$$\\mathrm{Attn}(Q, K, V) = \\mathrm{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V$$",
		);
		assert.equal(details.items[2]?.original, "| Layer | Dim |\n| --- | --- |\n| Enc | 512 |");

		// Same-language mode: translations omitted
		const sameLang = await excerptTool.execute("tc_excerpt_2", {
			paragraphStart: 3,
			paragraphEnd: 3,
		});
		const sameDetails = sameLang.details as typeof details;
		assert.equal(sameDetails.bilingual, false);
		assert.equal(sameDetails.items.length, 1);
		assert.equal(sameDetails.items[0]?.translation, undefined);
		assert.equal(sameDetails.items[0]?.original, "We compute scaled dot-product attention [1] across\nmultiple heads:");
	});

	it("returns retryable isError on out-of-bounds range or translation count mismatch and recovers in handleChatRequest", async () => {
		const seeded = seedFakePaper("d".repeat(64));
		const chat = chatStore.createChat("Deep Reading Test Paper", "paper", {
			source: { kind: "mineru-cache", cacheKey: seeded.cacheKey, label: "paper.pdf" },
			status: "ready",
			artifacts: {
				markdownPath: seeded.markdownPath,
				pagesJsonPath: seeded.pagesJsonPath,
				imagesDir: seeded.imagesDir,
				pdfPath: seeded.pdfPath,
				pageCount: 1,
				tier: "standard",
				cacheKey: seeded.cacheKey,
			},
		});

		const { engine } = scripted([fauxAssistantMessage([fauxText("ok")])]);
		const agent = createPaperAgent(
			{
				chatId: chat.id,
				chatStore,
				jobStore: { list: () => [], get: () => null, create: () => { throw new Error("unused"); }, update: () => {}, delete: () => false } as never,
				spawn: () => {},
			},
			{ engine },
		);
		const excerptTool = agent.state.tools.find((t) => t.name === "paper_bilingual_excerpt")!;

		const oob = await excerptTool.execute("tc_oob", { paragraphStart: 1, paragraphEnd: 99 });
		assert.equal((oob as { isError?: boolean }).isError, true);
		assert.match(oob.content.map((c) => (c.type === "text" ? c.text : "")).join(""), /out of bounds/i);

		const mismatch = await excerptTool.execute("tc_mismatch", {
			paragraphStart: 3,
			paragraphEnd: 4,
			translations: ["only one"],
		});
		assert.equal((mismatch as { isError?: boolean }).isError, true);
		assert.match(mismatch.content.map((c) => (c.type === "text" ? c.text : "")).join(""), /does not match/i);

		// End-to-end retry in handleChatRequest
		chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
		const { engine: flowEngine } = scripted([
			fauxAssistantMessage(
				[fauxToolCall("paper_bilingual_excerpt", { paragraphStart: 3, paragraphEnd: 4, translations: ["only one"] }, { id: "call_bad" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"paper_bilingual_excerpt",
						{
							paragraphStart: 3,
							paragraphEnd: 4,
							translations: [
								"我们在多个头上计算缩放点积注意力 [1]：",
								"$$\\mathrm{Attn}(Q, K, V) = \\mathrm{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V$$",
							],
						},
						{ id: "call_ok" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("**精读拆解**：这里展示了缩放点积注意力的定义。")]),
		]);

		const req = new Request("http://test/api/chat", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ chatId: chat.id, input: { type: "text", text: "开始精读 Method" } }),
		});
		const res = await handleChatRequest(req, (opts) =>
			createPaperAgent(
				{
					chatId: chat.id,
					chatStore,
					jobStore: { list: () => [], get: () => null, create: () => { throw new Error("unused"); }, update: () => {}, delete: () => false } as never,
					spawn: () => {},
				},
				{ engine: flowEngine, messages: opts.messages },
			),
		);
		assert.equal(res.status, 200);
		const handle = runningTurn(chat.id);
		if (handle) await new Response(handle.subscribe()).text();

		const saved = chatStore.getChat(chat.id)!;
		const toolResults = saved.messages.filter((m): m is Extract<LhMessage, { role: "toolResult" }> => m.role === "toolResult");
		assert.equal(toolResults.length, 2);
		assert.equal(toolResults[0]?.isError, true);
		assert.equal(toolResults[1]?.isError, false);
		assert.equal((toolResults[1]?.details as { items: unknown[] }).items.length, 2);
	});
});

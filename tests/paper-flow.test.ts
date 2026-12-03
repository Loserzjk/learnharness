/**
 * Paper deep-reading flow & tool tests (Ticket 01):
 * Exercises createPaperAgent, MinerU read-only paper tools (paper_outline,
 * paper_read, paper_search), show_image, Settings tool toggles, and
 * handleChatRequest with a scripted faux PiEngine and fake MinerU cache.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import {
	createFauxCore,
	createProvider,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type AssistantMessage,
	type FauxResponseFactory,
	type FauxResponseStep,
	type TranscriptContext,
} from "@earendil-works/pi-ai";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-paper-flow-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const { PATHS } = await import("../config.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { createPaperAgent } = await import("../src/agent/teacher-agent.ts");
const { piModels } = await import("../src/agent/models.ts");
const { listMineruCacheEntries } = await import("../src/agent/subagents/mineru.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { createPluginHost } = await import("../src/server/plugin-host.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { POST: postChats } = await import("../app/api/chats/route.ts");

const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

function seedFakeMineruCache(sha = "a".repeat(64), tier = "standard" as const) {
	const cacheKey = `${sha}_${tier}`;
	const cacheDir = path.join(PATHS.mineruCache, cacheKey);
	const imagesDir = path.join(cacheDir, "images");
	fs.mkdirSync(imagesDir, { recursive: true });
	const sourcePdf = path.join(TMP_DATA, "attention.pdf");
	fs.writeFileSync(sourcePdf, "%PDF-1.4\n%fake\n");
	fs.writeFileSync(path.join(imagesDir, "fig1.png"), PNG_1X1);

	const page1Md = [
		"# Attention Is All You Need",
		"",
		"## Abstract",
		"",
		"We propose a new simple network architecture, the Transformer, based solely on attention mechanisms.",
	].join("\n");
	const page2Md = [
		"## 1 Introduction",
		"",
		"Recurrent models typically factor computation along the symbol positions of the input and output sequences.",
		"",
		"## 2 Model Architecture",
		"",
		"![Figure 1](images/fig1.png)",
		"",
		"Scaled Dot-Product Attention is computed as:",
		"",
		"$$\\mathrm{Attention}(Q, K, V) = \\mathrm{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V$$",
	].join("\n");

	const fullMd = `${page1Md}\n\n${page2Md}\n`;
	fs.writeFileSync(path.join(cacheDir, "markdown.md"), fullMd, "utf8");
	fs.writeFileSync(
		path.join(cacheDir, "pages.json"),
		JSON.stringify({
			pageCount: 2,
			pages: [
				{ page: 1, markdown: page1Md, images: [] },
				{ page: 2, markdown: page2Md, images: ["images/fig1.png"] },
			],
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
			tier,
			backend: "pipeline",
			pageCount: 2,
			sourcePaths: [sourcePdf],
			imageFiles: ["images/fig1.png"],
			createdAt: now,
			updatedAt: now,
		}),
		"utf8",
	);

	return {
		cacheKey,
		cacheDir,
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

describe("paper agent & MinerU read-only tools (Ticket 01)", () => {
	it("lists valid fake MinerU cache entries and builds createPaperAgent with MinerU tools + Settings-gated job tools", async () => {
		const seeded = seedFakeMineruCache();
		const entries = await listMineruCacheEntries();
		assert.equal(entries.length, 1);
		assert.equal(entries[0]?.cacheKey, seeded.cacheKey);
		assert.equal(entries[0]?.pageCount, 2);

		const chat = chatStore.createChat("Attention Is All You Need", "paper", {
			source: { kind: "mineru-cache", cacheKey: seeded.cacheKey, label: "attention.pdf" },
			status: "ready",
			artifacts: {
				markdownPath: seeded.markdownPath,
				pagesJsonPath: seeded.pagesJsonPath,
				imagesDir: seeded.imagesDir,
				pdfPath: seeded.pdfPath,
				pageCount: 2,
				tier: "standard",
				cacheKey: seeded.cacheKey,
			},
		});

		const { engine } = scripted([fauxAssistantMessage([fauxText("Overview")])]);
		const agent = createPaperAgent(
			{
				chatId: chat.id,
				chatStore,
				jobStore: { list: () => [], get: () => null, create: () => { throw new Error("unused"); }, update: () => {}, delete: () => false } as never,
				spawn: () => {},
			},
			{
				engine,
				toolToggles: { visual: false, demo: true, research: true },
			},
		);

		const toolNames = agent.state.tools.map((t) => t.name);
		assert.ok(toolNames.includes("paper_outline"));
		assert.ok(toolNames.includes("paper_read"));
		assert.ok(toolNames.includes("paper_search"));
		assert.ok(toolNames.includes("show_image"));
		assert.ok(toolNames.includes("ask_user_question"));
		assert.ok(toolNames.includes("read"));
		assert.ok(toolNames.includes("demo"));
		assert.ok(toolNames.includes("research"));
		assert.equal(toolNames.includes("visual"), false, "Settings toolToggles.visual=false disables visual");
		assert.equal(toolNames.includes("pdf"), false, "paper mode omits pdf-reader subagent tool");
	});

	it("paper_outline, paper_read, paper_search, and show_image execute directly against MinerU cache", async () => {
		const seeded = seedFakeMineruCache("b".repeat(64), "standard");
		const chat = chatStore.createChat("Paper Tool Test", "paper", {
			source: { kind: "mineru-cache", cacheKey: seeded.cacheKey, label: "attention.pdf" },
			status: "ready",
			artifacts: {
				markdownPath: seeded.markdownPath,
				pagesJsonPath: seeded.pagesJsonPath,
				imagesDir: seeded.imagesDir,
				pageCount: 2,
				tier: "standard",
				cacheKey: seeded.cacheKey,
			},
		});

		const { engine } = scripted([
			fauxAssistantMessage([fauxToolCall("paper_outline", {})]),
			fauxAssistantMessage([fauxToolCall("paper_read", { pageStart: 2, pageEnd: 2 })]),
			fauxAssistantMessage([fauxToolCall("paper_search", { query: "softmax" })]),
			fauxAssistantMessage([fauxToolCall("read", { path: path.join(seeded.imagesDir, "fig1.png") })]),
			fauxAssistantMessage([fauxToolCall("show_image", { path: path.join(seeded.imagesDir, "fig1.png"), caption: "Figure 1" })]),
			fauxAssistantMessage([fauxText("全篇鸟瞰：本文提出了 Transformer 架构。")]),
		]);

		const agent = createPaperAgent(
			{
				chatId: chat.id,
				chatStore,
				jobStore: { list: () => [], get: () => null, create: () => { throw new Error("unused"); }, update: () => {}, delete: () => false } as never,
				spawn: () => {},
			},
			{ engine },
		);

		await agent.prompt("开始");
		const messages = agent.state.messages;
		const toolResults = messages.filter((m) => m.role === "toolResult");
		assert.equal(toolResults.length, 5);

		const outlineText = toolResults[0]!.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		assert.ok(outlineText.includes("Attention Is All You Need"));
		assert.ok(outlineText.includes("1 Introduction"));
		assert.ok(outlineText.includes("2 Model Architecture"));

		const readText = toolResults[1]!.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		assert.ok(readText.includes("Scaled Dot-Product Attention"));
		assert.ok(readText.includes("fig1.png"));

		const searchText = toolResults[2]!.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		assert.ok(searchText.includes("softmax"));
		assert.ok(searchText.includes("Page 2"));

		const showImageResult = toolResults[4]!;
		assert.equal(showImageResult.isError, false);
		assert.ok(Object.keys(chatStore.getChat(chat.id)?.imageSnapshots ?? {}).length >= 1);
	});

	it("POST /api/chats creates a ready paper session with auto-title, and handleChatRequest runs createPaperAgent directly (skipping Prober)", async () => {
		const seeded = seedFakeMineruCache("c".repeat(64), "standard");

		const badRes = await postChats(
			new Request("http://test/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "", kind: "paper", paper: { cacheKey: "not-a-valid-key" } }),
			}),
		);
		assert.equal(badRes.status, 400);

		const createRes = await postChats(
			new Request("http://test/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "", kind: "paper", paper: { cacheKey: seeded.cacheKey } }),
			}),
		);
		assert.equal(createRes.status, 200);
		const created = (await createRes.json()) as { id: string; title: string };
		assert.equal(created.title, "Attention Is All You Need");

		const record = chatStore.getChat(created.id);
		assert.equal(record?.kind, "paper");
		assert.equal(record?.paper?.status, "ready");
		assert.equal(record?.paper?.artifacts?.cacheKey, seeded.cacheKey);

		chatStore.saveSettings(created.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
		const { engine, calls } = scripted([
			fauxAssistantMessage([fauxToolCall("paper_outline", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("全篇鸟瞰：本文核心问题是序列建模中的并行化瓶颈。")]),
		]);

		const req = new Request("http://test/api/chat", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ chatId: created.id, input: { type: "text", text: "请重点讲公式推导" } }),
		});
		let capturedSystemPrompt = "";
		const ack = await handleChatRequest(req, (opts) => {
			const agent = createPaperAgent(
				{
					chatId: created.id,
					chatStore,
					jobStore: { list: () => [], get: () => null, create: () => { throw new Error("unused"); }, update: () => {}, delete: () => false } as never,
					spawn: () => {},
				},
				{ engine, messages: opts.messages },
			);
			capturedSystemPrompt = agent.state.systemPrompt;
			return agent;
		});
		assert.equal(ack.status, 200);
		const handle = runningTurn(created.id);
		const sse = handle ? await new Response(handle.subscribe()).text() : "";

		assert.ok(calls.length >= 1, `expected model calls, got 0; sse=${sse}`);
		assert.ok(capturedSystemPrompt.includes("Paper Deep-Reading Agent"));
		const saved = chatStore.getChat(created.id)!;
		const savedMessages = saved.paper?.sections?.overview?.messages ?? saved.messages;
		assert.ok(savedMessages.some((m) => m.role === "assistant" && m.content.some((c) => c.type === "text" && c.text.includes("全篇鸟瞰"))));
	});

	it("handleChatRequest runs production createPaperAgent with active plugin host (no buildAgent override)", async () => {
		const seeded = seedFakeMineruCache("d".repeat(64), "standard");
		const createRes = await postChats(
			new Request("http://test/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "", kind: "paper", paper: { cacheKey: seeded.cacheKey } }),
			}),
		);
		assert.equal(createRes.status, 200);
		const created = (await createRes.json()) as { id: string; title: string };

		const providerId = "paper-flow-faux";
		const capturedContexts: TranscriptContext[] = [];
		const faux = createFauxCore({});
		const fauxModel = { ...faux.getModel(), provider: providerId, id: "paper-test-model" };
		faux.setResponses([
			fauxAssistantMessage([fauxText("生产链路论文精读已正常启动。")]),
		]);
		piModels().setProvider(
			createProvider({
				id: providerId,
				models: [fauxModel],
				auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } },
				api: {
					stream: (m, ctx, opts) => {
						capturedContexts.push(ctx);
						return faux.streamSimple(m, ctx, opts);
					},
					streamSimple: (m, ctx, opts) => {
						capturedContexts.push(ctx);
						return faux.streamSimple(m, ctx, opts);
					},
				},
			}),
		);

		const pluginDir = path.join(TMP_DATA, "paper-flow-plugins");
		const addonDist = path.join(pluginDir, "paper-addon", "dist");
		fs.mkdirSync(addonDist, { recursive: true });
		fs.writeFileSync(
			path.join(addonDist, "manifest.json"),
			JSON.stringify({ apiVersion: 1, id: "paper-addon", name: "paper-addon", version: "1.0.0", minAppVersion: "0.3.0", backend: "backend.cjs", main: "main.js" }),
		);
		fs.writeFileSync(
			path.join(addonDist, "backend.cjs"),
			[
				"exports.activate = ctx => {",
				"  ctx.registerInstructions({ agents: ['paper'], text: 'Paper plugin instruction' });",
				"  ctx.registerTools({ agents: ['paper'], create: () => [{ name: 'paper_plugin_helper', label: 'paper_plugin_helper', description: 'Helper', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [{ type: 'text', text: 'ok' }], details: null }) }] });",
				"};",
			].join("\n"),
		);
		fs.writeFileSync(path.join(addonDist, "main.js"), "export function activate() {}");
		const host = createPluginHost({
			directory: pluginDir,
			appVersion: "0.7.0",
			createServices: () => ({
				learning: {} as never,
				inference: {} as never,
				agents: { dispose: async () => {} } as never,
				workers: { dispose: async () => {} } as never,
				createBackgroundTool: () => {
					throw new Error("unused");
				},
			}),
		});
		const globals = globalThis as typeof globalThis & { __lhPlugins?: unknown };
		const previousPlugins = globals.__lhPlugins;
		const ready = (async () => {
			await host.initialize();
			await host.setEnabled("paper-addon", true);
		})();
		globals.__lhPlugins = { host, ready };

		try {
			chatStore.saveSettings(created.id, { model: { provider: providerId, id: fauxModel.id } });
			const req = new Request("http://test/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chatId: created.id, input: { type: "text", text: "请对这篇主论文进行全篇鸟瞰并开始精读。" } }),
			});
			const ack = await handleChatRequest(req);
			assert.equal(ack.status, 200, await ack.clone().text());
			const handle = runningTurn(created.id);
			const sse = handle ? await new Response(handle.subscribe()).text() : "";

			assert.equal(capturedContexts.length, 1, `expected model call, sse=${sse}`);
			const system = capturedContexts[0]!.messages.find((m) => m.role === "system");
			assert.ok(system && system.role === "system");
			const systemText = typeof system.content === "string" ? system.content : system.content.map((c) => c.text).join("\n");
			assert.ok(systemText.includes("Paper Deep-Reading Agent"));
			assert.ok(systemText.includes("Paper plugin instruction"));
			assert.ok(system.toolsAdded?.some((t) => t.name === "paper_outline"));
			assert.ok(system.toolsAdded?.some((t) => t.name === "paper_plugin_helper"));
			const saved = chatStore.getChat(created.id)!;
			const savedMessages = saved.paper?.sections?.overview?.messages ?? saved.messages;
			assert.ok(savedMessages.some((m) => m.role === "assistant" && m.content.some((c) => c.type === "text" && c.text.includes("生产链路论文精读已正常启动"))));
		} finally {
			if (previousPlugins === undefined) delete globals.__lhPlugins;
			else globals.__lhPlugins = previousPlugins;
			await host.dispose();
			piModels().deleteProvider(providerId);
		}
	});
});

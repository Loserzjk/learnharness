/**
 * Paper section-threads cross-section context, inline digests, fallback excerpts,
 * and section-scoped compaction tests (Ticket 02).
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
	type FauxResponseFactory,
	type FauxResponseStep,
	type TranscriptContext,
} from "@earendil-works/pi-ai";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-paper-sec-ctx-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const { PATHS } = await import("../config.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { piModels } = await import("../src/agent/models.ts");
const { createPaperAgent } = await import("../src/agent/teacher-agent.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { ensureCompacted } = await import("../src/server/compaction.ts");
const { activeCompactionOf } = await import("../src/core/index.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { POST: postChats } = await import("../app/api/chats/route.ts");
const { createProvider } = await import("@earendil-works/pi-ai");

function seedFakeMineruCache(sha = "c".repeat(64), tier = "standard" as const) {
	const cacheKey = `${sha}_${tier}`;
	const cacheDir = path.join(PATHS.mineruCache, cacheKey);
	fs.mkdirSync(cacheDir, { recursive: true });
	const sourcePdf = path.join(TMP_DATA, "sec-ctx-paper.pdf");
	fs.writeFileSync(sourcePdf, "%PDF-1.4\n%fake\n");

	const page1Md = [
		"# Context Sectioned Paper",
		"",
		"## Abstract",
		"",
		"Abstract content about sparse attention.",
		"",
		"## 1 Introduction",
		"",
		"Intro content explaining quadratic bottleneck.",
	].join("\n");
	const page2Md = [
		"## 2 Method",
		"",
		"Short parent intro.",
		"",
		"### 2.1 Encoder",
		"",
		"Encoder uses block-sparse routing with parameter $k = 8$.",
		"",
		"### 2.2 Decoder",
		"",
		"Decoder reconstructs latent tokens.",
	].join("\n");

	fs.writeFileSync(path.join(cacheDir, "markdown.md"), `${page1Md}\n\n${page2Md}\n`, "utf8");
	fs.writeFileSync(
		path.join(cacheDir, "pages.json"),
		JSON.stringify({
			pageCount: 2,
			pages: [
				{ page: 1, markdown: page1Md, images: [] },
				{ page: 2, markdown: page2Md, images: [] },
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
			imageFiles: [],
			createdAt: now,
			updatedAt: now,
		}),
		"utf8",
	);

	return { cacheKey };
}

async function createPaperChat(cacheKey: string, title = "Context Test Paper"): Promise<string> {
	const res = await postChats(
		new Request("http://localhost/api/chats", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title,
				kind: "paper",
				paper: { kind: "mineru-cache", cacheKey, label: title },
			}),
		}),
	);
	assert.equal(res.status, 200);
	const body = (await res.json()) as { id: string };
	return body.id;
}

async function runScriptedTurn(
	chatId: string,
	input: Record<string, unknown>,
	steps: FauxResponseStep[],
	sectionId?: string,
	capturedContexts?: TranscriptContext[],
): Promise<void> {
	const providerId = `faux-ctx-${Math.random().toString(36).slice(2, 8)}`;
	const faux = createFauxCore({});
	const fauxModel = { ...faux.getModel(), provider: providerId, id: "faux-ctx-model" };
	faux.setResponses(
		steps.map((step): FauxResponseFactory => {
			return (...args) => {
				capturedContexts?.push(args[0]);
				return typeof step === "function" ? step(...args) : step;
			};
		}),
	);
	piModels().setProvider(
		createProvider({
			id: providerId,
			models: [fauxModel],
			auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } },
			api: {
				stream: (m, ctx, opts) => faux.streamSimple(m, ctx, opts),
				streamSimple: (m, ctx, opts) => faux.streamSimple(m, ctx, opts),
			},
		}),
	);
	chatStore.saveSettings(chatId, {
		model: { provider: providerId, id: fauxModel.id },
	});
	try {
		const res = await handleChatRequest(
			new Request("http://localhost/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chatId, input, ...(sectionId ? { sectionId } : {}) }),
			}),
		);
		assert.equal(res.status, 200);
		const handle = runningTurn(chatId);
		if (handle) await new Response(handle.subscribe()).text();
	} finally {
		piModels().deleteProvider(providerId);
	}
}

function systemTextOf(context: TranscriptContext): string {
	return context.messages
		.filter((m) => m.role === "system")
		.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
		.join("\n");
}

function nonSystemWireTextOf(context: TranscriptContext): string {
	return JSON.stringify(context.messages.filter((m) => m.role !== "system"));
}

describe("Paper section-threads cross-section context & compaction (Ticket 02)", () => {
	after(() => {
		fs.rmSync(TMP_DATA, { recursive: true, force: true });
	});

	it("persists inline summary from paper_advance_section, injects cross-section context pack, falls back for incomplete sections, and isolates section histories", async () => {
		const { cacheKey } = seedFakeMineruCache();
		const chatId = await createPaperChat(cacheKey);

		const overviewContexts: TranscriptContext[] = [];
		await runScriptedTurn(
			chatId,
			{ type: "text", text: "请帮我精读这篇论文，我重点关注稀疏路由公式。", images: [] },
			[
				fauxAssistantMessage([
					fauxToolCall("paper_set_outline", {
						sections: [
							{ id: "sec-1", title: "1 Introduction", depth: 1, pageStart: 1, pageEnd: 1 },
							{ id: "sec-2", title: "2 Method", depth: 1, pageStart: 2, pageEnd: 2 },
							{ id: "sec-2-1", title: "2.1 Encoder", depth: 2, parentId: "sec-2", pageStart: 2, pageEnd: 2 },
							{ id: "sec-2-2", title: "2.2 Decoder", depth: 2, parentId: "sec-2", pageStart: 2, pageEnd: 2 },
						],
					}),
					fauxToolCall("paper_advance_section", {
						sectionId: "overview",
						action: "complete",
						summary: "OVERVIEW_DIGEST_SENTINEL: 论文提出块稀疏注意力以降低二次复杂度；学习者重点关注稀疏路由公式。",
					}),
				]),
				fauxAssistantMessage([
					fauxText("OVERVIEW_PROSE_ONLY_RAW: 已完成全篇鸟瞰与路线规划。"),
				]),
			],
			"overview",
			overviewContexts,
		);

		const afterOverview = chatStore.getChat(chatId);
		assert.equal(
			afterOverview?.paper?.sections?.overview?.digest?.text,
			"OVERVIEW_DIGEST_SENTINEL: 论文提出块稀疏注意力以降低二次复杂度；学习者重点关注稀疏路由公式。",
		);
		assert.equal(afterOverview?.paper?.sections?.overview?.digest?.source, "complete");
		// Overview turn itself must NOT self-reference overview digest
		assert.ok(!systemTextOf(overviewContexts[0]!).includes("OVERVIEW_DIGEST_SENTINEL"));

		// Turn in sec-1 WITHOUT calling complete -> should trigger local fallback excerpt when moving to sec-2-1
		const sec1Contexts: TranscriptContext[] = [];
		await runScriptedTurn(
			chatId,
			{ type: "paper-jump", sectionId: "sec-1" },
			[
				fauxAssistantMessage([
					fauxToolCall("paper_advance_section", { sectionId: "sec-1", action: "enter" }),
				]),
				fauxAssistantMessage([
					fauxText("SEC1_FALLBACK_SENTINEL: 第 1 节指出标准注意力存在 O(N^2) 显存与计算瓶颈，这是引入稀疏路由的动机。"),
				]),
			],
			"sec-1",
			sec1Contexts,
		);

		// sec-1 model history must NOT contain overview raw prose
		const sec1WireText = nonSystemWireTextOf(sec1Contexts[0]!);
		assert.ok(!sec1WireText.includes("OVERVIEW_PROSE_ONLY_RAW"));
		// sec-1 systemPrompt must contain overview digest and outline
		const sys1 = systemTextOf(sec1Contexts[0]!);
		assert.ok(sys1.includes("OVERVIEW_DIGEST_SENTINEL"));
		assert.ok(sys1.includes("1 Introduction"));
		assert.ok(sys1.includes("paper_read"));
		assert.ok(sys1.includes("paper_search"));

		// Jump to sec-2-1 (child of 2 Method) without completing sec-1
		const sec21Contexts: TranscriptContext[] = [];
		await runScriptedTurn(
			chatId,
			{ type: "paper-jump", sectionId: "sec-2-1" },
			[
				fauxAssistantMessage([
					fauxToolCall("paper_advance_section", {
						sectionId: "sec-2-1",
						action: "complete",
						summary: "SEC21_DIGEST_SENTINEL: 编码器采用 k=8 的块稀疏路由。",
					}),
				]),
				fauxAssistantMessage([
					fauxText("2.1 Encoder 讲解完成。"),
				]),
			],
			"sec-2-1",
			sec21Contexts,
		);

		const sys21 = systemTextOf(sec21Contexts[0]!);
		// Current section location & parent path
		assert.ok(sys21.includes("2.1 Encoder"));
		assert.ok(sys21.includes("2 Method"));
		// Overview digest + sec-1 deterministic fallback excerpt
		assert.ok(sys21.includes("OVERVIEW_DIGEST_SENTINEL"));
		assert.ok(sys21.includes("SEC1_FALLBACK_SENTINEL"));
		// Raw messages from overview and sec-1 must NOT be in sec-2-1 model messages
		const sec21WireText = nonSystemWireTextOf(sec21Contexts[0]!);
		assert.ok(!sec21WireText.includes("OVERVIEW_PROSE_ONLY_RAW"));
		assert.ok(!sec21WireText.includes("SEC1_FALLBACK_SENTINEL"));
	});

	it("carries recent learner background into a later section before the overview is completed", async () => {
		const { cacheKey } = seedFakeMineruCache("f".repeat(64));
		const chatId = await createPaperChat(cacheKey);
		await runScriptedTurn(chatId, { type: "text", text: "Start", images: [] }, [
			fauxAssistantMessage([fauxToolCall("paper_set_outline", { sections: [
				{ id: "intro", title: "Introduction", depth: 1, pageStart: 1, pageEnd: 1 },
			] })]),
			fauxAssistantMessage([fauxText("What is your background?")]),
		], "overview");
		await runScriptedTurn(chatId, { type: "text", text: "I know statistics and care about causal inference.", images: [] }, [
			fauxAssistantMessage([fauxText("We can focus on that.")]),
		], "overview");
		const contexts: TranscriptContext[] = [];
		await runScriptedTurn(chatId, { type: "paper-jump", sectionId: "intro" }, [
			fauxAssistantMessage([fauxText("Introduction")]),
		], "intro", contexts);
		assert.match(systemTextOf(contexts[0]!), /I know statistics and care about causal inference/);
	});

	it("compacts only the target section thread without affecting other sections or top-level messages, and subsequent turns load post-compaction history only", async () => {
		const { cacheKey } = seedFakeMineruCache("e".repeat(64));
		const chatId = await createPaperChat(cacheKey, "Compaction Section Paper");

		// Turn 0: set outline in overview
		await runScriptedTurn(
			chatId,
			{ type: "text", text: "Start overview", images: [] },
			[
				fauxAssistantMessage([
					fauxToolCall("paper_set_outline", {
						sections: [
							{ id: "sec-1", title: "1 Introduction", depth: 1, pageStart: 1, pageEnd: 1 },
							{ id: "sec-2", title: "2 Method", depth: 1, pageStart: 2, pageEnd: 2 },
						],
					}),
				]),
				fauxAssistantMessage([fauxText("Overview ready.")]),
			],
			"overview",
		);

		// Populate sec-1 with multiple turns so compaction has a valid cut (keepRecentTokens ~20k)
		await runScriptedTurn(
			chatId,
			{ type: "paper-jump", sectionId: "sec-1" },
			[fauxAssistantMessage([fauxText("SEC1_EARLY_PRE_COMPACTION_TEXT: " + "A".repeat(400))])],
			"sec-1",
		);
		await runScriptedTurn(
			chatId,
			{ type: "text", text: "Follow-up 1 in sec-1: " + "B".repeat(400), images: [] },
			[fauxAssistantMessage([fauxText("SEC1_MID_TEXT: " + "C".repeat(400))])],
			"sec-1",
		);
		await runScriptedTurn(
			chatId,
			{ type: "text", text: "Follow-up 2 in sec-1: " + "D".repeat(400), images: [] },
			[fauxAssistantMessage([fauxText("SEC1_RECENT_TAIL_TEXT: " + "补充说明。".repeat(18_000))])],
			"sec-1",
		);

		// Populate sec-2 with its own independent message
		await runScriptedTurn(
			chatId,
			{ type: "paper-jump", sectionId: "sec-2" },
			[fauxAssistantMessage([fauxText("SEC2_UNTOUCHED_TEXT")])],
			"sec-2",
		);

		const before = chatStore.getChat(chatId)!;
		const sec2BeforeIds = before.paper!.sections!["sec-2"]!.messages.map((m) => m.id);
		const overviewBeforeIds = before.paper!.sections!.overview!.messages.map((m) => m.id);

		const dummyFaux = createFauxCore({});
		await ensureCompacted(
			{
				chatStore,
				engine: { model: dummyFaux.getModel() } as never,
				modelId: "faux:compactor",
				kind: "paper",
				sectionId: "sec-1",
				thresholdTokens: 10_000,
				systemPromptTokens: 20,
				summarize: async (prompt: string) => {
					assert.ok(prompt.includes("SEC1_EARLY_PRE_COMPACTION_TEXT"));
					assert.ok(!prompt.includes("SEC2_UNTOUCHED_TEXT"));
					return {
						summary: "SEC1_COMPACTION_SUMMARY_SENTINEL",
						usage: {
							input: 120,
							output: 30,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 150,
							cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
						},
					};
				},
			} as never,
			chatId,
		);

		const afterCompact = chatStore.getChat(chatId)!;
		assert.equal(afterCompact.messages.length, 0);
		const sec1Messages = afterCompact.paper!.sections!["sec-1"]!.messages;
		const sec1Marker = activeCompactionOf(sec1Messages);
		assert.ok(sec1Marker, "sec-1 should have an active compaction marker");
		assert.ok(sec1Marker.content.includes("SEC1_COMPACTION_SUMMARY_SENTINEL"));

		// Other sections remain completely untouched
		assert.deepEqual(
			afterCompact.paper!.sections!["sec-2"]!.messages.map((m) => m.id),
			sec2BeforeIds,
		);
		assert.deepEqual(
			afterCompact.paper!.sections!.overview!.messages.map((m) => m.id),
			overviewBeforeIds,
		);
		assert.equal(activeCompactionOf(afterCompact.paper!.sections!["sec-2"]!.messages), null);

		// Next turn in sec-1 should see SEC1_COMPACTION_SUMMARY_SENTINEL and NOT SEC1_EARLY_PRE_COMPACTION_TEXT
		const postCompactContexts: TranscriptContext[] = [];
		await runScriptedTurn(
			chatId,
			{ type: "text", text: "Post-compaction question in sec-1", images: [] },
			[fauxAssistantMessage([fauxText("Post-compaction answer.")])],
			"sec-1",
			postCompactContexts,
		);
		const wireAfterCompact = nonSystemWireTextOf(postCompactContexts[0]!);
		assert.ok(wireAfterCompact.includes("SEC1_COMPACTION_SUMMARY_SENTINEL"));
		assert.ok(!wireAfterCompact.includes("SEC1_EARLY_PRE_COMPACTION_TEXT"));
		assert.ok(!wireAfterCompact.includes("SEC2_UNTOUCHED_TEXT"));
	});

	it("enforces digest length guardrail and includes Ticket 02 rules in Paper agent prompt segments", async () => {
		const { buildPaperCrossSectionContextPack, initPaperSectionThreads } = await import("../src/core/index.ts");
		const { composeInstructions } = await import("../src/agent/teacher-agent.ts");

		const paperPrompt = composeInstructions("paper");
		assert.ok(paperPrompt.includes("Single-section focus boundary"));
		assert.ok(paperPrompt.includes("Parent chapters with introductory text"));
		assert.ok(paperPrompt.includes("Inline completion digest"));
		assert.ok(paperPrompt.includes("Early synthesis disclosure"));

		const sections = initPaperSectionThreads();
		const outlineSections = Array.from({ length: 10 }, (_, i) => ({
			id: `sec-${i + 1}`,
			title: `Section ${i + 1}`,
			depth: 1,
		}));
		for (let i = 0; i < 9; i++) {
			sections[`sec-${i + 1}`] = {
				sectionId: `sec-${i + 1}`,
				messages: [],
				updatedAt: new Date().toISOString(),
				digest: {
					text: `DIGEST_${i + 1}_` + "X".repeat(600),
					source: "complete",
					updatedAt: new Date().toISOString(),
				},
			};
		}
		const pack = buildPaperCrossSectionContextPack(
			{
				source: { kind: "pdf", sourcePath: "/tmp/x.pdf" },
				status: "ready",
				sectionMode: "threads",
				outline: { version: 1, sections: outlineSections },
				sections,
			},
			"sec-10",
			{ maxDigestsChars: 1500 },
		);
		assert.ok(pack.includes("长度护栏"));
		assert.ok(pack.includes("DIGEST_9_"));
		assert.ok(!pack.includes("DIGEST_1_"));
		sections["sec-9"]!.digest!.text = "OVERSIZED_" + "Z".repeat(3000);
		const bounded = buildPaperCrossSectionContextPack({
			source: { kind: "pdf", sourcePath: "/tmp/x.pdf" }, status: "ready", sectionMode: "threads",
			outline: { version: 1, sections: outlineSections }, sections,
		}, "sec-10", { maxDigestsChars: 1500 });
		assert.ok(!bounded.includes("Z".repeat(1500)), "a single digest must also respect the total limit");
	});
});

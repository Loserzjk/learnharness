/**
 * Long-paper (>50 pages) end-to-end scripted turn flow & post-compaction lookup test (Ticket 06):
 * - Opening builds hierarchical 带读路线 from paper_outline + Abstract/Conclusion only.
 * - Reading loads sections incrementally on demand via paper_read.
 * - Compaction (kind: "paper") preserves 论文精读状态快照 (reading route statuses,
 *   notation, conclusions, weak spots, MinerU lookup reminder).
 * - Post-compaction turn can still look up earlier formulas/definitions via paper_search / paper_read.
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

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-paper-long-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const { PATHS } = await import("../config.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { createPaperAgent } = await import("../src/agent/teacher-agent.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { ensureCompacted } = await import("../src/server/compaction.ts");
const { activeCompactionOf } = await import("../src/core/index.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { POST: postChats } = await import("../app/api/chats/route.ts");

function seedLongMineruPaper(pageCount = 56) {
	const sha = "d".repeat(64);
	const tier = "standard" as const;
	const cacheKey = `${sha}_${tier}`;
	const cacheDir = path.join(PATHS.mineruCache, cacheKey);
	fs.mkdirSync(cacheDir, { recursive: true });

	const pages: Array<{ page: number; markdown: string; images: string[] }> = [];
	for (let p = 1; p <= pageCount; p++) {
		let md = "";
		if (p === 1) {
			md = [
				"# Deep Survey on Variational Inference",
				"",
				"## Abstract",
				"",
				"We survey variational inference methods across 56 pages of theory and practice.",
			].join("\n");
		} else if (p === 2) {
			md = [
				"## 1 Introduction",
				"",
				"Bayesian latent variable models require intractable posterior approximations.",
			].join("\n");
		} else if (p === 3) {
			md = [
				"## 2 Variational Formulation",
				"",
				"The evidence lower bound (FORMULA_ELBO_SENTINEL_56) is defined as:",
				"",
				"$$\\mathrm{ELBO}(q) = \\mathbb{E}_{q(z)}[\\log p(x, z)] - \\mathbb{E}_{q(z)}[\\log q(z)]$$",
			].join("\n");
		} else if (p >= 4 && p <= 10) {
			md = `Detailed derivation of KL divergence properties on page ${p}.`;
		} else if (p === 11) {
			md = [
				"## 3 Amortized Inference",
				"",
				"Amortized variational inference uses an inference network q_phi(z|x).",
			].join("\n");
		} else if (p === 30) {
			md = [
				"## 4 Experiments",
				"",
				"We evaluate on ImageNet and CIFAR-10 benchmarks.",
			].join("\n");
		} else if (p === 51) {
			md = [
				"## 5 Conclusion",
				"",
				"Variational inference scales Bayesian modeling to massive datasets.",
			].join("\n");
		} else {
			md = `Survey body paragraph on page ${p} covering empirical ablations and bounds.`;
		}
		pages.push({ page: p, markdown: md, images: [] });
	}

	const fullMd = pages.map((p) => p.markdown).join("\n\n") + "\n";
	fs.writeFileSync(path.join(cacheDir, "markdown.md"), fullMd, "utf8");
	fs.writeFileSync(path.join(cacheDir, "pages.json"), JSON.stringify({ pageCount, pages }), "utf8");
	const now = new Date().toISOString();
	fs.writeFileSync(
		path.join(cacheDir, "meta.json"),
		JSON.stringify({
			version: 1,
			parser: "mineru",
			sha256: sha,
			tier,
			backend: "pipeline",
			pageCount,
			sourcePaths: [path.join(TMP_DATA, "survey56.pdf")],
			imageFiles: [],
			createdAt: now,
			updatedAt: now,
		}),
		"utf8",
	);
	return { cacheKey };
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

async function runTurn(chatId: string, text: string, engine: ReturnType<typeof scripted>["engine"]) {
	const req = new Request("http://test/api/chat", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chatId, input: { type: "text", text } }),
	});
	const res = await handleChatRequest(req, (opts) =>
		createPaperAgent(
			{
				chatId,
				chatStore,
				jobStore: { list: () => [], get: () => null, create: () => { throw new Error("unused"); }, update: () => {}, delete: () => false } as never,
				spawn: () => {},
			},
			{ engine, messages: opts.messages },
		),
	);
	assert.equal(res.status, 200);
	const handle = runningTurn(chatId);
	if (handle) await new Response(handle.subscribe()).text();
}

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

describe("long-paper (>50 pages) compaction snapshot & post-compaction MinerU lookup (Ticket 06)", () => {
	it("opens >50-page paper via skeleton + Abstract/Conclusion, compacts with paper snapshot, and looks up earlier formula post-compaction", async () => {
		const { cacheKey } = seedLongMineruPaper(56);

		const createRes = await postChats(
			new Request("http://localhost/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					title: "",
					kind: "paper",
					paper: { cacheKey },
				}),
			}),
		);
		assert.equal(createRes.status, 200);
		const created = (await createRes.json()) as { id: string; title: string };
		assert.equal(chatStore.getChat(created.id)?.kind, "paper");
		chatStore.saveSettings(created.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });

		// Turn 1: Opening — paper_outline, read Abstract (p.1) & Conclusion (p.51..56), set hierarchical outline
		const turn1 = scripted([
			fauxAssistantMessage([fauxToolCall("paper_outline", {})], { stopReason: "toolUse" }),
			(ctx) => {
				const lastText = JSON.stringify(ctx.messages.at(-1));
				assert.ok(lastText.includes("Pages: 56"), "paper_outline reports 56 pages");
				return fauxAssistantMessage(
					[
						fauxToolCall("paper_read", { sectionId: "abstract" }),
						fauxToolCall("paper_read", { pageStart: 51, pageEnd: 56 }),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage(
				[
					fauxToolCall("paper_set_outline", {
						sections: [
							{ id: "abstract", title: "Abstract", depth: 1, pageStart: 1, pageEnd: 1 },
							{ id: "sec-1", title: "1 Introduction", depth: 1, pageStart: 2, pageEnd: 2 },
							{ id: "sec-2", title: "2 Variational Formulation", depth: 1, pageStart: 3, pageEnd: 10 },
							{ id: "sec-3", title: "3 Amortized Inference", depth: 1, pageStart: 11, pageEnd: 29 },
							{ id: "sec-4", title: "4 Experiments", depth: 1, pageStart: 30, pageEnd: 50 },
							{ id: "sec-5", title: "5 Conclusion", depth: 1, pageStart: 51, pageEnd: 56 },
						],
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("全篇鸟瞰：这篇 56 页综述系统梳理了变分推断的理论与实践。")], {
				stopReason: "stop",
			}),
		]);
		await runTurn(created.id, "开始精读", turn1.engine);

		// Turn 2: Read section 2 incrementally & produce long prose so compaction cuts earlier turns
		const longDeconstruction = "精读拆解：ELBO 公式由期望对数联合概率与熵项构成。" + "深入推导与符号说明。".repeat(8_000);
		const turn2 = scripted([
			fauxAssistantMessage(
				[
					fauxToolCall("paper_advance_section", { sectionId: "sec-2", action: "enter" }),
					fauxToolCall("paper_read", { sectionId: "sec-2" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall("paper_bilingual_excerpt", {
						paragraphStart: 4,
						paragraphEnd: 5,
						translations: ["证据下界（ELBO）定义为：", "$$\\mathrm{ELBO}(q) = \\mathbb{E}_{q(z)}[\\log p(x, z)] - \\mathbb{E}_{q(z)}[\\log q(z)]$$"],
						sectionTitle: "2 Variational Formulation",
					}),
					fauxText(longDeconstruction),
				],
				{ stopReason: "stop" },
			),
		]);
		await runTurn(created.id, "进入第 2 节", turn2.engine);

		// Add another user + assistant exchange so the cut advances past Turn 1 & Turn 2's paper_read
		const turn2b = scripted([
			fauxAssistantMessage(
				[
					fauxToolCall("paper_advance_section", { sectionId: "sec-3", action: "enter" }),
					fauxText("精读拆解第 3 节：摊还变分推断引入识别网络 q_phi(z|x)。" + "补充说明。".repeat(12_000)),
				],
				{ stopReason: "stop" },
			),
		]);
		await runTurn(created.id, "继续第 3 节", turn2b.engine);

		// Trigger compaction with kind: "paper"
		let capturedCompactionPrompt = "";
		await ensureCompacted(
			{
				chatStore,
				engine: { model: { provider: "faux", id: "test", contextWindow: 1_000_000 } } as never,
				modelId: "faux:test",
				kind: "paper",
				thresholdTokens: 10_000,
				systemPromptTokens: 100,
				summarize: async (prompt) => {
					capturedCompactionPrompt = prompt;
					return {
						summary: [
							"## Reading route progress",
							"- [visited] 2 Variational Formulation (sec-2, pp. 3-10)",
							"- [current] 3 Amortized Inference (sec-3, pp. 11-29)",
							"",
							"## Core notation and definitions",
							"- ELBO(q): Evidence Lower Bound (sec-2, p. 3)",
							"- q_phi(z|x): Amortized inference network (sec-3, p. 11)",
							"",
							"## Established main conclusions",
							"- ELBO = E_q[log p(x, z)] - E_q[log q(z)]",
							"",
							"## Learner understanding, weak spots, and open questions",
							"- Open: none",
							"",
							"## The current moment & source lookup reminder",
							"- Currently in sec-3; use paper_read / paper_search for earlier verbatim formulas.",
						].join("\n"),
						usage: {
							input: 500,
							output: 200,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 700,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					};
				},
			},
			created.id,
		);

		assert.ok(capturedCompactionPrompt.includes("[visited] 2 Variational Formulation (sec-2, pp. 3-10)"));
		assert.ok(capturedCompactionPrompt.includes("[current] 3 Amortized Inference (sec-3, pp. 11-29)"));
		assert.ok(capturedCompactionPrompt.includes("paper_read"));
		const savedAfter = chatStore.getChat(created.id)!;
		const savedAfterMessages = savedAfter.paper?.sectionMode === "threads" ? (savedAfter.paper.sections?.overview?.messages ?? []) : savedAfter.messages;
		assert.ok(activeCompactionOf(savedAfterMessages), "compaction marker persisted");

		// Turn 3 (Post-compaction): Look up earlier formula from page 3 via paper_search + paper_read
		let sawCompactionSummary = false;
		let sawDroppedTurn1Read = false;
		const turn3 = scripted([
			(ctx) => {
				const serialized = JSON.stringify(ctx.messages);
				sawCompactionSummary = serialized.includes("Core notation and definitions");
				sawDroppedTurn1Read = serialized.includes("We survey variational inference methods across 56 pages");
				return fauxAssistantMessage([fauxToolCall("paper_search", { query: "FORMULA_ELBO_SENTINEL_56" })], {
					stopReason: "toolUse",
				});
			},
			(ctx) => {
				const searchResult = JSON.stringify(ctx.messages.at(-1));
				assert.ok(searchResult.includes("Page 3"), "paper_search locates page 3");
				return fauxAssistantMessage([fauxToolCall("paper_read", { pageStart: 3, pageEnd: 3 })], {
					stopReason: "toolUse",
				});
			},
			(ctx) => {
				const readResult = JSON.stringify(ctx.messages.at(-1));
				assert.ok(readResult.includes("FORMULA_ELBO_SENTINEL_56"), "post-compaction paper_read retrieves exact formula verbatim");
				return fauxAssistantMessage(
					[fauxText("已回查第 3 页原文：ELBO(q) = E_q[log p(x, z)] - E_q[log q(z)]。")],
					{ stopReason: "stop" },
				);
			},
		]);
		await runTurn(created.id, "帮我回查第 2 节的 ELBO 原文公式", turn3.engine);

		assert.equal(sawCompactionSummary, true, "post-compaction turn receives structured paper snapshot summary");
		assert.equal(sawDroppedTurn1Read, false, "dropped pre-cut MinerU read is not re-sent");
	});
});

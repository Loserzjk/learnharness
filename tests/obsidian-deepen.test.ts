import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, normalizeContext, type TranscriptContext } from "@earendil-works/pi-ai";
import type { ModelRole } from "../config.ts";
import {
	BACKGROUND_MODEL_ROLES,
	ModelsNotConfiguredError,
	ProviderKeyMissingError,
	ROLE_SLOT,
	sanitizeUserSettings,
	type UserSettings,
} from "../src/core/settings.ts";
import { PRACTICE_CONCLUDE_TOOL, PRACTICE_PROBLEM_TOOL } from "../src/core/native-messages.ts";
import { resolveRoleSpec, resolveSettings } from "../src/core/settings-resolution.ts";
import { parseAgentSettingsBody } from "../src/server/settings-body.ts";
import type { ChatRecord, ChatSummary, GraphChain, GraphNode } from "../src/core/contracts.ts";

const strong = { model: { provider: "anthropic", id: "claude-sonnet-4" }, thinkingLevel: "high" as const };
const cheap = { model: { provider: "openai", id: "gpt-4o-mini" }, thinkingLevel: "low" as const };
const overrideModel = { provider: "openrouter", id: "deepseek/deepseek-chat" };

describe("Ticket 08 Slice 1 — atomicDeepener model role & settings resolution", () => {
	it("registers atomicDeepener in BACKGROUND_MODEL_ROLES defaulting to the cheap slot", () => {
		const role: ModelRole = "atomicDeepener";
		assert.equal(ROLE_SLOT[role], "cheap");
		assert.ok((BACKGROUND_MODEL_ROLES as readonly string[]).includes("atomicDeepener"));
	});

	it("follows the cheap slot when no atomicDeepener override is set, and never falls back to strong", () => {
		const withCheap: UserSettings = { version: 1, models: { strong, cheap } };
		assert.deepEqual(resolveRoleSpec("atomicDeepener" as ModelRole, withCheap), {
			provider: "openai",
			id: "gpt-4o-mini",
			thinkingLevel: "low",
		});

		const onlyStrong: UserSettings = { version: 1, models: { strong } };
		assert.equal(resolveRoleSpec("atomicDeepener" as ModelRole, onlyStrong), undefined);
	});

	it("supports independent atomicDeepener model and thinkingLevel overrides (both partial and full)", () => {
		const thinkingOnly: UserSettings = {
			version: 1,
			models: { cheap },
			agent: { models: { atomicDeepener: { thinkingLevel: "medium" } } } as UserSettings["agent"],
		};
		assert.deepEqual(resolveRoleSpec("atomicDeepener" as ModelRole, thinkingOnly), {
			provider: "openai",
			id: "gpt-4o-mini",
			thinkingLevel: "medium",
		});

		const fullOverride: UserSettings = {
			version: 1,
			models: { cheap },
			agent: {
				models: {
					atomicDeepener: { model: overrideModel, thinkingLevel: "high" },
				},
			} as UserSettings["agent"],
		};
		assert.deepEqual(resolveRoleSpec("atomicDeepener" as ModelRole, fullOverride), {
			provider: "openrouter",
			id: "deepseek/deepseek-chat",
			thinkingLevel: "high",
		});

		const resolved = resolveSettings(fullOverride);
		assert.equal(resolved.agent.models["atomicDeepener" as keyof typeof resolved.agent.models]?.id, "deepseek/deepseek-chat");
	});

	it("preserves atomicDeepener override through sanitizeUserSettings and parseAgentSettingsBody", () => {
		const sanitized = sanitizeUserSettings({
			version: 1,
			agent: {
				models: {
					atomicDeepener: { model: overrideModel, thinkingLevel: "medium" },
				},
			},
		});
		assert.ok(sanitized);
		assert.deepEqual(
			(sanitized.agent?.models as Record<string, unknown> | undefined)?.atomicDeepener,
			{ model: overrideModel, thinkingLevel: "medium" },
		);

		const parsed = parseAgentSettingsBody({
			models: {
				atomicDeepener: { model: overrideModel, thinkingLevel: "high" },
			},
		});
		assert.equal(parsed.ok, true);
		if (parsed.ok) {
			assert.deepEqual(
				(parsed.settings.models as Record<string, unknown> | undefined)?.atomicDeepener,
				{ model: overrideModel, thinkingLevel: "high" },
			);
		}
	});
});

describe("Ticket 08 Slice 2 — deepening store, context aggregation, BYOK gating, concurrency, single-flight & failure isolation", () => {
	const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-obsidian-deepen-s2-"));
	after(() => {
		fs.rmSync(testRoot, { recursive: true, force: true });
	});

	it("persists deepening records in PATHS.data shape keyed by nodeId without losing concurrent writes", async () => {
		const { createObsidianDeepeningStore } = await import("../src/store/obsidian-deepening.ts");
		const storeFile = path.join(testRoot, "concurrent-deepening.json");
		const store = createObsidianDeepeningStore(storeFile);

		await Promise.all([
			store.upsertDeepening({
				nodeId: "n_1",
				deepenedAt: "2026-12-06T10:00:00.000Z",
				model: "openai:gpt-4o-mini",
				thinkingLevel: "low",
				sourceFingerprint: "fp1",
				significantSourceKey: "sig1",
				provenanceCount: 1,
				significantSourceCount: 1,
				intuition: "Intuition 1",
				conditionsAndBoundaries: "Conditions 1",
				pitfallsAndCounterexamples: "Pitfalls 1",
				selfCheckQuestions: [{ question: "Q1?", answer: "A1." }],
			}),
			store.upsertDeepening({
				nodeId: "n_2",
				deepenedAt: "2026-12-06T10:00:01.000Z",
				model: "openai:gpt-4o-mini",
				thinkingLevel: "low",
				sourceFingerprint: "fp2",
				significantSourceKey: "sig2",
				provenanceCount: 1,
				significantSourceCount: 1,
				intuition: "Intuition 2",
				conditionsAndBoundaries: "Conditions 2",
				pitfallsAndCounterexamples: "Pitfalls 2",
				selfCheckQuestions: [{ question: "Q2?", answer: "A2." }],
			}),
		]);

		const all = store.readAllDeepenings();
		assert.equal(Object.keys(all).length, 2);
		assert.equal(all.n_1?.intuition, "Intuition 1");
		assert.equal(all.n_2?.intuition, "Intuition 2");
	});

	it("enforces strict BYOK gating (models_not_configured and provider_key_missing) with zero silent fallback", async () => {
		const { createObsidianDeepeningService } = await import("../src/server/obsidian-deepen.ts");
		const { createObsidianDeepeningStore } = await import("../src/store/obsidian-deepening.ts");

		const node: GraphNode = {
			id: "n_byok",
			name: "高斯散度定理",
			statement: "封闭曲面通量等于散度的体积分。",
			aliases: [],
			createdAt: "2026-12-06T09:00:00.000Z",
			provenance: [{ chatId: "c_1", messageId: "m_1" }],
		};

		let currentSettings: UserSettings = { version: 1, models: { strong } };
		let keyPresentFlag = false;

		const service = createObsidianDeepeningService({
			deepeningStore: createObsidianDeepeningStore(path.join(testRoot, "byok.json")),
			readSettings: () => currentSettings,
			providerKeyPresent: () => keyPresentFlag,
			readGraph: () => ({ nodes: [node], chains: [], checkpoints: [], positions: {} }),
			listChatSummaries: (): ChatSummary[] => [
				{
					id: "c_1",
					kind: "teach",
					title: "场论",
					createdAt: "2026-12-06T09:00:00.000Z",
					updatedAt: "2026-12-06T09:10:00.000Z",
					messageCount: 2,
					phase: "teach",
					pendingQuestion: false,
					pendingProblem: false,
				},
			],
			getChat: () =>
				({
					id: "c_1",
					kind: "teach",
					title: "场论",
					createdAt: "2026-12-06T09:00:00.000Z",
					updatedAt: "2026-12-06T09:10:00.000Z",
					messages: [{ id: "m_1", role: "assistant", content: [{ type: "text", text: "矢量场的散度代表体元净流出率。" }], timestamp: 1 }],
				}) as unknown as ChatRecord,
			readOrganization: () => ({ version: 1, folders: [], placements: {} }),
			readSources: () => [],
		});

		await assert.rejects(
			() => service.run({ scope: "all" }),
			(err: unknown) => err instanceof ModelsNotConfiguredError && err.envelope.code === "models_not_configured",
		);

		currentSettings = {
			version: 1,
			models: { strong, cheap },
		};
		keyPresentFlag = false;
		await assert.rejects(
			() => service.run({ scope: "all" }),
			(err: unknown) =>
				err instanceof ProviderKeyMissingError &&
				err.envelope.code === "provider_key_missing" &&
				err.envelope.provider === "openai",
		);
	});

	it("aggregates explanation context, practice examples, weak points, respects worker concurrency, deduplicates single-flight, and isolates single-node failures", async () => {
		const { createObsidianDeepeningService } = await import("../src/server/obsidian-deepen.ts");
		const { createObsidianDeepeningStore } = await import("../src/store/obsidian-deepening.ts");
		const { configureWorkerRequestAdmission } = await import("../src/agent/worker-request-admission.ts");
		const { effectiveSettings } = await import("../src/server/stores.ts");

		configureWorkerRequestAdmission(() => 2);

		const nodes: GraphNode[] = [
			{
				id: "n_prem",
				name: "向量场散度定义",
				statement: "散度刻画微元体积内通量体密度。",
				aliases: ["div F"],
				createdAt: "2026-12-06T08:00:00.000Z",
				provenance: [{ chatId: "c_teach", messageId: "m_prem" }],
			},
			{
				id: "n_target",
				name: "高斯散度定理",
				statement: "闭合曲面的外通量等于包围区域散度的三重积分。",
				aliases: ["散度定理", "Gauss Divergence Theorem"],
				createdAt: "2026-12-06T08:05:00.000Z",
				provenance: [{ chatId: "c_teach", messageId: "m_target" }],
			},
			{
				id: "n_fail",
				name: "坏节点命题",
				statement: "用于验证单点失败隔离。",
				aliases: [],
				createdAt: "2026-12-06T08:06:00.000Z",
				provenance: [{ chatId: "c_teach", messageId: "m_fail" }],
			},
		];
		const chains: GraphChain[] = [
			{
				id: "arg_1",
				premises: ["n_prem"],
				conclusion: "n_target",
				provenance: [{ chatId: "c_teach", messageId: "" }],
				createdAt: "2026-12-06T08:10:00.000Z",
			},
		];

		const teachChat = {
			id: "c_teach",
			kind: "teach",
			title: "矢量分析",
			createdAt: "2026-12-06T08:00:00.000Z",
			updatedAt: "2026-12-06T08:30:00.000Z",
			messages: [
				{
					id: "m_prem",
					role: "assistant",
					content: [{ type: "text", text: "微元盒子六个面的通量相消只剩体散度之和。" }],
					timestamp: 1,
				},
				{
					id: "m_target",
					role: "assistant",
					content: [{ type: "text", text: "关键前提是向量场在闭区域内连续可微，否则奇点不能直接用散度定理。" }],
					timestamp: 2,
				},
				{
					id: "m_quiz",
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "tc_q1",
							name: "quiz",
							arguments: {
								question: "高斯散度定理中如果原点存在点电荷奇点还能直接体积分吗？",
								correctAnswer: "A",
								options: [
									{ id: "A", text: "不能，需挖去奇点球" },
									{ id: "B", text: "可以直接用" },
								],
								explanation: "场在奇点处不可微。",
							},
						},
					],
					timestamp: 3,
				},
				{
					id: "m_quiz_res",
					role: "toolResult",
					toolCallId: "tc_q1",
					toolName: "quiz",
					isError: false,
					content: [{ type: "text", text: "wrong" }],
					details: {
						questionText: "高斯散度定理中如果原点存在点电荷奇点还能直接体积分吗？",
						correct: false,
						answers: ["B"],
					},
					timestamp: 4,
				},
				{
					id: "m_fail",
					role: "assistant",
					content: [{ type: "text", text: "用于失败测试的解释段落。" }],
					timestamp: 5,
				},
			],
		} as unknown as ChatRecord;

		const practiceChat = {
			id: "c_prac",
			kind: "practice",
			title: "通量计算练习",
			createdAt: "2026-12-06T08:40:00.000Z",
			updatedAt: "2026-12-06T08:50:00.000Z",
			messages: [
				{
					id: "mp_ctx",
					role: "custom",
					customType: "graph-context",
					content: "context",
					display: false,
					details: { propositions: [{ id: "n_target", name: "高斯散度定理" }] },
					timestamp: 9,
				},
				{
					id: "mp_1",
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "tc_p1",
							name: PRACTICE_PROBLEM_TOOL,
							arguments: {
								statement: "计算 F = r/|r|^3 在单位球面上的外通量",
								target: ["n_target"],
								mode: "apply",
							},
						},
					],
					timestamp: 10,
				},
				{
					id: "mp_2",
					role: "toolResult",
					toolCallId: "tc_p1",
					toolName: PRACTICE_PROBLEM_TOOL,
					isError: false,
					content: [{ type: "text", text: "settled" }],
					details: {},
					timestamp: 11,
				},
				{
					id: "mp_3",
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "tc_c1",
							name: PRACTICE_CONCLUDE_TOOL,
							arguments: {
								outcome: "surrendered",
								verdict: "误对原点奇点直接应用 div F = 0 导致算成 0",
							},
						},
					],
					timestamp: 12,
				},
				{
					id: "mp_4",
					role: "toolResult",
					toolCallId: "tc_c1",
					toolName: PRACTICE_CONCLUDE_TOOL,
					isError: false,
					content: [{ type: "text", text: "concluded" }],
					details: {},
					timestamp: 13,
				},
			],
		} as unknown as ChatRecord;

		const promptsByNode: string[] = [];
		let activeCalls = 0;
		let peakCalls = 0;
		const deepeningStore = createObsidianDeepeningStore(path.join(testRoot, "agg.json"));

		const handleResponse = async (ctx: TranscriptContext) => {
			activeCalls++;
			peakCalls = Math.max(peakCalls, activeCalls);
			try {
				const norm = normalizeContext(ctx);
				const userPrompt = norm.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
				promptsByNode.push(userPrompt);
				await new Promise((r) => setTimeout(r, 25));
				if (userPrompt.includes("坏节点命题")) {
					return fauxAssistantMessage("provider error", {
						stopReason: "error",
						errorMessage: "synthetic failure for n_fail",
					});
				}
				const isTarget = userPrompt.includes("高斯散度定理");
				return fauxAssistantMessage(
					[
						fauxToolCall("submit_atomic_deepening", {
							intuition: isTarget ? "内部源强度的净产生率必然等于边界净流出。" : "体散度是单位体积的源汇强度。",
							conditionsAndBoundaries: isTarget ? "$\\mathbf{F}\\in C^1(\\Omega)\\cap C(\\bar\\Omega)$，曲面分片光滑定向封闭。" : "微元极限定义。",
							pitfallsAndCounterexamples: isTarget ? "反例：$\\mathbf{r}/|\\mathbf{r}|^3$ 在原点有奇点，不能直接散度积分得 $0$。" : "忽略各向变化量之和。",
							selfCheckQuestions: [
								{
									question: isTarget ? "单位球面内包含原点奇点时如何改写？" : "散度正负说明什么？",
									answer: isTarget ? "挖去半径 $\\varepsilon$ 小球后分别算球壳体积分与内球面通量。" : "正表示净流出（源），负表示净流入（汇）。",
								},
							],
						}),
					],
					{ stopReason: "toolUse" },
				);
			} finally {
				activeCalls--;
			}
		};

		const engineResolver = () => {
			const faux = createFauxCore({});
			faux.setResponses(Array.from({ length: 10 }, () => handleResponse));
			return { model: faux.getModel(), streamFn: faux.streamSimple };
		};

		try {
			const service = createObsidianDeepeningService({
				deepeningStore,
				engineResolver,
				readSettings: () => ({
					version: 1,
					models: { cheap },
					agent: { models: { atomicDeepener: { model: overrideModel, thinkingLevel: "high" } }, workerRequestConcurrency: 2 },
				}),
				providerKeyPresent: () => true,
				readGraph: () => ({ nodes, chains, checkpoints: [], positions: {} }),
				listChatSummaries: (): ChatSummary[] => [
					{ id: "c_teach", kind: "teach", title: "矢量分析", createdAt: "2026-12-06T08:00:00.000Z", updatedAt: "2026-12-06T08:30:00.000Z", messageCount: 5, phase: "teach", pendingQuestion: false, pendingProblem: false },
					{ id: "c_prac", kind: "practice", title: "通量计算练习", createdAt: "2026-12-06T08:40:00.000Z", updatedAt: "2026-12-06T08:50:00.000Z", messageCount: 2, phase: "teach", pendingQuestion: false, pendingProblem: false },
				],
				getChat: (id) => (id === "c_teach" ? teachChat : id === "c_prac" ? practiceChat : undefined),
				readOrganization: () => ({ version: 1, folders: [], placements: {} }),
				readSources: () => [],
			});

			const report = await service.run({ scope: "all" });
			assert.equal(report.ok, true);
			assert.equal(report.deepenedCount, 2);
			assert.equal(report.failedCount, 1);
			assert.equal(report.failed[0]?.nodeId, "n_fail");
			assert.ok(peakCalls <= 2, `Expected worker concurrency <= 2, got ${peakCalls}`);

			const targetPrompt = promptsByNode.find((p) => p.includes("高斯散度定理"));
			assert.ok(targetPrompt, "Expected prompt for target node");
			assert.match(targetPrompt, /连续可微/);
			assert.match(targetPrompt, /向量场散度定义/);
			assert.match(targetPrompt, /误对原点奇点直接应用 div F/);
			assert.match(targetPrompt, /原点存在点电荷奇点/);

			const storedTarget = deepeningStore.readDeepening("n_target");
			assert.ok(storedTarget);
			assert.equal(storedTarget.model, "openrouter:deepseek/deepseek-chat");
			assert.equal(storedTarget.thinkingLevel, "high");
			assert.equal(storedTarget.selfCheckQuestions.length, 1);

			// Now verify single-flight lock for concurrent calls targeting the SAME node ("n_fail", still un-deepened)
			let callsOnSingleFlight = 0;
			const singleService = createObsidianDeepeningService({
				deepeningStore,
				engineResolver: () => {
					const faux = createFauxCore({});
					faux.setResponses([
						async () => {
							callsOnSingleFlight++;
							await new Promise((r) => setTimeout(r, 40));
							return fauxAssistantMessage(
								[
									fauxToolCall("submit_atomic_deepening", {
										intuition: "Recovered single flight",
										conditionsAndBoundaries: "Any",
										pitfallsAndCounterexamples: "None",
										selfCheckQuestions: [{ question: "Q?", answer: "A." }],
									}),
								],
								{ stopReason: "toolUse" },
							);
						},
					]);
					return { model: faux.getModel(), streamFn: faux.streamSimple };
				},
				readSettings: () => ({ version: 1, models: { cheap } }),
				providerKeyPresent: () => true,
				readGraph: () => ({ nodes, chains, checkpoints: [], positions: {} }),
				listChatSummaries: (): ChatSummary[] => [
					{ id: "c_teach", kind: "teach", title: "矢量分析", createdAt: "2026-12-06T08:00:00.000Z", updatedAt: "2026-12-06T08:30:00.000Z", messageCount: 5, phase: "teach", pendingQuestion: false, pendingProblem: false },
				],
				getChat: (id) => (id === "c_teach" ? teachChat : undefined),
				readOrganization: () => ({ version: 1, folders: [], placements: {} }),
				readSources: () => [],
			});

			const [r1, r2] = await Promise.all([
				singleService.run({ scope: "all" }),
				singleService.run({ scope: "all" }),
			]);
			assert.equal(callsOnSingleFlight, 1, "Single-flight lock must deduplicate concurrent deepening runs on the same node");
			assert.equal(r1.deepenedCount, 1);
			assert.equal(r2.deepenedCount, 1);
		} finally {
			configureWorkerRequestAdmission(() => effectiveSettings().agent.workerRequestConcurrency);
		}
	});

	it("refuses newer obsidian-deepening store schema versions (version > 1) without overwriting", async () => {
		const { createObsidianDeepeningStore } = await import("../src/store/obsidian-deepening.ts");
		const storeFile = path.join(testRoot, "future-deepening.json");
		const futurePayload = JSON.stringify({ version: 2, records: { n_future: { nodeId: "n_future" } } }, null, 2);
		fs.writeFileSync(storeFile, futurePayload, "utf-8");

		const store = createObsidianDeepeningStore(storeFile);
		assert.throws(() => store.readAllDeepenings(), /newer|version 2/i);
		assert.throws(() => store.readDeepening("n_future"), /newer|version 2/i);
		await assert.rejects(
			() =>
				store.upsertDeepening({
					nodeId: "n_new",
					deepenedAt: "2026-12-06T12:00:00.000Z",
					model: "openai:gpt-4o-mini",
					thinkingLevel: "low",
					sourceFingerprint: "fp",
					significantSourceKey: "sig",
					provenanceCount: 1,
					significantSourceCount: 0,
					intuition: "i",
					conditionsAndBoundaries: "c",
					pitfallsAndCounterexamples: "p",
					selfCheckQuestions: [],
				}),
			/newer|version 2/i,
		);
		await assert.rejects(() => store.removeDeepening("n_future"), /newer|version 2/i);
		assert.equal(fs.readFileSync(storeFile, "utf-8"), futurePayload);
	});

	it("prevents cross-chat weak-point leakage in matchesWeakPointForNode when another provenance chat has empty messageId", async () => {
		const { createObsidianDeepeningService } = await import("../src/server/obsidian-deepen.ts");
		const { createObsidianDeepeningStore } = await import("../src/store/obsidian-deepening.ts");

		const node: GraphNode = {
			id: "n_cross_iso",
			name: "贝叶斯公式",
			statement: "后验概率正比于先验与似然的乘积。",
			aliases: [],
			createdAt: "2026-12-06T09:00:00.000Z",
			provenance: [
				{ chatId: "c_clean", messageId: "m_bayes" },
				{ chatId: "c_other", messageId: "" },
			],
		};

		const chatClean = {
			id: "c_clean",
			kind: "teach",
			title: "概率论推导",
			createdAt: "2026-12-06T09:00:00.000Z",
			updatedAt: "2026-12-06T09:10:00.000Z",
			messages: [
				{ id: "m_bayes", role: "assistant", content: [{ type: "text", text: "贝叶斯定理连接先验与后验。" }], timestamp: 1 },
				{
					id: "m_unrelated_q",
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "tc_uq",
							name: "quiz",
							arguments: {
								question: "泊松分布的期望是多少？",
								correctAnswer: "a",
								options: [{ id: "a", text: "lambda" }],
							},
						},
					],
					timestamp: 2,
				},
				{
					id: "m_unrelated_r",
					role: "toolResult",
					toolCallId: "tc_uq",
					toolName: "quiz",
					isError: false,
					content: [{ type: "text", text: "skipped" }],
					details: { questionText: "泊松分布的期望是多少？", dismissed: true },
					timestamp: 3,
				},
			],
		} as unknown as ChatRecord;

		const chatOther = {
			id: "c_other",
			kind: "teach",
			title: "另一场对话",
			createdAt: "2026-12-06T09:20:00.000Z",
			updatedAt: "2026-12-06T09:25:00.000Z",
			messages: [
				{ id: "m_other", role: "assistant", content: [{ type: "text", text: "复盘贝叶斯推断直觉。" }], timestamp: 1 },
			],
		} as unknown as ChatRecord;

		let capturedPrompt = "";
		const deepeningStore = createObsidianDeepeningStore(path.join(testRoot, "cross-chat-isolation.json"));
		const service = createObsidianDeepeningService({
			deepeningStore,
			engineResolver: () => {
				const faux = createFauxCore({});
				faux.setResponses([
					(ctx) => {
						const norm = normalizeContext(ctx);
						capturedPrompt = norm.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
						return fauxAssistantMessage(
							[
								fauxToolCall("submit_atomic_deepening", {
									intuition: "用新证据比例更新先验权重。",
									conditionsAndBoundaries: "边缘概率分母非零。",
									pitfallsAndCounterexamples: "忽略基础率谬误。",
									selfCheckQuestions: [{ question: "分母是什么？", answer: "证据的全概率。" }],
								}),
							],
							{ stopReason: "toolUse" },
						);
					},
				]);
				return { model: faux.getModel(), streamFn: faux.streamSimple };
			},
			readSettings: () => ({ version: 1, models: { cheap } }),
			providerKeyPresent: () => true,
			readGraph: () => ({ nodes: [node], chains: [], checkpoints: [], positions: {} }),
			listChatSummaries: (): ChatSummary[] => [
				{ id: "c_clean", kind: "teach", title: "概率论推导", createdAt: "2026-12-06T09:00:00.000Z", updatedAt: "2026-12-06T09:10:00.000Z", messageCount: 3, phase: "teach", pendingQuestion: false, pendingProblem: false },
				{ id: "c_other", kind: "teach", title: "另一场对话", createdAt: "2026-12-06T09:20:00.000Z", updatedAt: "2026-12-06T09:25:00.000Z", messageCount: 1, phase: "teach", pendingQuestion: false, pendingProblem: false },
			],
			getChat: (id) => (id === "c_clean" ? chatClean : id === "c_other" ? chatOther : undefined),
			readOrganization: () => ({ version: 1, folders: [], placements: {} }),
			readSources: () => [],
		});

		const report = await service.run({ scope: "all" });
		assert.equal(report.deepenedCount, 1);
		assert.equal(capturedPrompt.includes("泊松分布的期望是多少"), false, "unrelated weak point from c_clean must not leak via c_other's empty messageId");
		assert.equal(service.preflight({ scope: "all" }).newSourcesHintCount, 0);
	});
});

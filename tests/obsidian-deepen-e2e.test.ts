import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { parseObsidianMarkdown } from "../src/core/obsidian-sync.ts";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-deepen-e2e-"));
const dataDir = path.join(tempRoot, "data");
const vaultDir = path.join(tempRoot, "vault");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(vaultDir, { recursive: true });
process.env.LH_DATA_DIR = dataDir;

const { GET: deepenPreflightGet, POST: deepenRunPost } = await import("../app/api/obsidian/deepen/route.ts");
const { POST: syncPost } = await import("../app/api/obsidian/sync/route.ts");
const { stores } = await import("../src/server/stores.ts");
const { obsidianDeepenEngineOverride } = await import("../src/server/index.ts");
const { appendNodeToGraph, appendChatToGraph } = (() => ({
	appendNodeToGraph: (node: Parameters<typeof stores.graphStore.appendNode>[0]) => stores.graphStore.appendNode(node),
	appendChatToGraph: () => {},
}))();

void appendChatToGraph;

after(() => {
	obsidianDeepenEngineOverride.current = undefined;
	delete process.env.OPENAI_API_KEY;
	fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("Ticket 08 Slice 3 E2E — API routes, preflight, zero-LLM sync guarantee, offline merge & new-source hint", () => {
	it("handles BYOK 503 gating, keeps ordinary sync 100% zero-LLM, deepens scoped propositions, merges offline & preserves personal notes, and flags new significant sources", async () => {
		stores.settingsStore.writeSettings({
			version: 1,
			obsidian: {
				vaultPath: vaultDir,
				rootFolder: "LearnHarness",
				autoSync: false,
			},
		});

		const cMath = stores.chatStore.createChat("微积分基本定理");
		const cPhys = stores.chatStore.createChat("测不准原理");

		stores.chatStore.saveMessages(cMath.id, [
			{
				id: "m_math_1",
				role: "assistant",
				content: [{ type: "text", text: "微积分基本定理把局部导数与整体定积分通过边界原函数差连接起来。" }],
				timestamp: 1,
			},
		] as never);

		stores.chatStore.saveMessages(cPhys.id, [
			{
				id: "m_phys_1",
				role: "assistant",
				content: [{ type: "text", text: "位置与动量算符不对易导致标准差乘积存在正下界。" }],
				timestamp: 2,
			},
		] as never);

		const org = stores.sourceOrganizationStore.read();
		stores.sourceOrganizationStore.write({
			...org,
			folders: [
				{ id: "f_math", name: "数学分析", parentId: null, createdAt: "2026-12-06T08:00:00.000Z" },
				{ id: "f_phys", name: "量子力学", parentId: null, createdAt: "2026-12-06T08:00:00.000Z" },
			],
			placements: {
				[cMath.id]: { folderId: "f_math", name: "微积分基本定理" },
				[cPhys.id]: { folderId: "f_phys", name: "测不准原理" },
			},
		});

		appendNodeToGraph({
			id: "n_ftc",
			name: "微积分基本定理",
			statement: "连续函数在闭区间上的定积分等于其任意原函数在端点的增量。",
			aliases: ["Newton-Leibniz"],
			createdAt: "2026-12-06T08:21:00.000Z",
			provenance: [{ chatId: cMath.id, messageId: "m_math_1" }],
		});

		appendNodeToGraph({
			id: "n_uncert",
			name: "海森堡不确定性关系",
			statement: "共轭观测量标准差之积不小于对易子期望绝对值的一半。",
			aliases: [],
			createdAt: "2026-12-06T08:41:00.000Z",
			provenance: [{ chatId: cPhys.id, messageId: "m_phys_1" }],
		});

		// 1. Offline preflight works without BYOK keys
		const preflightAllRes = await deepenPreflightGet(
			new Request("http://localhost/api/obsidian/deepen?scope=all"),
		);
		assert.equal(preflightAllRes.status, 200);
		const preflightAll = await preflightAllRes.json();
		assert.equal(preflightAll.totalInScope, 2);
		assert.equal(preflightAll.unDeepenedCount, 2);
		assert.equal(preflightAll.alreadyDeepenedCount, 0);
		assert.equal(preflightAll.toDeepenCount, 2);
		assert.equal(preflightAll.skippedCount, 0);
		assert.equal(preflightAll.newSourcesHintCount, 0);

		const badScopeRes = await deepenPreflightGet(
			new Request("http://localhost/api/obsidian/deepen?scope=chat&targetId=nonexistent"),
		);
		assert.equal(badScopeRes.status, 404);

		// 2. Manual deepen POST enforces BYOK 503 when models/keys unconfigured
		const unconfRes = await deepenRunPost(
			new Request("http://localhost/api/obsidian/deepen", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(unconfRes.status, 503);
		const unconfJson = await unconfRes.json();
		assert.equal(unconfJson.code, "models_not_configured");

		// Configure cheap model, but keep OPENAI_API_KEY missing -> 503 provider_key_missing
		stores.settingsStore.writeSettings({
			version: 1,
			obsidian: { vaultPath: vaultDir, rootFolder: "LearnHarness", autoSync: false },
			models: { cheap: { model: { provider: "openai", id: "gpt-4o-mini" }, thinkingLevel: "low" } },
		});
		delete process.env.OPENAI_API_KEY;
		const noKeyRes = await deepenRunPost(
			new Request("http://localhost/api/obsidian/deepen", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(noKeyRes.status, 503);
		const noKeyJson = await noKeyRes.json();
		assert.equal(noKeyJson.code, "provider_key_missing");

		// 3. Configure key + faux engine seam: verify ordinary sync makes ZERO LLM calls
		process.env.OPENAI_API_KEY = "sk-test-fixture";
		let llmCalls = 0;
		obsidianDeepenEngineOverride.current = () => {
			const faux = createFauxCore({});
			faux.setResponses([
				() => {
					llmCalls++;
					return fauxAssistantMessage(
						[
							fauxToolCall("submit_atomic_deepening", {
								intuition: "累加无穷小变化量，内部全部抵消，只剩边界首尾两项。",
								conditionsAndBoundaries: "要求 $f$ 在 $[a,b]$ 上连续或可积且存在原函数 $F'=f$。",
								pitfallsAndCounterexamples: "反例：$\\int_{-1}^1 \\frac{1}{x^2}dx$ 在 $x=0$ 处无穷间断，不能套用牛顿-莱布尼茨公式。",
								selfCheckQuestions: [
									{
										question: "为什么含可去间断点的函数依然可能满足积分公式，而无穷间断点不行？",
										answer: "关键看被积函数是否在闭区间上黎曼可积并存在连续原函数，区间内部存在奇点时必须按反常积分分段处理。",
									},
								],
							}),
						],
						{ stopReason: "toolUse" },
					);
				},
				() => {
					llmCalls++;
					return fauxAssistantMessage(
						[
							fauxToolCall("submit_atomic_deepening", {
								intuition: "波包的时空局域化越强，其傅里叶频率谱展宽越宽。",
								conditionsAndBoundaries: "适用于厄米算符对 $(A,B)$：$\\sigma_A \\sigma_B \\ge \\frac{1}{2}|\\langle [A,B] \\rangle|$。",
								pitfallsAndCounterexamples: "常误把热噪声测量误差等同于内禀量子算符标准差。",
								selfCheckQuestions: [
									{
										question: "如果两个厄米算符对易，不确定性乘积的下界是多少？",
										answer: "对易子为零，因此乘积下界为 $0$，原则上存在共同本征态。",
									},
								],
							}),
						],
						{ stopReason: "toolUse" },
					);
				},
			]);
			return { model: faux.getModel(), streamFn: faux.streamSimple };
		};

		const baselineSyncRes = await syncPost(
			new Request("http://localhost/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(baselineSyncRes.status, 200);
		assert.equal(llmCalls, 0, "Ordinary sync must remain 100% zero-LLM");

		const ftcPath = path.join(vaultDir, "LearnHarness", "原子笔记", "微积分基本定理.md");
		assert.ok(fs.existsSync(ftcPath));
		const baselineParsed = parseObsidianMarkdown(fs.readFileSync(ftcPath, "utf8"));
		assert.equal(baselineParsed.frontmatter.deepen_status, "basic");

		// Add personal YAML property, custom tag, custom alias, and personal note to ftc atomic note
		const withPersonal = fs
			.readFileSync(ftcPath, "utf8")
			.replace("deepen_status: basic\n", "deepen_status: basic\nreview_priority: high\n")
			.replace("- Newton-Leibniz\n", "- Newton-Leibniz\n  - 微积分核心定理\n")
			.replace("- lh/原子笔记\n", "- lh/原子笔记\n  - 个人收藏\n")
			.replace("## 我的笔记", "## 我的笔记\n\n这是我自己在 Obsidian 里写下的个人复习心得，同步时绝不能丢失！");
		fs.writeFileSync(ftcPath, withPersonal, "utf8");

		// 4. Trigger scoped deepening for cMath only -> deepens ONLY n_ftc
		const deepenChatRes = await deepenRunPost(
			new Request("http://localhost/api/obsidian/deepen", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "chat", targetId: cMath.id }),
			}),
		);
		assert.equal(deepenChatRes.status, 200);
		const deepenChatReport = await deepenChatRes.json();
		assert.equal(deepenChatReport.deepenedCount, 1);
		assert.equal(deepenChatReport.deepened[0].nodeId, "n_ftc");
		assert.equal(llmCalls, 1);

		const persistedJsonPath = path.join(dataDir, "obsidian-atomic-deepening.json");
		assert.ok(fs.existsSync(persistedJsonPath), "Persisted deepening JSON must exist in PATHS.data");

		// Preflight on "all" shows 1 already deepened, 1 pending
		const preflightMidRes = await deepenPreflightGet(
			new Request("http://localhost/api/obsidian/deepen?scope=all"),
		);
		const preflightMid = await preflightMidRes.json();
		assert.equal(preflightMid.alreadyDeepenedCount, 1);
		assert.equal(preflightMid.toDeepenCount, 1);
		assert.equal(preflightMid.skippedCount, 1);

		// 5. Switch completely OFFLINE (no keys, no model slot, no override engine) and sync -> merges deepening cleanly!
		delete process.env.OPENAI_API_KEY;
		obsidianDeepenEngineOverride.current = undefined;
		stores.settingsStore.writeSettings({
			version: 1,
			obsidian: { vaultPath: vaultDir, rootFolder: "LearnHarness", autoSync: false },
		});

		const offlineSyncRes = await syncPost(
			new Request("http://localhost/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(offlineSyncRes.status, 200);

		const mergedRaw = fs.readFileSync(ftcPath, "utf8");
		const mergedParsed = parseObsidianMarkdown(mergedRaw);
		assert.equal(mergedParsed.frontmatter.deepen_status, "deepened");
		assert.equal(mergedParsed.frontmatter.review_priority, "high");
		assert.ok(Array.isArray(mergedParsed.frontmatter.tags));
		assert.ok(mergedParsed.frontmatter.tags.includes("lh/已深化"));
		assert.ok(mergedParsed.frontmatter.tags.includes("个人收藏"));
		assert.ok(Array.isArray(mergedParsed.frontmatter.aliases));
		assert.ok(mergedParsed.frontmatter.aliases.includes("微积分核心定理"));
		assert.match(mergedRaw, /## AI 深化解析/);
		assert.match(mergedRaw, /### 核心直觉/);
		assert.match(mergedRaw, /### 公式与适用条件 \/ 边界/);
		assert.match(mergedRaw, /### 常见误区与反例/);
		assert.match(mergedRaw, /> \[!question\]- 查看参考答案与解析/);
		assert.match(mergedRaw, /这是我自己在 Obsidian 里写下的个人复习心得，同步时绝不能丢失！/);

		// Check root index updated deepenedAtomicCount to 1
		const rootIndexRaw = fs.readFileSync(path.join(vaultDir, "LearnHarness", "00-总览索引.md"), "utf8");
		assert.match(rootIndexRaw, /已深化 1/);

		// Un-deepened sibling remains basic offline
		const uncertPath = path.join(vaultDir, "LearnHarness", "原子笔记", "海森堡不确定性关系.md");
		assert.equal(parseObsidianMarkdown(fs.readFileSync(uncertPath, "utf8")).frontmatter.deepen_status, "basic");

		// 6. Add a significant new provenance source to n_ftc -> preflight detects hint and offers re-deepen
		const cExtra = stores.chatStore.createChat("反常积分补充讨论");
		stores.chatStore.saveMessages(cExtra.id, [
			{
				id: "m_extra_1",
				role: "assistant",
				content: [{ type: "text", text: "广义积分中瑕点处需要极限截断后再应用微积分基本定理。" }],
				timestamp: 3,
			},
		] as never);
		appendNodeToGraph({
			id: "n_ftc",
			name: "微积分基本定理",
			statement: "连续函数在闭区间上的定积分等于其任意原函数在端点的增量。",
			aliases: [],
			createdAt: "2026-12-06T08:21:00.000Z",
			provenance: [{ chatId: cExtra.id, messageId: "m_extra_1" }],
		});

		const preflightHintRes = await deepenPreflightGet(
			new Request(`http://localhost/api/obsidian/deepen?scope=chat&targetId=${encodeURIComponent(cMath.id)}`),
		);
		const preflightHint = await preflightHintRes.json();
		assert.equal(preflightHint.newSourcesHintCount, 1);
		assert.deepEqual(preflightHint.newSourcesNodeNames, ["微积分基本定理"]);
		assert.equal(preflightHint.skippedCount, 1);

		const preflightRedeepRes = await deepenPreflightGet(
			new Request(`http://localhost/api/obsidian/deepen?scope=chat&targetId=${encodeURIComponent(cMath.id)}&redeepen=true`),
		);
		const preflightRedeep = await preflightRedeepRes.json();
		assert.equal(preflightRedeep.toDeepenCount, 1);
		assert.equal(preflightRedeep.skippedCount, 0);

		// 7. Folder-scoped manual redeepen refreshes persisted deepening with updated context
		process.env.OPENAI_API_KEY = "sk-test-fixture";
		obsidianDeepenEngineOverride.current = () => {
			const faux = createFauxCore({});
			faux.setResponses([
				() => {
					llmCalls++;
					return fauxAssistantMessage(
						[
							fauxToolCall("submit_atomic_deepening", {
								intuition: "更新版核心直觉：包含反常积分截断理解。",
								conditionsAndBoundaries: "瑕点处需取单侧极限。",
								pitfallsAndCounterexamples: "避免越过奇点直接代值。",
								selfCheckQuestions: [
									{
										question: "出现瑕点时应当如何拆分积分？",
										answer: "以瑕点为界拆分后分别对端点取极限。",
									},
								],
							}),
						],
						{ stopReason: "toolUse" },
					);
				},
			]);
			return { model: faux.getModel(), streamFn: faux.streamSimple };
		};
		stores.settingsStore.writeSettings({
			version: 1,
			obsidian: { vaultPath: vaultDir, rootFolder: "LearnHarness", autoSync: false },
			models: { cheap: { model: { provider: "openai", id: "gpt-4o-mini" }, thinkingLevel: "low" } },
		});

		const redeepRes = await deepenRunPost(
			new Request("http://localhost/api/obsidian/deepen", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "folder", targetId: "f_math", redeepen: true }),
			}),
		);
		assert.equal(redeepRes.status, 200);
		const redeepReport = await redeepRes.json();
		assert.equal(redeepReport.deepenedCount, 1);
		assert.equal(redeepReport.deepened[0].status, "redeepened");

		const postRedeepPreflight = await (
			await deepenPreflightGet(
				new Request(`http://localhost/api/obsidian/deepen?scope=chat&targetId=${encodeURIComponent(cMath.id)}`),
			)
		).json();
		assert.equal(postRedeepPreflight.newSourcesHintCount, 0);
	});
});

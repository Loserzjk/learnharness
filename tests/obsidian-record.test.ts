import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeObsidianLatex, renderObsidianLearningRecord } from "../src/core/obsidian-record.ts";
import type { ChatRecord } from "../src/core/contracts/chat.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

describe("normalizeObsidianLatex", () => {
	it("converts \\(...\\) and \\[...\\] to $...$ and $$...$$ while preserving fenced and inline code", () => {
		const input = [
			"Inline math \\(a^2 + b^2 = c^2\\) and block:",
			"\\[",
			"\\int_0^1 x^2 \\, dx = \\frac{1}{3}",
			"\\]",
			"Inline code `\\(not_math\\)` and `\\[also_not_math\\]` stay intact.",
			"```tex",
			"\\(code_block_math\\)",
			"\\[block_in_code\\]",
			"```",
		].join("\n");

		const output = normalizeObsidianLatex(input);

		assert.ok(output.includes("$a^2 + b^2 = c^2$"));
		assert.ok(output.includes("$$\n\\int_0^1 x^2 \\, dx = \\frac{1}{3}\n$$"));
		assert.ok(output.includes("`\\(not_math\\)`"));
		assert.ok(output.includes("`\\[also_not_math\\]`"));
		assert.ok(output.includes("```tex\n\\(code_block_math\\)\n\\[block_in_code\\]\n```"));
	});
});

function makeTeachChat(): ChatRecord {
	const messages: LhMessage[] = [
		{
			id: "m1",
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "gpt-4o",
			usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: 1000,
			content: [
				{ type: "text", text: "梯度下降沿着负梯度方向更新参数：\\(\\theta_{t+1} = \\theta_t - \\eta \\nabla L(\\theta_t)\\)。" },
				{
					type: "toolCall",
					id: "call_quiz_1",
					name: "quiz",
					arguments: {
						type: "check",
						nodeId: "gd-step",
						question: "学习率 \\(\\eta\\) 过大时会导致什么现象？",
						options: [
							{ value: "a", label: "收敛更快且更稳" },
							{ value: "b", label: "震荡甚至发散" },
						],
						correctAnswer: "b",
						explanation: "步长过大可能越过极小值点。",
					},
				},
			],
		},
		{
			id: "m2",
			role: "toolResult",
			toolCallId: "call_quiz_1",
			toolName: "quiz",
			isError: false,
			timestamp: 1001,
			content: [{ type: "text", text: "Incorrect" }],
			details: {
				questionText: "学习率 \\(\\eta\\) 过大时会导致什么现象？",
				correct: false,
				answers: ["a"],
				note: "我以为步长越大越快",
			},
		},
		{
			id: "m3",
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "gpt-4o",
			usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: 1002,
			content: [
				{ type: "text", text: "这里触发【支路补课】：我们先用一维抛物线直观看看步长过大的情况。" },
				{
					type: "toolCall",
					id: "call_explain_1",
					name: "explain",
					arguments: {
						type: "check",
						nodeId: "gd-step",
						question: "请用自己的话说明为什么负梯度方向是局部下降最快的方向。",
						correctAnswer: "一阶泰勒展开中内积在负梯度方向取最小值。",
					},
				},
			],
		},
		{
			id: "m4",
			role: "toolResult",
			toolCallId: "call_explain_1",
			toolName: "explain",
			isError: false,
			timestamp: 1003,
			content: [{ type: "text", text: "Dont know" }],
			details: {
				questionText: "请用自己的话说明为什么负梯度方向是局部下降最快的方向。",
				dontKnow: true,
				note: "泰勒展开忘了",
			},
		},
	];
	return {
		id: "chat-teach-1",
		kind: "teach",
		title: "梯度下降直觉",
		createdAt: "2026-12-06T00:00:00.000Z",
		updatedAt: "2026-12-06T01:00:00.000Z",
		tree: {
			version: 1,
			nodes: [
				{ id: "gd-intuition", title: "梯度直觉" },
				{ id: "gd-step", title: "步长与收敛" },
			],
			edges: [{ from: "gd-intuition", to: "gd-step" }],
		},
		messages,
	};
}

describe("renderObsidianLearningRecord — teach navigation, active recall, weak points & block IDs", () => {
	it("renders top tags, weak-point summary links, mermaid plan, collapsed active-recall callouts, and ^msg- block IDs", () => {
		const res = renderObsidianLearningRecord(makeTeachChat(), { folderPath: "机器学习/优化" });

		// Tags for YAML & top nav
		assert.ok(res.tags.includes("lh/教学"));
		assert.ok(res.tags.includes("lh/主题/机器学习/优化"));
		assert.ok(res.tags.includes("lh/薄弱点"));
		assert.ok(res.markdown.includes("#lh/教学"));
		assert.ok(res.markdown.includes("#lh/主题/机器学习/优化"));

		// Mermaid plan diagram
		assert.ok(res.markdown.includes("```mermaid\ngraph TD"));
		assert.ok(res.markdown.includes("gd-intuition"));
		assert.ok(res.markdown.includes("gd-step"));

		// Weak-point summary at top jumping to anchors
		assert.ok(res.markdown.includes("## 薄弱点汇总"));
		assert.ok(res.weakPoints.length >= 3); // quiz wrong + 支路补课 + explain dontKnow
		assert.ok(res.markdown.includes("[[#^weak-1|"));
		assert.ok(res.markdown.includes("^weak-1"));
		assert.ok(res.markdown.includes("#lh/薄弱点"));

		// Active recall: question stem in plain text, reference answer + thinking in collapsed callout
		assert.ok(res.markdown.includes("学习率 $\\eta$ 过大时会导致什么现象？"));
		assert.ok(res.markdown.includes("> [!tip]- "));
		assert.ok(res.markdown.includes("步长过大可能越过极小值点"));
		assert.ok(res.markdown.includes("震荡甚至发散"));
		assert.ok(res.markdown.includes("我以为步长越大越快"));
		assert.ok(res.markdown.includes("一阶泰勒展开中内积在负梯度方向取最小值"));

		// Deterministic teacher block IDs
		assert.ok(res.markdown.includes("^msg-m1"));
		assert.ok(res.markdown.includes("^msg-m3"));

		// LaTeX normalized
		assert.ok(res.markdown.includes("$\\theta_{t+1} = \\theta_t - \\eta \\nabla L(\\theta_t)$"));
	});
});

describe("renderObsidianLearningRecord — sideChats, practice & offline media", () => {
	it("embeds sideChats in-place directly below the anchored paragraph as collapsed Callout", () => {
		const chat: ChatRecord = {
			id: "chat-side-1",
			kind: "teach",
			title: "微积分基础",
			createdAt: "2026-12-06T00:00:00.000Z",
			updatedAt: "2026-12-06T00:00:00.000Z",
			messages: [
				{
					id: "m1",
					role: "assistant",
					api: "openai-responses",
					provider: "openai",
					model: "gpt-4o",
					usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop",
					timestamp: 1000,
					content: [{ type: "text", text: "第一段讲解极限概念。\n\n第二段讲解连续性。" }],
				},
			],
			sideChats: [
				{
					id: "sc-1",
					open: false,
					createdAt: "2026-12-06T00:01:00.000Z",
					anchor: {
						messageId: "m1",
						partId: "m1-t0",
						blockIndex: 0,
						blockText: "第一段讲解极限概念。",
					},
					messages: [
						{ id: "u1", role: "user", text: "极限和函数值必须相等吗？", quotes: ["极限概念"], at: "2026-12-06T00:01:00.000Z" },
						{ id: "a1", role: "assistant", text: "不一定，极限只看邻域趋势。", at: "2026-12-06T00:01:05.000Z" },
					],
				},
			],
		};

		const res = renderObsidianLearningRecord(chat);
		const p1Idx = res.markdown.indexOf("第一段讲解极限概念。");
		const scIdx = res.markdown.indexOf("> [!note]- 侧边追问：极限和函数值必须相等吗？");
		const p2Idx = res.markdown.indexOf("第二段讲解连续性。");
		assert.ok(p1Idx !== -1 && scIdx !== -1 && p2Idx !== -1);
		assert.ok(p1Idx < scIdx && scIdx < p2Idx, "sideChat must be inserted between paragraph 1 and paragraph 2");
		assert.ok(res.markdown.includes("极限概念"));
		assert.ok(res.markdown.includes("不一定，极限只看邻域趋势。"));
	});

	it("renders practice problems with plain stem, collapsed modelSolution, and weak-point marking on surrender", () => {
		const chat: ChatRecord = {
			id: "chat-practice-1",
			kind: "practice",
			title: "线性代数练习",
			createdAt: "2026-12-06T00:00:00.000Z",
			updatedAt: "2026-12-06T00:00:00.000Z",
			messages: [
				{
					id: "p1",
					role: "assistant",
					api: "openai-responses",
					provider: "openai",
					model: "gpt-4o",
					usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop",
					timestamp: 1000,
					content: [
						{
							type: "toolCall",
							id: "call_prob_1",
							name: "problem",
							arguments: {
								statement: "证明正交矩阵的特征值模长为 \\(1\\)。",
								mode: "composition",
								modelSolution: "由 \\(Q^T Q = I\\) 可得 \\(\\|Qx\\|^2 = \\|x\\|^2\\)。",
							},
						},
					],
				},
				{
					id: "p2",
					role: "toolResult",
					toolCallId: "call_prob_1",
					toolName: "problem",
					isError: false,
					timestamp: 1001,
					content: [{ type: "text", text: "Posed" }],
				},
				{
					id: "p3",
					role: "assistant",
					api: "openai-responses",
					provider: "openai",
					model: "gpt-4o",
					usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop",
					timestamp: 1002,
					content: [
						{
							type: "toolCall",
							id: "call_conc_1",
							name: "conclude",
							arguments: {
								outcome: "surrendered",
								verdict: "对内积保长性质不熟悉。",
							},
						},
					],
				},
				{
					id: "p4",
					role: "toolResult",
					toolCallId: "call_conc_1",
					toolName: "conclude",
					isError: false,
					timestamp: 1003,
					content: [{ type: "text", text: "Concluded" }],
				},
			],
		};

		const res = renderObsidianLearningRecord(chat, { folderPath: "数学/线代" });
		assert.ok(res.tags.includes("lh/练习"));
		assert.ok(res.tags.includes("lh/薄弱点"));
		assert.ok(res.markdown.includes("证明正交矩阵的特征值模长为 $1$。"));
		assert.ok(res.markdown.includes("> [!tip]- 参考解答与评判结论"));
		assert.ok(res.markdown.includes("由 $Q^T Q = I$ 可得 $\\|Qx\\|^2 = \\|x\\|^2$。"));
		assert.ok(res.markdown.includes("[[#^weak-1|"));
	});

	it("deduplicates learner images, inlines learner-image base into annotation SVGs, and assembles offline demo HTML", () => {
		const fakePngB64 = Buffer.from("fake-png-bytes").toString("base64");
		const chat: ChatRecord = {
			id: "chat-media-1",
			kind: "teach",
			title: "光学与可视化",
			createdAt: "2026-12-06T00:00:00.000Z",
			updatedAt: "2026-12-06T00:00:00.000Z",
			imageSnapshots: {
				snap1: { mimeType: "image/png", data: fakePngB64, width: 100, height: 80 },
			},
			messages: [
				{
					id: "m_img_1",
					role: "toolResult",
					toolCallId: "c1",
					toolName: "show_image",
					isError: false,
					timestamp: 1000,
					content: [{ type: "text", text: "shown" }],
					details: { snapshotId: "snap1", path: "/tmp/a.png", caption: "实验装置图", mimeType: "image/png", width: 100, height: 80 },
				},
				{
					id: "m_img_2",
					role: "toolResult",
					toolCallId: "c2",
					toolName: "show_image",
					isError: false,
					timestamp: 1001,
					content: [{ type: "text", text: "shown again" }],
					details: { snapshotId: "snap1", path: "/tmp/a.png", caption: "同一张图", mimeType: "image/png", width: 100, height: 80 },
				},
				{
					id: "m_vis",
					role: "toolResult",
					toolCallId: "c3",
					toolName: "visual",
					isError: false,
					timestamp: 1002,
					content: [{ type: "text", text: "visual" }],
					details: {
						svg: '<svg xmlns="http://www.w3.org/2000/svg"><image href="learner-image" width="100" height="80"/><circle cx="50" cy="40" r="10"/></svg>',
						image: { path: "/tmp/a.png", snapshotId: "snap1" },
						notes: "标注焦点位置",
					},
				},
				{
					id: "m_demo",
					role: "toolResult",
					toolCallId: "c4",
					toolName: "demo",
					isError: false,
					timestamp: 1003,
					content: [{ type: "text", text: "demo" }],
					details: {
						title: "波动干涉交互演示",
						html: "<!doctype html><html><head></head><body><div id='app'>Wave</div></body></html>",
						tested: true,
						kits: ["lh-visual-kit"],
						notes: "拖动滑块改变波长",
					},
				},
			],
		};

		const res = renderObsidianLearningRecord(chat);
		const images = res.assets.filter((a) => a.kind === "image");
		const svgs = res.assets.filter((a) => a.kind === "visual-svg");
		const demos = res.assets.filter((a) => a.kind === "demo-html");

		assert.equal(images.length, 1, "identical imageSnapshots should deduplicate to 1 asset");
		assert.equal(svgs.length, 1);
		assert.equal(demos.length, 1);

		assert.ok(svgs[0]!.content.includes(`data:image/png;base64,${fakePngB64}`), "annotation SVG must inline base image");
		assert.ok(!svgs[0]!.content.includes('href="learner-image"'));
		assert.ok(demos[0]!.content.includes('data-lh-kit="lh-visual-kit"'), "offline demo HTML must inline declared kit");
		assert.ok(res.markdown.includes(`![[资源/${images[0]!.filename}]]`));
		assert.ok(res.markdown.includes(`![[资源/${svgs[0]!.filename}]]`));
		assert.ok(res.markdown.includes(`(资源/${demos[0]!.filename})`));
	});
});

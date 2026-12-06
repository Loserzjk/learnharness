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

describe("convertPaperInlineAnchors (Ticket 05)", () => {
	it("converts [¶N], [¶N–M], [Fig. X], [图 X], and [Table X] into Obsidian links while protecting code, math, existing links, and out-of-bounds anchors", async () => {
		const { convertPaperInlineAnchors } = await import("../src/core/obsidian-paper.ts");

		const input = [
			"主线引用了 [¶3] 与范围 [¶4–6]，并对比了 [Fig. 1d]、[图 2] 和 [Table 1]。",
			"未知或越界引用 [¶99] 与 [Fig. 9] 保持原样。",
			"公式 `$[¶3]$`、`[¶3]` 以及 $$x_{[¶3]} + \\text{[Fig. 1d]}$$ 不被破坏。",
			"已存在的 [[其他笔记#^p3|已有链接]] 与 [外链](https://example.com/[¶3]) 保持原样。",
			"```ts",
			"const x = '[¶3] [Fig. 1d]';",
			"```",
		].join("\n");

		const out = convertPaperInlineAnchors(input, {
			bilingualNotePath: "AI/Attention/原文与双语对照",
			paragraphCount: 10,
			figures: [
				{ keys: ["fig:1d"], parentKey: "fig:1", filename: "paper-fig-111111111111.png", label: "Fig. 1d" },
				{ keys: ["fig:2"], filename: "paper-fig-222222222222.png", label: "Fig. 2" },
				{ keys: ["table:1"], filename: "paper-fig-333333333333.png", label: "Table 1" },
			],
		});

		assert.ok(out.includes("[[AI/Attention/原文与双语对照#^p3|¶3]]"));
		assert.ok(out.includes("[[AI/Attention/原文与双语对照#^p4|¶4–6]]"));
		assert.ok(out.includes("[[资源/paper-fig-111111111111.png|Fig. 1d]]"));
		assert.ok(out.includes("[[资源/paper-fig-222222222222.png|图 2]]"));
		assert.ok(out.includes("[[资源/paper-fig-333333333333.png|Table 1]]"));

		// Out of bounds / unknown unchanged
		assert.ok(out.includes("[¶99]"));
		assert.ok(out.includes("[Fig. 9]"));

		// Protected regions unchanged
		assert.ok(out.includes("`[¶3]`"));
		assert.ok(out.includes("$$x_{[¶3]} + \\text{[Fig. 1d]}$$"));
		assert.ok(out.includes("[[其他笔记#^p3|已有链接]]"));
		assert.ok(out.includes("[外链](https://example.com/[¶3])"));
		assert.ok(out.includes("const x = '[¶3] [Fig. 1d]';"));
	});

	it("supports same-file #^pN anchors for legacy single-stream paper and conservative unbracketed historical figure mentions", async () => {
		const { convertPaperInlineAnchors } = await import("../src/core/obsidian-paper.ts");

		const withParagraphAnchor = convertPaperInlineAnchors("参见 [¶2] 和 Fig. 1a。", {
			bilingualNotePath: "",
			paragraphCount: 5,
			figures: [{ keys: ["fig:1a"], parentKey: "fig:1", filename: "paper-fig-aaa.png", label: "Fig. 1a" }],
			shownFigureKeys: ["fig:1a"],
		});
		assert.ok(withParagraphAnchor.includes("[[#^p2|¶2]]"));
		// Because [¶2] exists, unbracketed Fig. 1a is NOT rewritten conservatively
		assert.ok(withParagraphAnchor.includes("Fig. 1a。"));

		const historicalOnly = convertPaperInlineAnchors("回顾 Fig. 1a 的结果。", {
			bilingualNotePath: "",
			paragraphCount: 5,
			figures: [{ keys: ["fig:1a"], parentKey: "fig:1", filename: "paper-fig-aaa.png", label: "Fig. 1a" }],
			shownFigureKeys: ["fig:1a"],
		});
		assert.ok(historicalOnly.includes("[[资源/paper-fig-aaa.png|Fig. 1a]]"));
	});
});

describe("renderPaperBilingualMarkdown (Ticket 05)", () => {
	it("renders structured paragraphs with ^pN anchors, translations, local figure embeds, decorative omission, and in-place paper sideChats", async () => {
		const { renderPaperBilingualMarkdown } = await import("../src/core/obsidian-paper.ts");

		const res = renderPaperBilingualMarkdown({
			title: "Attention Is All You Need",
			bilingual: true,
			overviewNotePath: "AI/Attention/00-论文总览",
			folderPath: "AI",
			paragraphs: [
				{ index: 1, id: "p1", page: 1, sectionId: "sec-1", sectionTitle: "Introduction", text: "# 1 Introduction" },
				{
					index: 2,
					id: "p2",
					page: 1,
					sectionId: "sec-1",
					sectionTitle: "Introduction",
					text: "Self-attention relates different positions with \\(O(1)\\) path length.",
				},
				{
					index: 3,
					id: "p3",
					page: 2,
					sectionId: "sec-1",
					sectionTitle: "Introduction",
					text: "![Figure 1](images/fig1.png)",
				},
				{
					index: 4,
					id: "p4",
					page: 2,
					sectionId: "sec-1",
					sectionTitle: "Introduction",
					text: "![](images/logo.png)",
				},
				{
					index: 5,
					id: "p5",
					page: 3,
					sectionId: "sec-1",
					sectionTitle: "Introduction",
					text: "\\[\n\\text{Attention}(Q,K,V) = \\text{softmax}(\\frac{QK^T}{\\sqrt{d_k}})V\n\\]",
				},
			],
			translations: {
				p2: "自注意力机制以 $O(1)$ 路径长度关联序列中的不同位置。",
			},
			figureFilenameByPath: new Map([["images/fig1.png", "paper-fig-abc123.png"]]),
			decorativePaths: new Set(["images/logo.png"]),
			sideChats: [
				{
					id: "sc-paper-p2",
					open: false,
					createdAt: "2026-12-06T00:00:00Z",
					anchor: {
						messageId: "paper_p2",
						partId: "paper_p2-t0",
						blockIndex: 0,
						blockText: "Self-attention relates different positions with O(1) path length.",
						sourceType: "paper",
						paragraphId: "p2",
						paragraphIndex: 2,
						page: 1,
					},
					messages: [
						{ id: "u1", role: "user", text: "为什么路径长度是 O(1)？", at: "2026-12-06T00:00:00Z" },
						{ id: "a1", role: "assistant", text: "任意两个位置直接计算点积交互。", at: "2026-12-06T00:00:05Z" },
					],
				},
				{
					id: "sc-paper-page3",
					open: false,
					createdAt: "2026-12-06T00:01:00Z",
					anchor: {
						messageId: "paper_page_3",
						partId: "paper_page_3-t0",
						blockIndex: 0,
						blockText: "Page 3 equation",
						sourceType: "paper",
						page: 3,
					},
					messages: [
						{ id: "u2", role: "user", text: "为什么要除以根号 dk？", at: "2026-12-06T00:01:00Z" },
						{ id: "a2", role: "assistant", text: "防止维度增大时点积方差过大导致 softmax 饱和。", at: "2026-12-06T00:01:05Z" },
					],
				},
			],
		});

		assert.ok(res.markdown.includes("[[AI/Attention/00-论文总览|Attention Is All You Need]]"));
		assert.ok(res.markdown.includes("## 1 Introduction ^p1"));
		assert.ok(res.markdown.includes("Self-attention relates different positions with $O(1)$ path length. ^p2"));
		assert.ok(res.markdown.includes("自注意力机制以 $O(1)$ 路径长度关联序列中的不同位置。"));
		assert.ok(res.markdown.includes("![[资源/paper-fig-abc123.png]]"));
		assert.ok(res.markdown.includes("^p3"));
		assert.ok(!res.markdown.includes("images/logo.png"), "decorative image must not be referenced");
		assert.ok(res.markdown.includes("^p4"), "paragraph numbering anchor ^p4 must remain stable");
		assert.ok(res.markdown.includes("$$\n\\text{Attention}(Q,K,V)"));
		assert.ok(res.markdown.includes("^p5"));

		// Verify in-place ordering of sideChat on p2 before p3
		const p2Pos = res.markdown.indexOf("^p2");
		const scP2Pos = res.markdown.indexOf("> [!note]- 侧边追问：为什么路径长度是 O(1)？");
		const p3Pos = res.markdown.indexOf("^p3");
		assert.ok(p2Pos !== -1 && scP2Pos !== -1 && p3Pos !== -1);
		assert.ok(p2Pos < scP2Pos && scP2Pos < p3Pos, "paper sideChat must be embedded directly below p2");

		// Page-level sideChat embedded after p5 (page 3)
		const p5Pos = res.markdown.indexOf("^p5");
		const scPage3Pos = res.markdown.indexOf("> [!note]- 侧边追问：为什么要除以根号 dk？");
		assert.ok(p5Pos !== -1 && scPage3Pos !== -1 && p5Pos < scPage3Pos);
	});
});

describe("Sectioned & Legacy Paper Export Projection (Ticket 05)", () => {
	it("splits sectioned paper into 00-论文总览.md and numbered non-empty section notes (skipping empty, keeping appendix & archived), aggregating weak points and converting 定位锚点", async () => {
		const { planSectionedPaperExport, renderSectionedPaperBundle } = await import("../src/core/obsidian-paper.ts");

		const now = "2026-12-06T00:00:00.000Z";
		const assistantBase = {
			role: "assistant" as const,
			api: "openai-responses" as const,
			provider: "openai",
			model: "gpt-4o",
			usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop" as const,
			timestamp: 1000,
		};

		const chat: ChatRecord = {
			id: "chat_paper_sec",
			kind: "paper",
			title: "Attention Is All You Need",
			createdAt: now,
			updatedAt: now,
			messages: [],
			sideChats: [
				{
					id: "sc-sec-intro",
					sectionId: "sec-intro",
					open: false,
					createdAt: now,
					anchor: {
						messageId: "m_intro",
						partId: "m_intro-t0",
						blockIndex: 0,
						blockText: "循环网络难以并行 [¶2]。",
					},
					messages: [
						{ id: "su1", role: "user", text: "为什么 RNN 难并行？", at: now },
						{ id: "sa1", role: "assistant", text: "时间步 $t$ 依赖 $t-1$ 的隐藏状态。", at: now },
					],
				},
				{
					id: "sc-paper-p1",
					open: false,
					createdAt: now,
					anchor: {
						messageId: "paper_p1",
						partId: "paper_p1-t0",
						blockIndex: 0,
						blockText: "The dominant sequence transduction models...",
						sourceType: "paper",
						paragraphId: "p1",
						paragraphIndex: 1,
						page: 1,
					},
					messages: [
						{ id: "pu1", role: "user", text: "transduction 是什么意思？", at: now },
						{ id: "pa1", role: "assistant", text: "序列到序列的转换任务。", at: now },
					],
				},
			],
			paper: {
				source: { kind: "mineru-cache", cacheKey: "k1", label: "attention.pdf" },
				status: "ready",
				sectionMode: "threads",
				activeSectionId: "sec-intro",
				outline: {
					version: 1,
					sections: [
						{ id: "sec-intro", title: "1 Introduction", depth: 1, pageStart: 1, pageEnd: 2, source: "body" },
						{ id: "sec-arch", title: "2 Model Architecture", depth: 1, pageStart: 2, pageEnd: 4, source: "body" },
						{ id: "sec-attn", title: "2.1 Attention", depth: 2, parentId: "sec-arch", pageStart: 3, pageEnd: 4, source: "body" },
						{ id: "sec-empty", title: "3 Training", depth: 1, pageStart: 5, pageEnd: 6, source: "body" },
						{ id: "app-a", title: "A Matrix Identities", depth: 1, pageStart: 10, pageEnd: 11, source: "appendix" },
					],
				},
				translations: {
					p1: "主流序列转导模型基于循环或卷积神经网络。",
				},
				sections: {
					overview: {
						sectionId: "overview",
						updatedAt: now,
						messages: [
							{ ...assistantBase, id: "m_ov", content: [{ type: "text", text: "本文提出 Transformer [¶1]，见架构图 [Fig. 1]。" }] },
						],
					},
					"sec-intro": {
						sectionId: "sec-intro",
						updatedAt: now,
						messages: [
							{
								...assistantBase,
								id: "m_intro",
								content: [
									{ type: "text", text: "循环网络难以并行 [¶2]。" },
									{
										type: "toolCall",
										id: "q_intro",
										name: "quiz",
										arguments: {
											type: "check",
											sectionId: "sec-intro",
											question: "自注意力的路径长度复杂度是多少？",
											options: [
												{ value: "a", label: "\\(O(1)\\)" },
												{ value: "b", label: "\\(O(n)\\)" },
											],
											correctAnswer: "a",
										},
									},
								],
							},
							{
								id: "r_intro",
								role: "toolResult",
								toolCallId: "q_intro",
								toolName: "quiz",
								isError: false,
								timestamp: 1001,
								content: [{ type: "text", text: "Incorrect" }],
								details: { questionText: "自注意力的路径长度复杂度是多少？", correct: false, answers: ["b"] },
							},
						],
					},
					"sec-attn": {
						sectionId: "sec-attn",
						updatedAt: now,
						messages: [
							{ ...assistantBase, id: "m_attn", content: [{ type: "text", text: "缩放点积注意力见 [¶2] 与 [Fig. 1]。" }] },
						],
					},
					"sec-empty": {
						sectionId: "sec-empty",
						updatedAt: now,
						messages: [],
					},
					"app-a": {
						sectionId: "app-a",
						updatedAt: now,
						messages: [
							{ ...assistantBase, id: "m_app", content: [{ type: "text", text: "附录推导矩阵求导恒等式。" }] },
						],
					},
					"sec-arch-old": {
						sectionId: "sec-arch-old",
						title: "2 Old Draft",
						archived: true,
						updatedAt: now,
						messages: [
							{ ...assistantBase, id: "m_arch_old", content: [{ type: "text", text: "旧版分节保留的笔记。" }] },
						],
					},
					"sec-arch-empty-old": {
						sectionId: "sec-arch-empty-old",
						title: "Empty Archived",
						archived: true,
						updatedAt: now,
						messages: [],
					},
					synthesis: {
						sectionId: "synthesis",
						updatedAt: now,
						messages: [
							{ ...assistantBase, id: "m_syn", content: [{ type: "text", text: "全篇以注意力机制完全替代循环结构。" }] },
						],
					},
				},
			},
		};

		const plan = planSectionedPaperExport(chat.paper!, chat.title);
		assert.deepEqual(
			plan.exportableSections.map((s) => ({ id: s.id, fileBaseName: s.fileBaseName, archived: s.archived })),
			[
				{ id: "sec-intro", fileBaseName: "01-1 Introduction", archived: false },
				{ id: "sec-attn", fileBaseName: "02-2.1 Attention", archived: false },
				{ id: "app-a", fileBaseName: "03-A Matrix Identities", archived: false },
				{ id: "sec-arch-old", fileBaseName: "04-已归档-2 Old Draft", archived: true },
			],
		);

		const paperDirRel = "AI/Attention Is All You Need";
		const bundle = renderSectionedPaperBundle({
			chat,
			title: chat.title,
			folderPath: "AI",
			paperDirRel,
			overviewRelPath: `${paperDirRel}/00-论文总览.md`,
			bilingualRelPath: `${paperDirRel}/原文与双语对照.md`,
			sectionRelPaths: new Map([
				["sec-intro", `${paperDirRel}/01-1 Introduction.md`],
				["sec-attn", `${paperDirRel}/02-2.1 Attention.md`],
				["app-a", `${paperDirRel}/03-A Matrix Identities.md`],
				["sec-arch-old", `${paperDirRel}/04-已归档-2 Old Draft.md`],
			]),
			paragraphs: [
				{ index: 1, id: "p1", page: 1, sectionId: "sec-1", sectionTitle: "Introduction", text: "The dominant sequence transduction models..." },
				{ index: 2, id: "p2", page: 2, sectionId: "sec-1", sectionTitle: "Introduction", text: "Recurrent models typically factor computation..." },
			],
			translations: { p1: "主流序列转导模型基于循环或卷积神经网络。" },
			bilingual: true,
			figures: [{ keys: ["fig:1"], filename: "paper-fig-111.png", label: "Fig. 1" }],
			figureFilenameByPath: new Map([["images/fig1.png", "paper-fig-111.png"]]),
			pdfAssetFilename: "paper-pdf-deadbeef.pdf",
			pdfDisplayName: "attention.pdf",
		});

		// Overview assertions
		assert.ok(bundle.overview.tags.includes("lh/论文精读"));
		assert.ok(bundle.overview.tags.includes("lh/薄弱点"));
		assert.ok(bundle.overview.markdown.includes("[[AI/Attention Is All You Need/01-1 Introduction|1 Introduction]]"));
		assert.ok(bundle.overview.markdown.includes("[[AI/Attention Is All You Need/02-2.1 Attention|2.1 Attention]]"));
		assert.ok(bundle.overview.markdown.includes("3 Training（未展开）"));
		assert.ok(!bundle.overview.markdown.includes("[[AI/Attention Is All You Need/03-3 Training"));
		assert.ok(bundle.overview.markdown.includes("[[AI/Attention Is All You Need/03-A Matrix Identities|A Matrix Identities]]"));
		assert.ok(bundle.overview.markdown.includes("[[AI/Attention Is All You Need/04-已归档-2 Old Draft|2 Old Draft]]"));
		assert.ok(bundle.overview.markdown.includes("## 全篇鸟瞰"));
		assert.ok(bundle.overview.markdown.includes("本文提出 Transformer [[AI/Attention Is All You Need/原文与双语对照#^p1|¶1]]"));
		assert.ok(bundle.overview.markdown.includes("[[资源/paper-fig-111.png|Fig. 1]]"));
		assert.ok(bundle.overview.markdown.includes("## 收尾复盘"));
		assert.ok(bundle.overview.markdown.includes("全篇以注意力机制完全替代循环结构。"));
		assert.ok(bundle.overview.markdown.includes("[[AI/Attention Is All You Need/01-1 Introduction#^weak-1|"));
		assert.ok(bundle.overview.markdown.includes("[[资源/paper-pdf-deadbeef.pdf|attention.pdf]]"));

		// Section note assertions
		const introNote = bundle.sections.find((s) => s.sectionId === "sec-intro")!;
		assert.ok(introNote.markdown.includes("[[AI/Attention Is All You Need/原文与双语对照#^p2|¶2]]"));
		assert.ok(introNote.markdown.includes("> [!note]- 侧边追问：为什么 RNN 难并行？"));
		assert.ok(!introNote.markdown.includes("transduction 是什么意思"), "paper-anchored sideChat must NOT appear in section note");
		assert.ok(introNote.markdown.includes("^msg-m-intro"));
		assert.ok(introNote.markdown.includes("> [!tip]- 参考答案、解析与历史作答"));

		// Bilingual note assertions
		assert.ok(bundle.bilingual?.markdown.includes("^p1"));
		assert.ok(bundle.bilingual?.markdown.includes("主流序列转导模型基于循环或卷积神经网络。"));
		assert.ok(bundle.bilingual?.markdown.includes("> [!note]- 侧边追问：transduction 是什么意思？"));
	});

	it("preserves legacy single-stream paper sessions with bilingual section, ^pN links, and figure links", async () => {
		const now = "2026-12-06T00:00:00.000Z";
		const legacyChat: ChatRecord = {
			id: "chat_paper_legacy_1",
			kind: "paper",
			title: "Legacy Paper Note",
			createdAt: now,
			updatedAt: now,
			messages: [
				{
					id: "m_leg_1",
					role: "assistant",
					api: "openai-responses",
					provider: "openai",
					model: "gpt-4o",
					usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop",
					timestamp: 1000,
					content: [{ type: "text", text: "旧版单流精读讲解了 [¶1] 与图表 [Fig. 2]。" }],
				},
			],
			paper: {
				source: { kind: "mineru-cache", cacheKey: "k_leg", label: "legacy.pdf" },
				status: "ready",
				translations: { p1: "第一段中文译文。" },
			},
		};

		const res = renderObsidianLearningRecord(legacyChat, {
			folderPath: "经典论文",
			paperContext: {
				paragraphs: [{ index: 1, id: "p1", page: 1, sectionId: null, sectionTitle: null, text: "Legacy paragraph one." }],
				translations: { p1: "第一段中文译文。" },
				bilingual: true,
				figures: [{ keys: ["fig:2"], filename: "paper-fig-222.png", label: "Fig. 2" }],
				figureFilenameByPath: new Map([["images/fig2.png", "paper-fig-222.png"]]),
			},
		});

		assert.ok(res.tags.includes("lh/论文精读"));
		assert.ok(res.markdown.includes("[[#^p1|¶1]]"));
		assert.ok(res.markdown.includes("[[资源/paper-fig-222.png|Fig. 2]]"));
		assert.ok(res.markdown.includes("## 原文与双语对照"));
		assert.ok(res.markdown.includes("Legacy paragraph one. ^p1"));
		assert.ok(res.markdown.includes("第一段中文译文。"));
	});

	it("renders native practice-thinking submissions inside active-recall Callout and falls back when unconcluded", async () => {
		const { newThinkingMessage, PRACTICE_CONCLUDE_TOOL, PRACTICE_PROBLEM_TOOL } = await import("../src/core/native-messages.ts");
		const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
		const think1 = { ...newThinkingMessage("tc_p1", "先用分部积分拆分 \\(u = x\\)。"), id: "m_thk_1", timestamp: 2001 };
		const think2 = {
			...newThinkingMessage("tc_p1", "补充第二步代换边界条件。", [{ type: "image", data: pngB64, mimeType: "image/png" }]),
			id: "m_thk_2",
			timestamp: 2002,
		};
		const thinkOpen = {
			...newThinkingMessage("tc_p2", "未结题时的草稿思路。"),
			id: "m_thk_open",
			timestamp: 2012,
		};

		const chat = {
			id: "chat_prac_thinking",
			kind: "practice",
			title: "分部积分与草稿思维",
			createdAt: "2026-12-06T00:00:00.000Z",
			updatedAt: "2026-12-06T00:05:00.000Z",
			messages: [
				{
					id: "m_pose1",
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "tc_p1",
							name: PRACTICE_PROBLEM_TOOL,
							arguments: { statement: "计算 $\\int x e^x dx$", modelSolution: "$(x - 1)e^x + C$" },
						},
					],
					timestamp: 2000,
				},
				{
					id: "m_pose1_res",
					role: "toolResult",
					toolCallId: "tc_p1",
					toolName: PRACTICE_PROBLEM_TOOL,
					isError: false,
					content: [{ type: "text", text: "ok" }],
					details: {},
					timestamp: 2000,
				},
				think1,
				think2,
				{
					id: "m_con1",
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "tc_c1",
							name: PRACTICE_CONCLUDE_TOOL,
							arguments: { outcome: "solved", verdict: "方向准确，最终得出正确原函数。" },
						},
					],
					timestamp: 2003,
				},
				{
					id: "m_con1_res",
					role: "toolResult",
					toolCallId: "tc_c1",
					toolName: PRACTICE_CONCLUDE_TOOL,
					isError: false,
					content: [{ type: "text", text: "ok" }],
					details: { problemCallId: "tc_p1" },
					timestamp: 2003,
				},
				{
					id: "m_pose2",
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "tc_p2",
							name: PRACTICE_PROBLEM_TOOL,
							arguments: { statement: "未结题第二题" },
						},
					],
					timestamp: 2010,
				},
				{
					id: "m_pose2_res",
					role: "toolResult",
					toolCallId: "tc_p2",
					toolName: PRACTICE_PROBLEM_TOOL,
					isError: false,
					content: [{ type: "text", text: "ok" }],
					details: {},
					timestamp: 2011,
				},
				thinkOpen,
			],
		} as unknown as ChatRecord;

		const res = renderObsidianLearningRecord(chat, { folderPath: "微积分" });
		assert.ok(res.markdown.includes("**学习者思路 / 作答（1）：** 先用分部积分拆分 $u = x$。"));
		assert.ok(res.markdown.includes("**学习者思路 / 作答（2）：**"));
		assert.ok(res.markdown.includes("补充第二步代换边界条件。"));
		assert.ok(res.markdown.includes("> 评判结论") === false);
		assert.ok(res.markdown.includes("> [!tip]- 参考解答与评判结论"));
		assert.ok(res.markdown.includes("**评判结论：** 独立解出"));
		assert.ok(res.markdown.includes("> [!tip]- 学习者思路 / 作答"));
		assert.ok(res.markdown.includes("未结题时的草稿思路。"));
		assert.equal((res.markdown.match(/先用分部积分拆分/g) ?? []).length, 1, "concluded thinking must not render twice");
		assert.equal(res.assets.some((a) => a.filename.endsWith(".png")), true);
		const pngAsset = res.assets.find((a) => a.filename.endsWith(".png"))!;
		assert.ok(res.markdown.includes(`![[资源/${pngAsset.filename}]]`));
	});

	it("materializes inline ImageContent blocks from user messages, tool results, and pluginAnswer.images into 资源/ embeds", async () => {
		const { newUserMessage } = await import("../src/core/native-messages.ts");
		const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]).toString("base64");
		const jpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 2]).toString("base64");
		const webpB64 = Buffer.from("RIFF1234WEBP").toString("base64");
		const gifB64 = Buffer.from("GIF89a123").toString("base64");

		const userMsg = {
			...newUserMessage("请看我的手写推导过程：", [{ type: "image", data: pngB64, mimeType: "image/png" }]),
			id: "m_u_img",
			timestamp: 1000,
		};

		const chat = {
			id: "chat_inline_images",
			kind: "teach",
			title: "附图交互记录",
			createdAt: "2026-12-06T00:00:00.000Z",
			updatedAt: "2026-12-06T00:05:00.000Z",
			messages: [
				userMsg,
				{
					id: "m_q_img",
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "tc_q_img",
							name: "explain",
							arguments: { question: "画出相位图并解释稳定性。" },
						},
					],
					timestamp: 1001,
				},
				{
					id: "m_q_img_res",
					role: "toolResult",
					toolCallId: "tc_q_img",
					toolName: "explain",
					isError: false,
					content: [{ type: "text", text: "ok" }],
					details: {
						questionText: "画出相位图并解释稳定性。",
						text: "原点为稳定焦点。",
						note: "线性化后特征值实部为负。",
						images: {
							answer: [{ type: "image", data: jpegB64, mimeType: "image/jpeg" }],
							thinking: [{ type: "image", data: webpB64, mimeType: "image/webp" }],
						},
					},
					timestamp: 1002,
				},
				{
					id: "m_pq_img",
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "tc_pq_img",
							name: "sketch_question",
							arguments: { type: "check", question: "标出稳态吸引子轨迹。" },
						},
					],
					lhQuestions: {
						"0": {
							protocolVersion: 1,
							questionId: "q_plug_1",
							pluginId: "sketch-plugin",
							typeId: "phase-sketch",
							contractVersion: 1,
							label: "相图绘制",
							variant: "teach",
							occurrence: {
								messageId: "m_pq_img",
								contentIndex: 0,
								toolCallId: "tc_pq_img",
								toolName: "sketch_question",
							},
							showThinking: true,
							requiresAnswerRefinement: false,
							questionSchema: { type: "object" },
							answerSchema: { type: "string" },
							input: { type: "check", nodeId: "n_phase", question: "标出稳态吸引子轨迹。", payload: {} },
						},
					},
					timestamp: 1003,
				},
				{
					id: "m_pq_img_res",
					role: "toolResult",
					toolCallId: "tc_pq_img",
					toolName: "sketch_question",
					isError: false,
					content: [{ type: "text", text: "ok" }],
					lhQuestionOccurrence: {
						messageId: "m_pq_img",
						contentIndex: 0,
						toolCallId: "tc_pq_img",
						toolName: "sketch_question",
					},
					details: {
						kind: "plugin-question",
						questionId: "q_plug_1",
						pluginId: "sketch-plugin",
						typeId: "phase-sketch",
						contractVersion: 1,
						answer: "螺线收敛至原点",
						thinking: "阻尼项导致振幅衰减",
						images: {
							readingThinking: [{ type: "image", data: gifB64, mimeType: "image/gif" }],
						},
						answeredAt: "2026-12-06T00:04:00.000Z",
					},
					timestamp: 1004,
				},
			],
		} as unknown as ChatRecord;

		const res = renderObsidianLearningRecord(chat, { folderPath: "动力系统" });
		assert.equal(res.assets.length, 4);
		const pngAsset = res.assets.find((a) => a.filename.endsWith(".png"));
		const jpgAsset = res.assets.find((a) => a.filename.endsWith(".jpg"));
		const webpAsset = res.assets.find((a) => a.filename.endsWith(".webp"));
		const gifAsset = res.assets.find((a) => a.filename.endsWith(".gif"));
		assert.ok(pngAsset && jpgAsset && webpAsset && gifAsset);
		assert.ok(res.markdown.includes(`![[资源/${pngAsset.filename}]]`));
		assert.ok(res.markdown.includes(`![[资源/${jpgAsset.filename}]]`));
		assert.ok(res.markdown.includes(`![[资源/${webpAsset.filename}]]`));
		assert.ok(res.markdown.includes(`![[资源/${gifAsset.filename}]]`));
		assert.ok(res.markdown.includes("**作答附图：**"));
		assert.ok(res.markdown.includes("**思考附图：**"));
		assert.ok(res.markdown.includes("**阅读思考附图：**"));
	});
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	composeObsidianNote,
	parseObsidianMarkdown,
	renderObsidianAtomicNote,
} from "../src/core/index.ts";
import type { GraphChain, GraphNode } from "../src/core/contracts/graph.ts";

describe("composeObsidianNote — extended frontmatter & tag refresh (Ticket 06)", () => {
	it("serializes atomic/index metadata (folders, sources, aliases, deepen_status), refreshes stale lh/* tags, and preserves user YAML & personal notes", () => {
		const initial = composeObsidianNote({
			controlledFrontmatter: {
				lh_id: "node:n_abc123",
				lh_type: "atomic",
				lh_title: "缩放点积注意力",
				lh_folder: "人工智能/NLP",
				folders: ["人工智能/NLP", "深度学习"],
				sources: ["Attention Is All You Need", "notes.md"],
				deepen_status: "basic",
				lh_updated_at: "2026-12-06T00:00:00.000Z",
				lh_managed_hash: "hash1",
				tags: ["lh/原子笔记", "lh/主题/人工智能/NLP", "lh/主题/深度学习"],
				aliases: [],
			},
			managedBody: "# 缩放点积注意力\n\n原始托管内容。",
			existing: null,
		});

		assert.ok(initial.includes('lh_id: "node:n_abc123"'));
		assert.ok(initial.includes("lh_source: LearnHarness"));
		assert.ok(initial.includes("lh_type: atomic"));
		assert.ok(initial.includes("deepen_status: basic"));
		assert.ok(initial.includes("aliases: []"));
		assert.ok(initial.includes("folders:\n  - 人工智能/NLP\n  - 深度学习"));
		assert.ok(initial.includes("sources:\n  - Attention Is All You Need\n  - notes.md"));

		// User adds custom property, custom alias, custom tag, and personal notes
		const editedByUser = initial
			.replace(
				"deepen_status: basic",
				"deepen_status: basic\nmastery: high\naliases:\n  - Scaled Attention",
			)
			.replace("  - lh/主题/深度学习", "  - lh/主题/深度学习\n  - custom/exam-focus")
			.replace("## 我的笔记", "## 我的笔记\n\n需要牢记根号 d_k 的方差推导。");

		const parsed = parseObsidianMarkdown(editedByUser);
		assert.equal(parsed.frontmatter.mastery, "high");
		assert.deepEqual(parsed.frontmatter.aliases, ["Scaled Attention"]);

		// Now LearnHarness folder was renamed ("人工智能/NLP" -> "机器学习/注意力") and weak-point tag added
		const updated = composeObsidianNote({
			controlledFrontmatter: {
				lh_id: "node:n_abc123",
				lh_type: "atomic",
				lh_title: "缩放点积注意力",
				lh_folder: "机器学习/注意力",
				folders: ["机器学习/注意力"],
				sources: ["Attention Is All You Need"],
				deepen_status: "basic",
				lh_updated_at: "2026-12-06T01:00:00.000Z",
				lh_managed_hash: "hash2",
				tags: ["lh/原子笔记", "lh/主题/机器学习/注意力", "lh/薄弱点"],
				aliases: ["Scaled Dot-Product Attention"],
			},
			managedBody: "# 缩放点积注意力\n\n更新后的托管内容。",
			existing: parsed,
		});

		const reparsed = parseObsidianMarkdown(updated);
		assert.equal(reparsed.frontmatter.lh_source, "LearnHarness");
		assert.equal(reparsed.frontmatter.mastery, "high");
		assert.deepEqual(reparsed.frontmatter.folders, ["机器学习/注意力"]);
		assert.deepEqual(reparsed.frontmatter.sources, ["Attention Is All You Need"]);
		assert.deepEqual(reparsed.frontmatter.aliases, ["Scaled Dot-Product Attention", "Scaled Attention"]);
		assert.ok((reparsed.frontmatter.tags as string[]).includes("custom/exam-focus"));
		assert.ok((reparsed.frontmatter.tags as string[]).includes("lh/主题/机器学习/注意力"));
		assert.ok((reparsed.frontmatter.tags as string[]).includes("lh/薄弱点"));
		assert.ok(!(reparsed.frontmatter.tags as string[]).includes("lh/主题/人工智能/NLP"), "stale lh/主题 tag must be replaced");
		assert.ok(!(reparsed.frontmatter.tags as string[]).includes("lh/主题/深度学习"), "removed folder tag must be replaced");
		assert.ok(updated.includes("需要牢记根号 d_k 的方差推导。"));
	});
});

describe("renderObsidianAtomicNote — zero-LLM baseline projection (Ticket 06)", () => {
	it("renders core statement, bidirectional single/multi-premise chains, block-anchored backlinks, NotesSource filename, and practice/weak-point links", () => {
		const nA: GraphNode = {
			id: "n_a",
			name: "点积方差随维度增长",
			statement: "For independent unit-variance components, $q \\cdot k$ has variance $d_k$.",
			aliases: ["点积方差为 d_k"],
			createdAt: "2026-12-06T00:00:00.000Z",
			provenance: [{ chatId: "src_notes1", messageId: "" }],
		};
		const nB: GraphNode = {
			id: "n_b",
			name: "Softmax 饱和梯度消失",
			statement: "Large logits push softmax into regions with extremely small gradients.",
			aliases: [],
			createdAt: "2026-12-06T00:00:00.000Z",
			provenance: [{ chatId: "chat_teach_1", messageId: "m_t1" }],
		};
		const nC: GraphNode = {
			id: "n_c",
			name: "缩放点积注意力",
			statement: "Dividing dot products by $\\sqrt{d_k}$ keeps variance at $1$ and prevents softmax saturation.",
			aliases: ["Scaled Dot-Product Attention", "除以根号 d_k 稳定梯度"],
			createdAt: "2026-12-06T00:00:00.000Z",
			provenance: [
				{ chatId: "chat_teach_1", messageId: "m_t2" },
				{ chatId: "chat_paper_1", messageId: "m_attn", sectionId: "sec-attn" },
				{ chatId: "src_notes1", messageId: "" },
			],
		};
		const nD: GraphNode = {
			id: "n_d",
			name: "Transformer 稳定训练",
			statement: "Multi-head attention trains stably without gradient vanishing across layers.",
			aliases: [],
			createdAt: "2026-12-06T00:00:00.000Z",
			provenance: [{ chatId: "chat_paper_1", messageId: "m_ov", sectionId: "overview" }],
		};

		const chains: GraphChain[] = [
			// Multi-premise incoming to n_c: n_a + n_b => n_c
			{
				id: "arg_1",
				premises: ["n_a", "n_b"],
				conclusion: "n_c",
				provenance: [{ chatId: "chat_paper_1", messageId: "" }],
				createdAt: "2026-12-06T00:00:00.000Z",
			},
			// Single-premise outgoing from n_c: n_c -> n_d
			{
				id: "arg_2",
				premises: ["n_c"],
				conclusion: "n_d",
				provenance: [{ chatId: "chat_paper_1", messageId: "" }],
				createdAt: "2026-12-06T00:00:00.000Z",
			},
		];

		const nodesById = new Map<string, GraphNode>([
			[nA.id, nA],
			[nB.id, nB],
			[nC.id, nC],
			[nD.id, nD],
		]);
		const atomicPaths = new Map<string, string>([
			["n_a", "原子笔记/点积方差随维度增长"],
			["n_b", "原子笔记/Softmax 饱和梯度消失"],
			["n_c", "原子笔记/缩放点积注意力"],
			["n_d", "原子笔记/Transformer 稳定训练"],
		]);

		const rendered = renderObsidianAtomicNote({
			node: nC,
			nodesById,
			chains,
			atomicNotePathById: atomicPaths,
			folders: ["深度学习/基础", "人工智能/Transformer"],
			folderIndexPathByFolder: new Map([
				["深度学习/基础", "深度学习/基础/_索引"],
				["人工智能/Transformer", "人工智能/Transformer/_索引"],
			]),
			provenanceSources: [
				{
					kind: "teach",
					sourceId: "chat_teach_1",
					label: "注意力直觉讲解",
					notePath: "深度学习/基础/注意力直觉讲解",
					blockAnchor: "msg-m-t2",
					excerpt: "点积除以 $\\sqrt{d_k}$ 后方差保持为 1。",
				},
				{
					kind: "paper-section",
					sourceId: "chat_paper_1",
					label: "Attention Is All You Need · 2.1 Attention",
					notePath: "人工智能/Transformer/Attention Is All You Need/02-2.1 Attention",
					blockAnchor: "msg-m-attn",
					excerpt: "缩放因子避免进入 softmax 梯度极小区域。",
				},
				{
					kind: "notes",
					sourceId: "src_notes1",
					label: "attention-notes.md",
					fileName: "attention-notes.md",
				},
			],
			practiceExamples: [
				{
					chatId: "chat_prac_1",
					chatTitle: "Transformer 专题练习",
					notePath: "深度学习/基础/Transformer 专题练习",
					problemAnchor: "prob-call-p1",
					weakAnchor: "weak-1",
					statement: "推导 $d_k=64$ 时未缩放点积的标准差。",
					mode: "composition",
					outcome: "surrendered",
					verdict: "忽略了独立同分布随机变量求和的方差线性叠加性。",
					isDirectTarget: true,
				},
			],
			weakPoints: [
				{
					sourceTitle: "注意力直觉讲解",
					notePath: "深度学习/基础/注意力直觉讲解",
					anchorId: "weak-1",
					reason: "答错",
					label: "为什么要除以根号 dk？",
				},
			],
		});

		assert.equal(rendered.lhId, "node:n_c");
		assert.equal(rendered.deepenStatus, "basic");
		assert.deepEqual(rendered.folders, ["深度学习/基础", "人工智能/Transformer"]);
		assert.ok(rendered.tags.includes("lh/原子笔记"));
		assert.ok(rendered.tags.includes("lh/主题/深度学习/基础"));
		assert.ok(rendered.tags.includes("lh/主题/人工智能/Transformer"));
		assert.ok(rendered.tags.includes("lh/薄弱点"));

		// Core statement & aliases
		assert.ok(rendered.managedBody.includes("## 核心陈述"));
		assert.ok(rendered.managedBody.includes("Dividing dot products by $\\sqrt{d_k}$ keeps variance at $1$ and prevents softmax saturation."));
		assert.ok(rendered.managedBody.includes("Scaled Dot-Product Attention"));

		// Bidirectional reasoning chains (multi-premise incoming + single-premise outgoing)
		assert.ok(rendered.managedBody.includes("## 推理逻辑脉络"));
		assert.ok(rendered.managedBody.includes("### 前提 / 依赖"));
		assert.ok(rendered.managedBody.includes("[[原子笔记/点积方差随维度增长|点积方差随维度增长]]"));
		assert.ok(rendered.managedBody.includes("[[原子笔记/Softmax 饱和梯度消失|Softmax 饱和梯度消失]]"));
		assert.ok(rendered.managedBody.includes("### 推论 / 延伸"));
		assert.ok(rendered.managedBody.includes("[[原子笔记/Transformer 稳定训练|Transformer 稳定训练]]"));

		// Block-anchored provenance backlinks + NotesSource filename (no file copy)
		assert.ok(rendered.managedBody.includes("## 来源与例证"));
		assert.ok(rendered.managedBody.includes("[[深度学习/基础/注意力直觉讲解#^msg-m-t2|注意力直觉讲解]]"));
		assert.ok(rendered.managedBody.includes("[[人工智能/Transformer/Attention Is All You Need/02-2.1 Attention#^msg-m-attn|Attention Is All You Need · 2.1 Attention]]"));
		assert.ok(rendered.managedBody.includes("attention-notes.md"));

		// Practice example & weak point links
		assert.ok(rendered.managedBody.includes("[[深度学习/基础/Transformer 专题练习#^prob-call-p1|"));
		assert.ok(rendered.managedBody.includes("[[深度学习/基础/Transformer 专题练习#^weak-1|"));
		assert.ok(rendered.managedBody.includes("[[深度学习/基础/注意力直觉讲解#^weak-1|"));
	});
});

describe("Slice 2: associatedAtomicNotes in learning records & papers + practice insights (Ticket 06)", () => {
	it("renders ## 关联原子笔记 at top of teach/practice learning records and 00-论文总览.md, and attaches ^prob- anchors & sourceMessageId", async () => {
		const coreBarrel = await import("../src/core/index.ts");
		assert.equal("renderObsidianLearningRecord" in coreBarrel, false);
		assert.equal("renderSectionedPaperBundle" in coreBarrel, false);
		assert.equal("computeAtomicDeepeningFingerprints" in coreBarrel, false);
		const { extractPracticeInsights } = coreBarrel;
		const { renderObsidianLearningRecord } = await import("../src/core/obsidian-record.ts");
		const { renderSectionedPaperBundle } = await import("../src/core/obsidian-paper.ts");

		const now = "2026-12-06T00:00:00.000Z";
		const practiceChat = {
			id: "chat_prac_slice2",
			kind: "practice" as const,
			title: "特征值练习",
			createdAt: now,
			updatedAt: now,
			messages: [
				{
					id: "gc1",
					role: "custom" as const,
					customType: "graph-context" as const,
					content: "[Session context]",
					display: true,
					details: {
						propositions: [{ id: "n_ctx", name: "谱定理", statement: "对称矩阵可正交对角化。" }],
						chains: [],
					},
					timestamp: 900,
				},
				{
					id: "a_p1",
					role: "assistant" as const,
					api: "openai-responses" as const,
					provider: "openai",
					model: "gpt-4o",
					usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop" as const,
					timestamp: 1000,
					content: [
						{
							type: "toolCall" as const,
							id: "call_prob_s2",
							name: "problem",
							arguments: {
								statement: "证明实对称矩阵不同特征值对应的特征向量正交。",
								mode: "composition",
								target: ["n_ortho"],
								modelSolution: "利用 $(Ax)^T y = x^T A y$。",
							},
						},
					],
				},
				{
					id: "r_p1",
					role: "toolResult" as const,
					toolCallId: "call_prob_s2",
					toolName: "problem",
					isError: false,
					timestamp: 1001,
					content: [{ type: "text" as const, text: "Posed" }],
				},
				{
					id: "a_c1",
					role: "assistant" as const,
					api: "openai-responses" as const,
					provider: "openai",
					model: "gpt-4o",
					usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop" as const,
					timestamp: 1002,
					content: [
						{
							type: "toolCall" as const,
							id: "call_conc_s2",
							name: "conclude",
							arguments: {
								outcome: "surrendered",
								verdict: "忘记利用对称性 $A^T = A$。",
								rung: "R2",
								missClass: "cue",
								retest: true,
							},
						},
					],
				},
				{
					id: "r_c1",
					role: "toolResult" as const,
					toolCallId: "call_conc_s2",
					toolName: "conclude",
					isError: false,
					timestamp: 1003,
					content: [{ type: "text" as const, text: "Concluded" }],
				},
			],
		};

		const rec = renderObsidianLearningRecord(practiceChat, {
			folderPath: "数学/线代",
			associatedAtomicNotes: [
				{
					nodeId: "n_ortho",
					name: "实对称矩阵特征向量正交",
					notePath: "原子笔记/实对称矩阵特征向量正交",
					statement: "实对称矩阵不同特征值对应的特征向量互相正交。",
					roleLabel: "目标练习命题",
				},
			],
		});

		assert.ok(rec.markdown.includes("## 关联原子笔记"));
		assert.ok(rec.markdown.includes("[[原子笔记/实对称矩阵特征向量正交|实对称矩阵特征向量正交]]"));
		assert.ok(rec.markdown.includes("^prob-call-prob-s2"));
		assert.ok(rec.weakPoints.length === 1);
		assert.equal(rec.weakPoints[0]!.problemCallId, "call_prob_s2");

		const insights = extractPracticeInsights(practiceChat, [
			{ id: "n_ortho", name: "实对称矩阵特征向量正交" },
			{ id: "n_ctx", name: "谱定理" },
		], rec.weakPoints);
		assert.deepEqual(insights.contextNodeIds, ["n_ctx"]);
		assert.equal(insights.problems.length, 1);
		assert.deepEqual(insights.problems[0]!.targetNodeIds, ["n_ortho"]);
		assert.equal(insights.problems[0]!.outcome, "surrendered");
		assert.equal(insights.problems[0]!.problemAnchor, "prob-call-prob-s2");
		assert.equal(insights.problems[0]!.weakAnchor, "weak-1");

		// Sectioned paper overview & section note associated atomic notes
		const paperChat = {
			id: "chat_paper_s2",
			kind: "paper" as const,
			title: "Attention Paper",
			createdAt: now,
			updatedAt: now,
			messages: [],
			paper: {
				source: { kind: "mineru-cache" as const, cacheKey: "k1", label: "attn.pdf" },
				status: "ready" as const,
				sectionMode: "threads" as const,
				outline: { version: 1, sections: [{ id: "sec-1", title: "1 Intro", depth: 1, source: "body" as const }] },
				sections: {
					overview: {
						sectionId: "overview",
						updatedAt: now,
						messages: [{
							id: "m_ov",
							role: "assistant" as const,
							api: "openai-responses" as const,
							provider: "openai",
							model: "gpt-4o",
							usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
							stopReason: "stop" as const,
							timestamp: 1000,
							content: [{ type: "text" as const, text: "全篇导览。" }],
						}],
					},
					"sec-1": {
						sectionId: "sec-1",
						updatedAt: now,
						messages: [{
							id: "m_s1",
							role: "assistant" as const,
							api: "openai-responses" as const,
							provider: "openai",
							model: "gpt-4o",
							usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
							stopReason: "stop" as const,
							timestamp: 1001,
							content: [{ type: "text" as const, text: "引言讲解。" }],
						}],
					},
				},
			},
		};

		const bundle = renderSectionedPaperBundle({
			chat: paperChat,
			title: "Attention Paper",
			folderPath: "AI",
			paperDirRel: "AI/Attention Paper",
			overviewRelPath: "AI/Attention Paper/00-论文总览.md",
			bilingualRelPath: null,
			sectionRelPaths: new Map([["sec-1", "AI/Attention Paper/01-1 Intro.md"]]),
			paragraphs: [],
			translations: {},
			bilingual: false,
			associatedAtomicNotes: [
				{
					nodeId: "n_p1",
					name: "自注意力机制",
					notePath: "原子笔记/自注意力机制",
					statement: "Self-attention relates all positions directly.",
				},
			],
			associatedAtomicNotesBySection: new Map([
				["sec-1", [{
					nodeId: "n_p1",
					name: "自注意力机制",
					notePath: "原子笔记/自注意力机制",
					statement: "Self-attention relates all positions directly.",
				}]],
			]),
		});

		assert.ok(bundle.overview.markdown.includes("## 关联原子笔记"));
		assert.ok(bundle.overview.markdown.includes("[[原子笔记/自注意力机制|自注意力机制]]"));
		assert.ok(bundle.sections[0]!.markdown.includes("## 关联原子笔记"));
		assert.ok(bundle.sections[0]!.markdown.includes("[[原子笔记/自注意力机制|自注意力机制]]"));
	});
});

describe("Slice 3: hierarchical theme indexes 00-总览索引.md & _索引.md (Ticket 06)", () => {
	it("renders 00-总览索引.md with library stats, top-level folders, full weak-point summary table, core atomic notes, and recent sessions", async () => {
		const { renderObsidianRootIndex, renderObsidianFolderIndex } = await import("../src/core/index.ts");

		const rootIdx = renderObsidianRootIndex({
			stats: {
				totalSessions: 3,
				teachCount: 1,
				practiceCount: 1,
				paperCount: 1,
				atomicNoteCount: 2,
				deepenedAtomicCount: 0,
				notesSourceCount: 1,
				weakPointCount: 2,
			},
			topFolders: [
				{
					folderPath: "数学",
					name: "数学",
					indexPath: "数学/_索引",
					sessionCount: 2,
					atomicCount: 1,
					weakCount: 1,
				},
				{
					folderPath: "人工智能",
					name: "人工智能",
					indexPath: "人工智能/_索引",
					sessionCount: 1,
					atomicCount: 1,
					weakCount: 1,
				},
			],
			weakPoints: [
				{
					folderPath: "数学/线性代数",
					folderIndexPath: "数学/线性代数/_索引",
					sessionTitle: "特征值练习",
					sessionNotePath: "数学/线性代数/特征值练习",
					kindLabel: "练习",
					anchorId: "weak-1",
					targetNotePath: "数学/线性代数/特征值练习",
					reason: "练习未能解出",
					label: "证明正交性",
					atomicLinks: [{ name: "实对称正交性", notePath: "原子笔记/实对称正交性" }],
				},
				{
					folderPath: "人工智能",
					folderIndexPath: "人工智能/_索引",
					sessionTitle: "Transformer",
					sessionNotePath: "人工智能/Transformer/00-论文总览",
					kindLabel: "论文精读",
					anchorId: "weak-1",
					targetNotePath: "人工智能/Transformer/01-1 Intro",
					reason: "选择「不知道」",
					label: "为什么不用 RNN？",
					atomicLinks: [],
				},
			],
			coreAtomicNotes: [
				{
					nodeId: "n_1",
					name: "实对称正交性",
					notePath: "原子笔记/实对称正交性",
					statement: "对称矩阵不同特征值对应的特征向量正交。",
					folders: ["数学/线性代数"],
					degree: 3,
					hasWeakPoint: true,
				},
			],
			recentSessions: [
				{
					title: "Transformer",
					notePath: "人工智能/Transformer/00-论文总览",
					kindLabel: "论文精读",
					folderPath: "人工智能",
				},
			],
		});

		assert.equal(rootIdx.lhId, "index:root");
		assert.ok(rootIdx.tags.includes("lh/主题索引"));
		assert.ok(rootIdx.managedBody.includes("## 库概览"));
		assert.ok(rootIdx.managedBody.includes("## 顶层文件夹索引"));
		assert.ok(rootIdx.managedBody.includes("[[数学/_索引|数学]]"));
		assert.ok(rootIdx.managedBody.includes("[[人工智能/_索引|人工智能]]"));
		assert.ok(rootIdx.managedBody.includes("## 全库薄弱点汇总"));
		assert.ok(rootIdx.managedBody.includes("[[数学/线性代数/特征值练习#^weak-1\\|跳转]]"));
		assert.ok(rootIdx.managedBody.includes("[[人工智能/Transformer/01-1 Intro#^weak-1\\|跳转]]"));
		assert.ok(rootIdx.managedBody.includes("## 核心原子笔记"));
		assert.ok(rootIdx.managedBody.includes("[[原子笔记/实对称正交性|实对称正交性]]"));

		const folderIdx = renderObsidianFolderIndex({
			folderId: "f-linalg",
			folderName: "线性代数",
			folderPath: "数学/线性代数",
			parentFolder: { name: "数学", indexPath: "数学/_索引" },
			subfolders: [
				{
					name: "矩阵分解",
					indexPath: "数学/线性代数/矩阵分解/_索引",
					sessionCount: 1,
					atomicCount: 2,
				},
			],
			sessions: [
				{
					title: "特征值练习",
					notePath: "数学/线性代数/特征值练习",
					kindLabel: "练习",
					weakCount: 1,
				},
			],
			notesSources: [{ fileName: "linalg-notes.md" }],
			atomicNotes: [
				{
					nodeId: "n_1",
					name: "实对称正交性",
					notePath: "原子笔记/实对称正交性",
					statement: "对称矩阵不同特征值对应的特征向量正交。",
					hasWeakPoint: true,
				},
			],
			weakPoints: [
				{
					sessionTitle: "特征值练习",
					targetNotePath: "数学/线性代数/特征值练习",
					anchorId: "weak-1",
					reason: "练习未能解出",
					label: "证明正交性",
				},
			],
		});

		assert.equal(folderIdx.lhId, "index:folder:f-linalg");
		assert.ok(folderIdx.tags.includes("lh/主题索引"));
		assert.ok(folderIdx.tags.includes("lh/主题/数学/线性代数"));
		assert.ok(folderIdx.managedBody.includes("[[数学/_索引|数学]]"));
		assert.ok(folderIdx.managedBody.includes("[[00-总览索引|全库总览索引]]"));
		assert.ok(folderIdx.managedBody.includes("[[数学/线性代数/矩阵分解/_索引|矩阵分解]]"));
		assert.ok(folderIdx.managedBody.includes("[[数学/线性代数/特征值练习|特征值练习]]"));
		assert.ok(folderIdx.managedBody.includes("linalg-notes.md"));
		assert.ok(folderIdx.managedBody.includes("[[原子笔记/实对称正交性|实对称正交性]]"));
		assert.ok(folderIdx.managedBody.includes("[[数学/线性代数/特征值练习#^weak-1|"));
	});
});

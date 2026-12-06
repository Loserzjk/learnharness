import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	renderObsidianFolderIndex,
	renderObsidianPaperCanvas,
	renderObsidianRootIndex,
	renderObsidianTeachCanvas,
	renderObsidianTopicGraphCanvas,
	type JsonCanvasDocument,
	type JsonCanvasGroupNode,
	type JsonCanvasNode,
} from "../src/core/index.ts";
import { renderObsidianLearningRecord } from "../src/core/obsidian-record.ts";
import { renderSectionedPaperBundle } from "../src/core/obsidian-paper.ts";
import type { ChatRecord } from "../src/core/contracts/chat.ts";
import type { GraphChain, GraphNode, Position } from "../src/core/contracts/graph.ts";
import type { PlanTree } from "../src/core/contracts/plan.ts";

function rectsOverlap(
	a: { x: number; y: number; width: number; height: number },
	b: { x: number; y: number; width: number; height: number },
	minGap = 0,
): boolean {
	return !(
		a.x + a.width + minGap <= b.x ||
		b.x + b.width + minGap <= a.x ||
		a.y + a.height + minGap <= b.y ||
		b.y + b.height + minGap <= a.y
	);
}

function assertValidJsonCanvas(canvas: JsonCanvasDocument) {
	assert.ok(Array.isArray(canvas.nodes));
	assert.ok(Array.isArray(canvas.edges));

	const ids = new Set<string>();
	let sawNonGroup = false;
	const groups: JsonCanvasGroupNode[] = [];
	const leafNodes: JsonCanvasNode[] = [];

	for (const node of canvas.nodes) {
		assert.ok(typeof node.id === "string" && node.id.length > 0);
		assert.ok(!ids.has(node.id), `duplicate node id ${node.id}`);
		ids.add(node.id);
		assert.ok(Number.isInteger(node.x) && Number.isFinite(node.x), `non-integer x for ${node.id}`);
		assert.ok(Number.isInteger(node.y) && Number.isFinite(node.y), `non-integer y for ${node.id}`);
		assert.ok(Number.isInteger(node.width) && node.width > 0, `invalid width for ${node.id}`);
		assert.ok(Number.isInteger(node.height) && node.height > 0, `invalid height for ${node.id}`);

		if (node.type === "group") {
			assert.equal(sawNonGroup, false, "all group nodes must precede child file/text nodes in JSON Canvas");
			groups.push(node);
		} else {
			sawNonGroup = true;
			leafNodes.push(node);
			if (node.type === "file") {
				assert.ok(typeof node.file === "string" && node.file.length > 0);
				assert.ok(!node.file.startsWith("/") && !node.file.startsWith("./") && !node.file.includes("\\"));
			} else if (node.type === "text") {
				assert.equal(typeof node.text, "string");
			}
		}
	}

	// Zero overlaps between any two non-group nodes
	for (let i = 0; i < leafNodes.length; i++) {
		for (let j = i + 1; j < leafNodes.length; j++) {
			assert.equal(
				rectsOverlap(leafNodes[i]!, leafNodes[j]!, 1),
				false,
				`nodes ${leafNodes[i]!.id} and ${leafNodes[j]!.id} must not overlap`,
			);
		}
	}

	// Zero overlaps between any two group boxes
	for (let i = 0; i < groups.length; i++) {
		for (let j = i + 1; j < groups.length; j++) {
			assert.equal(
				rectsOverlap(groups[i]!, groups[j]!, 1),
				false,
				`groups ${groups[i]!.id} and ${groups[j]!.id} must not overlap`,
			);
		}
	}

	const edgeIds = new Set<string>();
	for (const edge of canvas.edges) {
		assert.ok(typeof edge.id === "string" && edge.id.length > 0);
		assert.ok(!edgeIds.has(edge.id), `duplicate edge id ${edge.id}`);
		edgeIds.add(edge.id);
		assert.ok(ids.has(edge.fromNode), `edge ${edge.id} references missing fromNode ${edge.fromNode}`);
		assert.ok(ids.has(edge.toNode), `edge ${edge.id} references missing toNode ${edge.toNode}`);
	}
}

function makeProp(id: string, name: string, chatId: string): GraphNode {
	return {
		id,
		name,
		statement: `${name}的严格命题陈述。`,
		aliases: [],
		createdAt: "2026-12-06T00:00:00.000Z",
		provenance: [{ chatId, messageId: "m1" }],
	};
}

describe("Slice 1: renderObsidianTopicGraphCanvas (Ticket 07)", () => {
	const nA = makeProp("n_a", "点积方差增长", "chat_math");
	const nB = makeProp("n_b", "Softmax 饱和", "chat_math");
	const nC = makeProp("n_c", "缩放点积注意力", "chat_ai");
	const nD = makeProp("n_d", "Transformer 稳定训练", "chat_ai");

	const chains: GraphChain[] = [
		{
			id: "arg_multi",
			premises: ["n_a", "n_b"],
			conclusion: "n_c",
			provenance: [{ chatId: "chat_ai", messageId: "" }],
			createdAt: "2026-12-06T00:00:00.000Z",
		},
		{
			id: "arg_single",
			premises: ["n_c"],
			conclusion: "n_d",
			provenance: [{ chatId: "chat_ai", messageId: "" }],
			createdAt: "2026-12-06T00:00:00.000Z",
		},
	];

	const propsInput = [
		{
			node: nA,
			vaultFilePath: "LearnHarness/原子笔记/点积方差增长.md",
			groupKey: "math",
			groupLabel: "数学基础",
			hasWeakPoint: true,
		},
		{
			node: nB,
			vaultFilePath: "LearnHarness/原子笔记/Softmax 饱和.md",
			groupKey: "math",
			groupLabel: "数学基础",
		},
		{
			node: nC,
			vaultFilePath: "LearnHarness/原子笔记/缩放点积注意力.md",
			groupKey: "ai",
			groupLabel: "深度学习",
		},
		{
			node: nD,
			vaultFilePath: "LearnHarness/原子笔记/Transformer 稳定训练.md",
			groupKey: "ai",
			groupLabel: "深度学习",
		},
	];

	it("builds valid JSON Canvas with file nodes, direct single-premise edge, compact ⟹ confluence node, depth fallback, and non-overlapping groups", () => {
		const canvas = renderObsidianTopicGraphCanvas({
			propositions: propsInput,
			chains,
		});

		assertValidJsonCanvas(canvas);

		const fileNodes = canvas.nodes.filter((n) => n.type === "file");
		assert.equal(fileNodes.length, 4);
		const fileNodeByPath = new Map(fileNodes.map((n) => [n.file, n]));
		const nodeA = fileNodeByPath.get("LearnHarness/原子笔记/点积方差增长.md")!;
		const nodeB = fileNodeByPath.get("LearnHarness/原子笔记/Softmax 饱和.md")!;
		const nodeC = fileNodeByPath.get("LearnHarness/原子笔记/缩放点积注意力.md")!;
		const nodeD = fileNodeByPath.get("LearnHarness/原子笔记/Transformer 稳定训练.md")!;
		assert.ok(nodeA && nodeB && nodeC && nodeD);
		assert.equal(nodeA.color, "1", "weak-point proposition gets red highlight");

		// Multi-premise confluence node (⟹)
		const impNodes = canvas.nodes.filter((n) => n.type === "text" && n.text === "⟹");
		assert.equal(impNodes.length, 1, "exactly one compact ⟹ confluence node for arg_multi");
		const imp = impNodes[0]!;
		assert.ok(imp.width <= 80 && imp.height <= 60, "confluence node must be compact");

		// Topology: A->imp, B->imp, imp->C, and direct C->D
		assert.ok(canvas.edges.some((e) => e.fromNode === nodeA.id && e.toNode === imp.id));
		assert.ok(canvas.edges.some((e) => e.fromNode === nodeB.id && e.toNode === imp.id));
		assert.ok(canvas.edges.some((e) => e.fromNode === imp.id && e.toNode === nodeC.id));
		assert.ok(canvas.edges.some((e) => e.fromNode === nodeC.id && e.toNode === nodeD.id));

		// Groups enclose their members
		const groups = canvas.nodes.filter((n): n is JsonCanvasGroupNode => n.type === "group");
		assert.equal(groups.length, 2);
		const mathGroup = groups.find((g) => g.label === "数学基础")!;
		const aiGroup = groups.find((g) => g.label === "深度学习")!;
		assert.ok(mathGroup && aiGroup);
		for (const member of [nodeA, nodeB]) {
			assert.ok(
				member.x >= mathGroup.x &&
					member.y >= mathGroup.y &&
					member.x + member.width <= mathGroup.x + mathGroup.width &&
					member.y + member.height <= mathGroup.y + mathGroup.height,
			);
		}
		for (const member of [nodeC, nodeD]) {
			assert.ok(
				member.x >= aiGroup.x &&
					member.y >= aiGroup.y &&
					member.x + member.width <= aiGroup.x + aiGroup.width &&
					member.y + member.height <= aiGroup.y + aiGroup.height,
			);
		}

		// Depth ordering within group: premise nodeC sits above conclusion nodeD
		assert.ok(nodeC.y < nodeD.y, "depth fallback places premise C above conclusion D");
	});

	it("projects existing LearnHarness positions to non-overlapping Canvas coordinates while preserving relative cluster placement", () => {
		// Tight nodes within math (-100, 0) & (-96, 2) and ai (+120, 0) & (+120, 40)
		const positions: Record<string, Position> = {
			n_a: { x: -100, y: 0 },
			n_b: { x: -96, y: 2 },
			arg_multi: { x: 10, y: 10 },
			n_c: { x: 120, y: 0 },
			n_d: { x: 120, y: 40 },
		};

		const canvas = renderObsidianTopicGraphCanvas({
			propositions: propsInput,
			chains,
			positions,
		});

		assertValidJsonCanvas(canvas);

		const fileNodes = canvas.nodes.filter((n) => n.type === "file");
		const nodeA = fileNodes.find((n) => n.file.endsWith("点积方差增长.md"))!;
		const nodeC = fileNodes.find((n) => n.file.endsWith("缩放点积注意力.md"))!;
		const nodeD = fileNodes.find((n) => n.file.endsWith("Transformer 稳定训练.md"))!;
		const mathGroup = canvas.nodes.find((n): n is JsonCanvasGroupNode => n.type === "group" && n.label === "数学基础")!;
		const aiGroup = canvas.nodes.find((n): n is JsonCanvasGroupNode => n.type === "group" && n.label === "深度学习")!;

		// Preserves relative geometry from positions: math on left, ai on right; C above D
		assert.ok(mathGroup.x + mathGroup.width < aiGroup.x, "math cluster stays left of ai cluster");
		assert.ok(nodeA.x < nodeC.x);
		assert.ok(nodeC.y < nodeD.y);
	});
});


describe("Slice 2: Tier-3 Teach & Paper local canvases + index/record/paper canvas wikilinks (Ticket 07)", () => {
	it("renders teach session local canvas combining PlanTree stages, statuses, atomic notes, and stage->proposition edges", () => {
		const tree: PlanTree = {
			version: 1,
			nodes: [
				{ id: "p1", title: "点积方差直觉", summary: "理解维度对内积尺度的影响" },
				{ id: "p2", title: "缩放因子推导", summary: "推导除以根号 d_k 的动机" },
				{ id: "p3", title: "多头注意力延伸" },
			],
			edges: [
				{ from: "p1", to: "p2" },
				{ from: "p2", to: "p3" },
			],
		};

		const nA = makeProp("n_a", "点积方差为 dk", "chat_t1");
		const nB = makeProp("n_b", "Softmax 大输入饱和", "chat_t1");
		const nC = makeProp("n_c", "缩放点积注意力", "chat_t1");

		const canvas = renderObsidianTeachCanvas({
			chatId: "chat_t1",
			title: "注意力缩放推导",
			tree,
			planStatuses: { current: "p2", visited: new Set(["p1"]) },
			planNodeByPropId: new Map([
				["n_a", "p1"],
				["n_c", "p2"],
			]),
			propositions: [
				{ node: nA, vaultFilePath: "LearnHarness/原子笔记/点积方差为 dk.md" },
				{ node: nB, vaultFilePath: "LearnHarness/原子笔记/Softmax 大输入饱和.md", hasWeakPoint: true },
				{ node: nC, vaultFilePath: "LearnHarness/原子笔记/缩放点积注意力.md" },
			],
			chains: [
				{
					id: "arg_t1",
					premises: ["n_a", "n_b"],
					conclusion: "n_c",
					provenance: [{ chatId: "chat_t1", messageId: "" }],
					createdAt: "2026-12-06T00:00:00.000Z",
				},
			],
		});

		assertValidJsonCanvas(canvas);

		const groups = canvas.nodes.filter((n): n is JsonCanvasGroupNode => n.type === "group");
		assert.ok(groups.some((g) => g.label?.includes("教学计划")));
		assert.ok(groups.some((g) => g.label?.includes("原子笔记")));

		const textNodes = canvas.nodes.filter((n) => n.type === "text");
		const p1Card = textNodes.find((n) => n.text.includes("点积方差直觉"))!;
		const p2Card = textNodes.find((n) => n.text.includes("缩放因子推导"))!;
		const p3Card = textNodes.find((n) => n.text.includes("多头注意力延伸"))!;
		assert.ok(p1Card && p2Card && p3Card);
		assert.ok(p1Card.text.includes("已学"));
		assert.ok(p2Card.text.includes("进行中"));
		assert.ok(p3Card.text.includes("待学"));
		assert.ok(canvas.edges.some((e) => e.fromNode === p1Card.id && e.toNode === p2Card.id));
		assert.ok(canvas.edges.some((e) => e.fromNode === p2Card.id && e.toNode === p3Card.id));

		const fileNodes = canvas.nodes.filter((n) => n.type === "file");
		assert.equal(fileNodes.length, 3);
		const fileA = fileNodes.find((n) => n.file.endsWith("点积方差为 dk.md"))!;
		const fileC = fileNodes.find((n) => n.file.endsWith("缩放点积注意力.md"))!;
		assert.ok(canvas.edges.some((e) => e.fromNode === p1Card.id && e.toNode === fileA.id));
		assert.ok(canvas.edges.some((e) => e.fromNode === p2Card.id && e.toNode === fileC.id));
		assert.ok(textNodes.some((n) => n.text === "⟹"), "multi-premise ⟹ confluence node must be present");

		// Tree-only teach session also renders cleanly without file nodes
		const treeOnly = renderObsidianTeachCanvas({
			chatId: "chat_t2",
			title: "空图谱教学会话",
			tree,
			propositions: [],
			chains: [],
		});
		assertValidJsonCanvas(treeOnly);
		assert.equal(treeOnly.nodes.filter((n) => n.type === "file").length, 0);
		assert.equal(treeOnly.nodes.filter((n) => n.type === "text").length, 3);
	});

	it("renders sectioned paper local canvas integrating reading-route stages and section-grouped atomic notes", () => {
		const nOv = makeProp("n_ov", "全注意力并行建模", "chat_p1");
		const nAttn1 = makeProp("n_attn1", "缩放点积公式", "chat_p1");
		const nAttn2 = makeProp("n_attn2", "多头子空间投影", "chat_p1");
		const nSyn = makeProp("n_syn", "常路径长全局依赖", "chat_p1");

		const canvas = renderObsidianPaperCanvas({
			chatId: "chat_p1",
			paperTitle: "Attention Is All You Need",
			stages: [
				{ id: "overview", title: "全篇鸟瞰", depth: 1, kind: "overview", status: "visited", hasMessages: true },
				{ id: "sec-intro", title: "1 Introduction", depth: 1, kind: "section", status: "visited", pageStart: 1, pageEnd: 2, hasMessages: true },
				{ id: "sec-attn", title: "3.2 Attention", depth: 2, kind: "section", status: "current", pageStart: 3, pageEnd: 4, hasMessages: true },
				{ id: "sec-train", title: "5 Training", depth: 1, kind: "section", status: "upcoming", pageStart: 7, pageEnd: 8, hasMessages: false },
				{ id: "synthesis", title: "收尾复盘", depth: 1, kind: "synthesis", status: "upcoming", hasMessages: true },
			],
			sectionIdByPropId: new Map([
				["n_ov", "overview"],
				["n_attn1", "sec-attn"],
				["n_attn2", "sec-attn"],
				["n_syn", "synthesis"],
			]),
			propositions: [
				{ node: nOv, vaultFilePath: "LearnHarness/原子笔记/全注意力并行建模.md" },
				{ node: nAttn1, vaultFilePath: "LearnHarness/原子笔记/缩放点积公式.md" },
				{ node: nAttn2, vaultFilePath: "LearnHarness/原子笔记/多头子空间投影.md", hasWeakPoint: true },
				{ node: nSyn, vaultFilePath: "LearnHarness/原子笔记/常路径长全局依赖.md" },
			],
			chains: [
				{
					id: "arg_paper_multi",
					premises: ["n_attn1", "n_attn2"],
					conclusion: "n_syn",
					provenance: [{ chatId: "chat_p1", messageId: "" }],
					createdAt: "2026-12-06T00:00:00.000Z",
				},
			],
		});

		assertValidJsonCanvas(canvas);

		const groups = canvas.nodes.filter((n): n is JsonCanvasGroupNode => n.type === "group");
		assert.ok(groups.some((g) => g.label?.includes("带读路线")));
		assert.ok(groups.some((g) => g.label?.includes("全篇鸟瞰")));
		assert.ok(groups.some((g) => g.label?.includes("3.2 Attention")));
		assert.ok(groups.some((g) => g.label?.includes("收尾复盘")));
		assert.ok(!groups.some((g) => g.label?.includes("5 Training")), "empty section without atomic notes gets no atomic group");

		assert.equal(canvas.nodes.filter((n) => n.type === "file").length, 4);
		assert.equal(canvas.nodes.filter((n) => n.type === "text" && n.text === "⟹").length, 1);

		const attnStage = canvas.nodes.find((n) => n.type === "text" && n.text.includes("3.2 Attention"))!;
		const attnGroup = groups.find((g) => g.label?.includes("3.2 Attention"))!;
		assert.ok(canvas.edges.some((e) => e.fromNode === attnStage.id && e.toNode === attnGroup.id));
	});

	it("mounts canvas wikilink entry points in 00-总览索引.md, _索引.md, learning records, and 00-论文总览.md", () => {
		const rootIdx = renderObsidianRootIndex({
			stats: {
				totalSessions: 1,
				teachCount: 1,
				practiceCount: 0,
				paperCount: 0,
				atomicNoteCount: 1,
				deepenedAtomicCount: 0,
				notesSourceCount: 0,
				weakPointCount: 0,
			},
			topFolders: [],
			weakPoints: [],
			coreAtomicNotes: [],
			recentSessions: [],
			canvasPath: "00-全库知识图谱.canvas",
		});
		assert.ok(rootIdx.managedBody.includes("[[00-全库知识图谱.canvas|全库知识图谱白板]]"));

		const folderIdxWithCanvas = renderObsidianFolderIndex({
			folderId: "f-1",
			folderName: "数学",
			folderPath: "数学",
			subfolders: [],
			sessions: [],
			atomicNotes: [],
			weakPoints: [],
			canvasPath: "数学/_知识图谱.canvas",
		});
		assert.ok(folderIdxWithCanvas.managedBody.includes("[[数学/_知识图谱.canvas|本专题知识图谱白板]]"));

		const folderIdxNoCanvas = renderObsidianFolderIndex({
			folderId: "f-2",
			folderName: "空笔记",
			folderPath: "空笔记",
			subfolders: [],
			sessions: [],
			atomicNotes: [],
			weakPoints: [],
		});
		assert.ok(!folderIdxNoCanvas.managedBody.includes("_知识图谱.canvas"));

		const teachChat: ChatRecord = {
			id: "c_teach",
			kind: "teach",
			title: "梯度下降",
			createdAt: "2026-12-06T00:00:00.000Z",
			updatedAt: "2026-12-06T00:00:00.000Z",
			messages: [],
		};
		const rec = renderObsidianLearningRecord(teachChat, {
			folderPath: "数学",
			canvasPath: "数学/梯度下降-知识图谱.canvas",
		});
		assert.ok(rec.markdown.includes("[[数学/梯度下降-知识图谱.canvas|本会话知识图谱白板]]"));
		assert.ok(
			rec.markdown.indexOf("[[数学/梯度下降-知识图谱.canvas|本会话知识图谱白板]]") <
				rec.markdown.indexOf("## 学习记录"),
			"canvas entry link must appear at top of learning record",
		);

		const paperChat: ChatRecord = {
			id: "c_paper",
			kind: "paper",
			title: "Attention",
			createdAt: "2026-12-06T00:00:00.000Z",
			updatedAt: "2026-12-06T00:00:00.000Z",
			messages: [],
			paper: {
				source: { kind: "mineru-cache", cacheKey: "k1", label: "attn.pdf" },
				status: "ready",
				sectionMode: "threads",
				outline: { version: 1, sections: [{ id: "sec-1", title: "1 Intro", depth: 1, source: "body" }] },
				sections: {
					overview: { sectionId: "overview", messages: [], updatedAt: "2026-12-06T00:00:00.000Z" },
					"sec-1": { sectionId: "sec-1", messages: [], updatedAt: "2026-12-06T00:00:00.000Z" },
					synthesis: { sectionId: "synthesis", messages: [], updatedAt: "2026-12-06T00:00:00.000Z" },
				},
			},
		};
		const bundle = renderSectionedPaperBundle({
			chat: paperChat,
			title: "Attention",
			folderPath: "AI",
			paperDirRel: "AI/Attention",
			overviewRelPath: "AI/Attention/00-论文总览.md",
			bilingualRelPath: null,
			sectionRelPaths: new Map(),
			paragraphs: [],
			translations: {},
			bilingual: false,
			canvasPath: "AI/Attention/00-论文知识图谱.canvas",
		});
		assert.ok(bundle.overview.markdown.includes("[[AI/Attention/00-论文知识图谱.canvas|本论文知识图谱白板]]"));
	});
});

import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import { createExtractionPipeline, transcriptView } from "../src/agent/subagents/extraction.ts";
import type { ChatRecord } from "../src/core/contracts/chat.ts";
import {
	PAPER_OVERVIEW_SECTION_ID,
	PAPER_SYNTHESIS_SECTION_ID,
} from "../src/core/contracts/chat.ts";
import type { CoverageEntry, GraphChain, GraphNode, NotesSource, SessionCheckpoint } from "../src/core/contracts/graph.ts";
import { coverageOfRecord, extractionMessagesForRecord } from "../src/core/coverage.ts";
import { getGraph } from "../src/core/graph.ts";
import { newAnswerResult, newUserMessage, type LhMessage } from "../src/core/native-messages.ts";
import type { ChatStore, GraphStore } from "../src/core/ports.ts";
import { triggerExtraction } from "../src/server/turn-service.ts";
import { deleteChatSession, sessionCoverage } from "../src/server/chats.ts";
import { chatStore as realChatStore } from "../src/store/chats.ts";
import { GET as getChatRoute } from "../app/api/chats/[id]/route.ts";

function user(id: string, text: string): LhMessage {
	return { ...newUserMessage(text), id };
}

function teacher(id: string, text: string): LhMessage {
	return {
		id,
		role: "assistant",
		content: [{ type: "text", text }],
	} as unknown as LhMessage;
}

function toolRes(id: string, callId: string, name: string, details: unknown): LhMessage {
	return { ...newAnswerResult(callId, name, details), id } as LhMessage;
}

function sectionedPaperRecord(over: Partial<ChatRecord> = {}): ChatRecord {
	const now = "2026-12-06T00:00:00.000Z";
	return {
		id: "chat_paper_sec_1",
		title: "Attention Is All You Need",
		kind: "paper",
		createdAt: now,
		updatedAt: now,
		messages: [],
		paper: {
			source: { kind: "mineru-cache", cacheKey: "k1", label: "attention.pdf" },
			status: "ready",
			sectionMode: "threads",
			activeSectionId: PAPER_OVERVIEW_SECTION_ID,
			outline: {
				version: 1,
				sections: [
					{ id: "sec-intro", title: "1 Introduction", depth: 1, source: "body" },
					{ id: "sec-method", title: "2 Model Architecture", depth: 1, source: "body" },
					{ id: "sec-attn", title: "2.1 Attention", depth: 2, parentId: "sec-method", source: "body" },
					{ id: "sec-empty", title: "3 Experiments", depth: 1, source: "body" },
					{ id: "app-proof", title: "A Proof", depth: 1, source: "appendix" },
				],
			},
			sections: {
				[PAPER_OVERVIEW_SECTION_ID]: {
					sectionId: PAPER_OVERVIEW_SECTION_ID,
					updatedAt: now,
					messages: [
						user("u_ov", "开始导读"),
						teacher("t_ov", "这篇论文提出了完全基于注意力机制的 Transformer 架构。"),
					],
				},
				"sec-intro": {
					sectionId: "sec-intro",
					updatedAt: now,
					messages: [
						teacher("t_intro", "传统序列模型依赖循环结构，难以并行训练。"),
						toolRes("r_intro", "c1", "paper_check", { ok: true }),
					],
				},
				"sec-attn": {
					sectionId: "sec-attn",
					updatedAt: now,
					messages: [
						teacher("t_attn", "缩放点积注意力通过除以根号 dk 来稳定梯度。"),
					],
				},
				"sec-empty": {
					sectionId: "sec-empty",
					updatedAt: now,
					messages: [],
				},
				"app-proof": {
					sectionId: "app-proof",
					updatedAt: now,
					messages: [
						teacher("t_app", "附录 A 给出了多头注意力方差界的完整推导。"),
					],
				},
				[PAPER_SYNTHESIS_SECTION_ID]: {
					sectionId: PAPER_SYNTHESIS_SECTION_ID,
					updatedAt: now,
					messages: [
						teacher("t_syn", "总结来看，自注意力以常数路径长度取代了循环依赖。"),
					],
				},
			},
		},
		...over,
	};
}

describe("coverageOfRecord — sectioned paper sessions", () => {
	it("scans non-empty sections in reading order (overview -> body/appendix leaves -> synthesis), skipping empty & non-teacher messages", () => {
		const record = sectionedPaperRecord();
		const cov = coverageOfRecord(record, [], record.id);

		const visible = cov.slots.filter((s) => s.tokens > 0);
		assert.deepEqual(
			visible.map((s) => ({ id: s.message.id, sectionId: s.sectionId })),
			[
				{ id: "t_ov", sectionId: PAPER_OVERVIEW_SECTION_ID },
				{ id: "t_intro", sectionId: "sec-intro" },
				{ id: "t_attn", sectionId: "sec-attn" },
				{ id: "t_app", sectionId: "app-proof" },
				{ id: "t_syn", sectionId: PAPER_SYNTHESIS_SECTION_ID },
			],
		);
		assert.equal(cov.uncoveredCount, 5);
		assert.equal(cov.coveredCount, 0);
		assert.ok(cov.uncoveredTokens > 0);
		assert.equal(cov.coveredTokens, 0);

		// Mark first two teacher messages as covered
		const entries: CoverageEntry[] = visible.slice(0, 2).map((s) => ({
			chatId: record.id,
			fp: s.fp,
			tokens: s.tokens,
			foldedAt: "2026-12-06T00:01:00.000Z",
		}));
		const partial = coverageOfRecord(record, entries, record.id);
		assert.equal(partial.coveredCount, 2);
		assert.equal(partial.uncoveredCount, 3);
		assert.equal(partial.coveredTokens + partial.uncoveredTokens, cov.uncoveredTokens);
	});

	it("preserves legacy single-stream paper sessions without sectionMode", () => {
		const now = "2026-12-06T00:00:00.000Z";
		const legacy: ChatRecord = {
			id: "chat_paper_legacy",
			title: "Legacy Paper",
			kind: "paper",
			createdAt: now,
			updatedAt: now,
			messages: [
				user("u1", "讲一下"),
				teacher("t1", "这是单流论文精读的教师讲解。"),
			],
			paper: {
				source: { kind: "mineru-cache", cacheKey: "k2" },
				status: "ready",
			},
		};
		const cov = coverageOfRecord(legacy, [], legacy.id);
		const visible = cov.slots.filter((s) => s.tokens > 0);
		assert.equal(visible.length, 1);
		assert.equal(visible[0]!.message.id, "t1");
		assert.equal(visible[0]!.sectionId, undefined);
		assert.equal(cov.uncoveredCount, 1);
	});

	it("excludes archived paper sections from extractionMessagesForRecord, coverageOfRecord, and transcriptView", () => {
		const record = sectionedPaperRecord();
		record.paper!.sections!["sec-arch"] = {
			sectionId: "sec-arch",
			title: "Archived Section",
			archived: true,
			updatedAt: "2026-12-06T00:00:00.000Z",
			messages: [
				user("ua", "旧版问题"),
				teacher("ta", "这是已归档小节里的旧讲解，不应当被纳入覆盖率统计或知识图谱提取。"),
			],
		};

		const extractedIds = extractionMessagesForRecord(record).map((m) => m.message.id);
		assert.equal(extractedIds.includes("ta"), false, "archived section messages must be skipped");

		const cov = coverageOfRecord(record, [], record.id);
		assert.equal(cov.slots.some((s) => s.sectionId === "sec-arch" || s.message.id === "ta"), false);

		const tv = transcriptView(record);
		assert.equal(tv.includes("TEACHER [ta]"), false);
	});
});

function fauxEngine(steps: FauxResponseStep[]): PiEngine {
	const faux = createFauxCore({});
	faux.setResponses(steps);
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

function memoryChatStore(initial: ChatRecord[]): ChatStore {
	const records = new Map(initial.map((r) => [r.id, structuredClone(r)]));
	const store: Partial<ChatStore> = {
		getChat: (id) => records.get(id) ?? null,
		saveMessages: (id, messages) => {
			const r = records.get(id);
			if (r) r.messages = [...messages];
		},
		appendExtractionUsage: (id, usage) => {
			const r = records.get(id);
			if (!r) return;
			r.extractions ??= [];
			r.extractions.push(usage);
		},
	};
	return store as ChatStore;
}

function memoryGraphStore(): GraphStore {
	const nodes: GraphNode[] = [];
	const chains: GraphChain[] = [];
	const checkpoints: SessionCheckpoint[] = [];
	const coverage: CoverageEntry[] = [];
	const sources = new Map<string, NotesSource>();
	let positions: Record<string, { x: number; y: number }> = {};
	const store: Partial<GraphStore> = {
		appendNode: (n) => void nodes.push(n),
		readNodes: () => nodes.map((n) => ({ ...n, aliases: [...n.aliases], provenance: n.provenance.map((p) => ({ ...p })) })),
		appendChain: (c) => void chains.push(c),
		readChains: () => chains.map((c) => ({ ...c, premises: [...c.premises], provenance: c.provenance.map((p) => ({ ...p })) })),
		appendCheckpoint: (c) => void checkpoints.push(c),
		readCheckpoints: () => checkpoints.map((c) => ({ ...c })),
		appendCoverage: (e) => void coverage.push({ ...e }),
		readCoverage: () => coverage.map((e) => ({ ...e })),
		upsertSource: (s) => void sources.set(s.id, { ...s }),
		readSources: () => [...sources.values()],
		appendSourceUsage: () => {},
		readPositions: () => ({ ...positions }),
		writePositions: (p) => {
			positions = { ...p };
		},
		rewriteLedgers: (next) => {
			if (next.chains) {
				chains.length = 0;
				chains.push(...next.chains);
			}
			if (next.nodes) {
				nodes.length = 0;
				nodes.push(...next.nodes);
			}
		},
	};
	return store as GraphStore;
}

describe("createExtractionPipeline — sectioned paper sessions & provenance", () => {
	it("transcriptView renders teacher prose across non-empty sections in reading order", () => {
		const record = sectionedPaperRecord();
		const view = transcriptView(record);
		assert.ok(view.includes("TEACHER [t_ov]"));
		assert.ok(view.includes("TEACHER [t_intro]"));
		assert.ok(view.includes("TEACHER [t_attn]"));
		assert.ok(view.includes("TEACHER [t_app]"));
		assert.ok(view.includes("TEACHER [t_syn]"));
		assert.ok(!view.includes("开始导读"));
		assert.ok(view.indexOf("TEACHER [t_ov]") < view.indexOf("TEACHER [t_intro]"));
		assert.ok(view.indexOf("TEACHER [t_intro]") < view.indexOf("TEACHER [t_attn]"));
		assert.ok(view.indexOf("TEACHER [t_attn]") < view.indexOf("TEACHER [t_app]"));
		assert.ok(view.indexOf("TEACHER [t_app]") < view.indexOf("TEACHER [t_syn]"));
	});

	it("extracts sectioned paper prose, records sectionId in ProvenancePoint, dedupes incrementally, and links to existing nodes", async () => {
		const now = "2026-12-06T00:00:00.000Z";
		const teachRecord: ChatRecord = {
			id: "chat_teach_1",
			title: "Attention Basics",
			kind: "teach",
			createdAt: now,
			updatedAt: now,
			messages: [
				teacher("t_teach_1", "缩放点积注意力通过除以根号 dk 来稳定梯度。"),
			],
		};
		const paperRecord = sectionedPaperRecord();
		const chatStore = memoryChatStore([teachRecord, paperRecord]);
		const graphStore = memoryGraphStore();

		// 1. Seed graph with teach session proposition
		const seedPipeline = createExtractionPipeline({
			chatStore,
			graphStore,
			extractor: fauxEngine([
				() =>
					fauxAssistantMessage(
						fauxToolCall("submit_findings", {
							propositions: [
								{
									id: "p1",
									name: "Scaled Dot-Product Attention",
									statement: "Scaling dot products by 1/sqrt(d_k) stabilizes gradients.",
									aliases: [],
									messageId: "t_teach_1",
								},
							],
							chains: [],
						}),
					),
			]),
			auditor: fauxEngine([
				() => fauxAssistantMessage(fauxToolCall("submit_review", { links: [] })),
			]),
		});
		await seedPipeline.runExtraction(teachRecord.id);
		const seededNodeId = getGraph(graphStore).nodes[0]!.id;

		// 2. Extract sectioned paper session, linking p2 to seededNodeId and creating p1 + chain
		const paperPipeline = createExtractionPipeline({
			chatStore,
			graphStore,
			extractor: fauxEngine([
				() =>
					fauxAssistantMessage(
						fauxToolCall("submit_findings", {
							propositions: [
								{
									id: "p1",
									name: "Transformer Architecture",
									statement: "Transformer relies purely on attention without recurrence.",
									aliases: [],
									messageId: "t_ov",
								},
								{
									id: "p2",
									name: "Scaled Dot-Product Attention",
									statement: "Scaled dot-product attention divides by sqrt(d_k) to stabilize gradients.",
									aliases: [],
									messageId: "t_attn",
								},
							],
							chains: [{ premises: ["p2"], conclusion: "p1" }],
						}),
					),
			]),
			auditor: fauxEngine([
				() =>
					fauxAssistantMessage(
						fauxToolCall("submit_review", {
							links: [{ id: "p2", linkTo: seededNodeId }],
						}),
					),
			]),
		});

		const stats1 = await paperPipeline.runExtraction(paperRecord.id);
		assert.equal(stats1.nodes, 1); // p1 created, p2 linked to seededNodeId
		assert.equal(stats1.chains, 1);

		const graph = getGraph(graphStore);
		const transformerNode = graph.nodes.find((n) => n.name === "Transformer Architecture");
		const attnNode = graph.nodes.find((n) => n.id === seededNodeId);
		assert.ok(transformerNode);
		assert.ok(attnNode);
		assert.deepEqual(transformerNode.provenance, [
			{ chatId: paperRecord.id, messageId: "t_ov", sectionId: PAPER_OVERVIEW_SECTION_ID },
		]);
		assert.ok(
			attnNode.provenance.some(
				(pt) => pt.chatId === paperRecord.id && pt.messageId === "t_attn" && pt.sectionId === "sec-attn",
			),
		);
		assert.ok(
			attnNode.provenance.some(
				(pt) => pt.chatId === teachRecord.id && pt.messageId === "t_teach_1" && pt.sectionId === undefined,
			),
		);

		// 3. Re-running with no new messages is a no-op
		const stats2 = await paperPipeline.runExtraction(paperRecord.id);
		assert.deepEqual(stats2, { nodes: 0, chains: 0 });
	});

	it("excludes practice sessions from writing to the knowledge graph", async () => {
		const now = "2026-12-06T00:00:00.000Z";
		const practiceRecord: ChatRecord = {
			id: "chat_practice_1",
			title: "Practice",
			kind: "practice",
			createdAt: now,
			updatedAt: now,
			messages: [teacher("t_p1", "这是一道练习题的讲解。")],
		};
		const chatStore = memoryChatStore([practiceRecord]);
		const graphStore = memoryGraphStore();
		const pipeline = createExtractionPipeline({
			chatStore,
			graphStore,
			extractor: fauxEngine([]),
			auditor: fauxEngine([]),
		});
		const stats = await pipeline.runExtraction(practiceRecord.id);
		assert.deepEqual(stats, { nodes: 0, chains: 0 });
		assert.equal(getGraph(graphStore).nodes.length, 0);
	});

	it("batches sectioned paper prose by token budget with per-batch atomic checkpoints and supports legacy single-stream paper", async () => {
		const record = sectionedPaperRecord();
		const legacy: ChatRecord = {
			id: "chat_paper_legacy_run",
			title: "Legacy Paper Run",
			kind: "paper",
			createdAt: "2026-12-06T00:00:00.000Z",
			updatedAt: "2026-12-06T00:00:00.000Z",
			messages: [teacher("t_leg_1", "单流论文精读讲解内容。")],
			paper: { source: { kind: "mineru-cache", cacheKey: "k_leg" }, status: "ready" },
		};
		const chatStore = memoryChatStore([record, legacy]);
		const graphStore = memoryGraphStore();
		const pipeline = createExtractionPipeline({
			chatStore,
			graphStore,
			getChunkTokens: () => 25, // forces multiple batches across sections
			extractor: fauxEngine([
				() =>
					fauxAssistantMessage(
						fauxToolCall("submit_findings", {
							propositions: [
								{ id: "p1", name: "B1", statement: "Batch 1 claim.", aliases: [], messageId: "t_ov" },
							],
							chains: [],
						}),
					),
				// Batch 2 fails — no more responses queued for batch 2's retry
				() => fauxAssistantMessage("not a tool call"),
			]),
			auditor: fauxEngine([
				() => fauxAssistantMessage(fauxToolCall("submit_review", { links: [] })),
			]),
		});

		const partial = await pipeline.runExtraction(record.id);
		assert.equal(partial.nodes, 1);
		const covAfter = coverageOfRecord(record, graphStore.readCoverage(), record.id);
		assert.ok(covAfter.coveredCount >= 1);
		assert.ok(covAfter.uncoveredCount >= 1);

		// Legacy single-stream paper still works cleanly
		const legacyPipeline = createExtractionPipeline({
			chatStore,
			graphStore,
			extractor: fauxEngine([
				() =>
					fauxAssistantMessage(
						fauxToolCall("submit_findings", {
							propositions: [
								{ id: "p1", name: "Legacy Claim", statement: "Legacy paper claim.", aliases: [], messageId: "t_leg_1" },
							],
							chains: [],
						}),
					),
			]),
			auditor: fauxEngine([
				() => fauxAssistantMessage(fauxToolCall("submit_review", { links: [] })),
			]),
		});
		const legStats = await legacyPipeline.runExtraction(legacy.id);
		assert.equal(legStats.nodes, 1);
	});
});

describe("triggerExtraction & sessionCoverage — sectioned paper sessions", () => {
	const createdRealChats: string[] = [];
	after(() => {
		for (const id of createdRealChats) {
			try {
				deleteChatSession(id, "delete-nodes");
			} catch {
				// ignore
			}
		}
	});

	it("triggerExtraction fires when sectioned paper uncovered tokens >= chunkTokens and skips practice", () => {
		const record = sectionedPaperRecord();
		const practice: ChatRecord = {
			id: "chat_practice_trig",
			title: "Practice",
			kind: "practice",
			createdAt: "2026-12-06T00:00:00.000Z",
			updatedAt: "2026-12-06T00:00:00.000Z",
			messages: [teacher("t_p", "A".repeat(400))],
		};
		const chatStore = memoryChatStore([record, practice]);
		const graphStore = memoryGraphStore();
		const triggered: string[] = [];
		const fakePipeline = {
			runExtraction: async (id: string) => {
				triggered.push(id);
				return { nodes: 0, chains: 0 };
			},
			importNotes: async () => ({ nodes: 0, chains: 0 }),
		};

		// Too high threshold -> does not trigger
		triggerExtraction({ chatStore, graphStore }, fakePipeline, record.id, 99999, { allowInTest: true });
		assert.deepEqual(triggered, []);

		// Threshold met across sections -> triggers
		triggerExtraction({ chatStore, graphStore }, fakePipeline, record.id, 10, { allowInTest: true });
		assert.deepEqual(triggered, [record.id]);

		// Practice never triggers
		triggerExtraction({ chatStore, graphStore }, fakePipeline, practice.id, 10, { allowInTest: true });
		assert.deepEqual(triggered, [record.id]);
	});

	it("sessionCoverage & GET /api/chats/[id]?view=coverage report accurate counts and tokens for sectioned paper sessions", async () => {
		const created = realChatStore.createChat("Sectioned Paper Coverage", "paper");
		createdRealChats.push(created.id);
		const secRecord = sectionedPaperRecord({ id: created.id });
		realChatStore.savePaperState(created.id, secRecord.paper!);

		const cov = sessionCoverage(created.id);
		assert.ok(cov);
		assert.equal(cov.coveredCount, 0);
		assert.equal(cov.uncoveredCount, 5);
		assert.ok(cov.uncoveredTokens > 0);
		assert.equal(cov.coveredTokens, 0);
		assert.equal(cov.running, false);
		assert.equal(cov.lastFoldedAt, null);

		const res = await getChatRoute(new Request(`http://localhost/api/chats/${created.id}?view=coverage`), {
			params: Promise.resolve({ id: created.id }),
		});
		assert.equal(res.status, 200);
		const body = (await res.json()) as { coverage?: typeof cov };
		assert.deepEqual(body.coverage, cov);
	});
});

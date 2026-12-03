/**
 * Paper section-threads lifecycle & non-blocking switch backend tests (Ticket 03).
 * Covers:
 * - Sequential "paper-continue" pacing (overview -> 1st leaf -> next unread leaf -> synthesis) + early synthesis jump
 * - runningSectionId in turn-runs / GET /api/chats/:id / SSE / 409 single-active-generation guard
 * - "paper-reread" append & "reset-section" lifecycle (refusing running/archived, preserving total turns/cost)
 * - paper_set_outline lossless reconciliation & read-only archived section rejection
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import {
	createAssistantMessageEventStream,
	createFauxCore,
	createProvider,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type FauxResponseStep,
} from "@earendil-works/pi-ai";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-paper-lifecycle-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const { PATHS } = await import("../config.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { piModels } = await import("../src/agent/models.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { POST: postChats } = await import("../app/api/chats/route.ts");
const { GET: getChatRoute } = await import("../app/api/chats/[id]/route.ts");
const { GET: getStreamRoute } = await import("../app/api/chats/[id]/stream/route.ts");
const { PATCH: patchPaperRoute, POST: postPaperRoute } = await import("../app/api/chats/[id]/paper/route.ts");

function seedFakeMineruCache(sha = "c".repeat(64), tier = "standard" as const) {
	const cacheKey = `${sha}_${tier}`;
	const cacheDir = path.join(PATHS.mineruCache, cacheKey);
	fs.mkdirSync(cacheDir, { recursive: true });
	const sourcePdf = path.join(TMP_DATA, "lifecycle-paper.pdf");
	fs.writeFileSync(sourcePdf, "%PDF-1.4\n%fake\n");

	const page1Md = [
		"# Lifecycle Paper",
		"",
		"## Abstract",
		"",
		"Abstract content.",
		"",
		"## 1 Method",
		"",
		"### 1.1 Encoder",
		"",
		"Encoder details.",
		"",
		"### 1.2 Decoder",
		"",
		"Decoder details.",
	].join("\n");

	fs.writeFileSync(path.join(cacheDir, "markdown.md"), page1Md, "utf8");
	fs.writeFileSync(
		path.join(cacheDir, "pages.json"),
		JSON.stringify({
			pageCount: 1,
			pages: [{ page: 1, markdown: page1Md, images: [] }],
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
			pageCount: 1,
			sourcePaths: [sourcePdf],
			imageFiles: [],
			createdAt: now,
			updatedAt: now,
		}),
		"utf8",
	);
	return { cacheKey };
}

function registerFauxProvider(id: string) {
	const core = createFauxCore({});
	const model = { ...core.getModel(), provider: id, id: "faux-section-model" };
	piModels().setProvider(
		createProvider({
			id,
			models: [model],
			auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } },
			api: {
				stream: (m, ctx, opts) => core.streamSimple(m, ctx, opts),
				streamSimple: (m, ctx, opts) => core.streamSimple(m, ctx, opts),
			},
		}),
	);
	return { core, modelId: model.id, unregister: () => piModels().deleteProvider(id) };
}

async function drainTurn(chatId: string): Promise<void> {
	const handle = runningTurn(chatId);
	if (handle) await new Response(handle.subscribe()).text();
}

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

describe("Paper section-threads lifecycle (Ticket 03)", () => {
	it("advances sequentially via paper-continue (overview -> 1st leaf -> next unread leaf -> synthesis) and supports early synthesis", async () => {
		const { cacheKey } = seedFakeMineruCache();
		const providerId = `faux-seq-${Date.now()}`;
		const { core, modelId, unregister } = registerFauxProvider(providerId);
		try {
			const createRes = await postChats(
				new Request("http://localhost/api/chats", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						title: "Sequential Paper",
						kind: "paper",
						paper: { kind: "mineru-cache", cacheKey },
					}),
				}),
			);
			assert.equal(createRes.status, 200);
			const { id } = (await createRes.json()) as { id: string };
			chatStore.saveSettings(id, { model: { provider: providerId, id: modelId } });

			// 1. Overview turn sets outline
			core.setResponses([
				fauxAssistantMessage([
					fauxToolCall("paper_set_outline", {
						sections: [
							{ id: "abstract", title: "Abstract", depth: 1, pageStart: 1, pageEnd: 1 },
							{ id: "method", title: "1 Method", depth: 1, pageStart: 1, pageEnd: 1 },
							{ id: "method-encoder", title: "1.1 Encoder", depth: 2, parentId: "method", pageStart: 1, pageEnd: 1 },
							{ id: "method-decoder", title: "1.2 Decoder", depth: 2, parentId: "method", pageStart: 1, pageEnd: 1 },
						],
					}),
				]),
				fauxAssistantMessage([fauxText("全篇鸟瞰已就绪，请确认背景。")]),
			]);

			const ovRes = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, input: { type: "text", text: "开始精读" } }),
				}),
			);
			assert.equal(ovRes.status, 200);
			await ovRes.text();
			await drainTurn(id);

			// 2. paper-continue from overview -> automatically switches to "abstract"
			core.setResponses([
				fauxAssistantMessage([fauxText("Abstract 精读讲解")]),
			]);
			const c1 = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, input: { type: "paper-continue" } }),
				}),
			);
			assert.equal(c1.status, 200);
			await c1.text();
			await drainTurn(id);

			let chat = chatStore.getChat(id)!;
			assert.equal(chat.paper?.activeSectionId, "abstract");
			assert.ok((chat.paper?.sections?.abstract?.messages.length ?? 0) >= 2);
			assert.equal(chat.paper?.sections?.["method-encoder"]?.messages.length, 0);

			// 3. paper-continue from abstract -> skips parent "method", goes to "method-encoder"
			core.setResponses([
				fauxAssistantMessage([fauxText("1.1 Encoder 精读讲解")]),
			]);
			const c2 = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, input: { type: "paper-continue" } }),
				}),
			);
			assert.equal(c2.status, 200);
			await c2.text();
			await drainTurn(id);

			chat = chatStore.getChat(id)!;
			assert.equal(chat.paper?.activeSectionId, "method-encoder");
			assert.ok((chat.paper?.sections?.["method-encoder"]?.messages.length ?? 0) >= 2);

			// 4. paper-continue from method-encoder -> "method-decoder"
			core.setResponses([
				fauxAssistantMessage([fauxText("1.2 Decoder 精读讲解")]),
			]);
			const c3 = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, input: { type: "paper-continue" } }),
				}),
			);
			assert.equal(c3.status, 200);
			await c3.text();
			await drainTurn(id);

			chat = chatStore.getChat(id)!;
			assert.equal(chat.paper?.activeSectionId, "method-decoder");
			assert.ok((chat.paper?.sections?.["method-decoder"]?.messages.length ?? 0) >= 2);

			// 5. paper-continue after all body leaves are read -> automatically enters "synthesis"
			core.setResponses([
				fauxAssistantMessage([fauxText("收尾复盘：核心逻辑链总结")]),
			]);
			const c4 = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, input: { type: "paper-continue" } }),
				}),
			);
			assert.equal(c4.status, 200);
			await c4.text();
			await drainTurn(id);

			chat = chatStore.getChat(id)!;
			assert.equal(chat.paper?.activeSectionId, "synthesis");
			assert.ok((chat.paper?.sections?.synthesis?.messages.length ?? 0) >= 2);

			// 6. paper-continue when synthesis is already populated -> 400
			const c5 = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, input: { type: "paper-continue" } }),
				}),
			);
			assert.equal(c5.status, 400);

			// 7. Early manual jump to synthesis before reading body sections
			const earlyCreate = await postChats(
				new Request("http://localhost/api/chats", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						title: "Early Synthesis Paper",
						kind: "paper",
						paper: { kind: "mineru-cache", cacheKey },
					}),
				}),
			);
			const { id: earlyId } = (await earlyCreate.json()) as { id: string };
			chatStore.saveSettings(earlyId, { model: { provider: providerId, id: modelId } });
			core.setResponses([
				fauxAssistantMessage([
					fauxToolCall("paper_set_outline", {
						sections: [
							{ id: "abstract", title: "Abstract", depth: 1, pageStart: 1, pageEnd: 1 },
						],
					}),
				]),
				fauxAssistantMessage([fauxText("鸟瞰完成")]),
			]);
			const earlyOv = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: earlyId, input: { type: "text", text: "开始" } }),
				}),
			);
			assert.equal(earlyOv.status, 200);
			await earlyOv.text();
			await drainTurn(earlyId);

			core.setResponses([fauxAssistantMessage([fauxText("提前生成的收尾复盘（含未读提示）")])]);
			const earlySyn = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						chatId: earlyId,
						sectionId: "synthesis",
						input: { type: "paper-jump", sectionId: "synthesis" },
					}),
				}),
			);
			assert.equal(earlySyn.status, 200);
			await earlySyn.text();
			await drainTurn(earlyId);
			const earlySaved = chatStore.getChat(earlyId)!;
			assert.ok((earlySaved.paper?.sections?.synthesis?.messages.length ?? 0) >= 2);
			assert.equal(earlySaved.paper?.sections?.abstract?.messages.length, 0);
		} finally {
			unregister();
		}
	});

	it("exposes runningSectionId in GET/SSE/409, allows non-blocking section switch, and blocks concurrent section generation with 409", async () => {
		const { cacheKey } = seedFakeMineruCache();
		const providerId = `faux-conc-${Date.now()}`;
		const core = createFauxCore({});
		const model = { ...core.getModel(), provider: providerId, id: "faux-conc-model" };

		let releaseSlowTurn: () => void = () => {};
		let enteredSlowTurn!: () => void;
		const slowTurnStarted = new Promise<void>((r) => { enteredSlowTurn = r; });
		let slowMode = false;

		piModels().setProvider(
			createProvider({
				id: providerId,
				models: [model],
				auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } },
				api: {
					stream: (m, ctx, opts) => core.streamSimple(m, ctx, opts),
					streamSimple: (m, ctx, opts) => {
						const inner = core.streamSimple(m, ctx, opts);
						if (!slowMode) return inner;
						const delayed = createAssistantMessageEventStream();
						void (async () => {
							enteredSlowTurn();
							await new Promise<void>((resolve) => { releaseSlowTurn = resolve; });
							for await (const ev of inner) delayed.push(ev);
						})();
						return delayed;
					},
				},
			}),
		);
		const unregister = () => piModels().deleteProvider(providerId);

		try {
			const createRes = await postChats(
				new Request("http://localhost/api/chats", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						title: "Concurrent Guard Paper",
						kind: "paper",
						paper: { kind: "mineru-cache", cacheKey },
					}),
				}),
			);
			const { id } = (await createRes.json()) as { id: string };
			chatStore.saveSettings(id, { model: { provider: providerId, id: model.id } });

			core.setResponses([
				fauxAssistantMessage([
					fauxToolCall("paper_set_outline", {
						sections: [
							{ id: "abstract", title: "Abstract", depth: 1, pageStart: 1, pageEnd: 1 },
							{ id: "method-encoder", title: "1.1 Encoder", depth: 2, pageStart: 1, pageEnd: 1 },
						],
					}),
				]),
				fauxAssistantMessage([fauxText("鸟瞰完成")]),
			]);
			const ovRes = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, input: { type: "text", text: "开始" } }),
				}),
			);
			assert.equal(ovRes.status, 200);
			await ovRes.text();
			await drainTurn(id);

			// Start slow turn in "abstract"
			slowMode = true;
			core.setResponses([fauxAssistantMessage([fauxText("Abstract 正在流式生成的内容")])]);
			const absRes = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						chatId: id,
						sectionId: "abstract",
						input: { type: "paper-jump", sectionId: "abstract" },
					}),
				}),
			);
			assert.equal(absRes.status, 200);
			const absAck = (await absRes.json()) as { ok: boolean; sectionId?: string };
			assert.equal(absAck.sectionId, "abstract");

			await slowTurnStarted;

			// 1. GET /api/chats/:id reports turnInFlight + runningSectionId
			const midGet = await getChatRoute(
				new Request(`http://localhost/api/chats/${id}`),
				{ params: Promise.resolve({ id }) },
			);
			const midPayload = (await midGet.json()) as { turnInFlight: boolean; runningSectionId?: string | null };
			assert.equal(midPayload.turnInFlight, true);
			assert.equal(midPayload.runningSectionId, "abstract");

			// 2. Non-blocking switch to "method-encoder" via PATCH succeeds
			const patchRes = await patchPaperRoute(
				new Request(`http://localhost/api/chats/${id}/paper`, {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ activeSectionId: "method-encoder" }),
				}),
				{ params: Promise.resolve({ id }) },
			);
			assert.equal(patchRes.status, 200);

			// 3. Attempting to start a second turn in "method-encoder" returns 409 with runningSectionId
			const conflictRes = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						chatId: id,
						sectionId: "method-encoder",
						input: { type: "paper-jump", sectionId: "method-encoder" },
					}),
				}),
			);
			assert.equal(conflictRes.status, 409);
			const conflictBody = (await conflictRes.json()) as { error: string; runningSectionId?: string };
			assert.equal(conflictBody.runningSectionId, "abstract");

			// 4. Stream carries turn-meta with runningSectionId and completes after release
			const streamRes = await getStreamRoute(
				new Request(`http://localhost/api/chats/${id}/stream`),
				{ params: Promise.resolve({ id }) },
			);
			assert.equal(streamRes.status, 200);
			releaseSlowTurn();
			const sseText = await streamRes.text();
			assert.ok(sseText.includes('"type":"turn-meta"') && sseText.includes('"runningSectionId":"abstract"'));
			await drainTurn(id);

			const afterGet = await getChatRoute(
				new Request(`http://localhost/api/chats/${id}`),
				{ params: Promise.resolve({ id }) },
			);
			const afterPayload = (await afterGet.json()) as { turnInFlight: boolean; runningSectionId?: string | null; paper: { activeSectionId: string; sections: Record<string, { messages: unknown[] }> } };
			assert.equal(afterPayload.turnInFlight, false);
			assert.equal(afterPayload.runningSectionId, null);
			assert.equal(afterPayload.paper.activeSectionId, "method-encoder", "settling the background turn must preserve the selected section");
			assert.ok(afterPayload.paper.sections.abstract, "abstract section remains available");
			assert.ok(afterPayload.paper.sections.abstract.messages.length > 0, "background output remains in its own section");
		} finally {
			releaseSlowTurn();
			await new Promise((r) => setTimeout(r, 30));
			unregister();
		}
	});

	it("supports paper-reread append, reset-section (preserving turns/cost, blocking running/archived), and lossless paper_set_outline archiving", async () => {
		const { cacheKey } = seedFakeMineruCache();
		const providerId = `faux-life-${Date.now()}`;
		const core = createFauxCore({});
		const model = { ...core.getModel(), provider: providerId, id: "faux-life-model" };

		let releaseSlowTurn: () => void = () => {};
		let enteredSlowTurn!: () => void;
		const slowTurnStarted = new Promise<void>((r) => { enteredSlowTurn = r; });
		let slowMode = false;

		piModels().setProvider(
			createProvider({
				id: providerId,
				models: [model],
				auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } },
				api: {
					stream: (m, ctx, opts) => core.streamSimple(m, ctx, opts),
					streamSimple: (m, ctx, opts) => {
						const inner = core.streamSimple(m, ctx, opts);
						if (!slowMode) return inner;
						const delayed = createAssistantMessageEventStream();
						void (async () => {
							enteredSlowTurn();
							await new Promise<void>((resolve) => { releaseSlowTurn = resolve; });
							for await (const ev of inner) delayed.push(ev);
						})();
						return delayed;
					},
				},
			}),
		);
		const unregister = () => piModels().deleteProvider(providerId);

		try {
			const createRes = await postChats(
				new Request("http://localhost/api/chats", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						title: "Lifecycle & Archive Paper",
						kind: "paper",
						paper: { kind: "mineru-cache", cacheKey },
					}),
				}),
			);
			const { id } = (await createRes.json()) as { id: string };
			chatStore.saveSettings(id, { model: { provider: providerId, id: model.id } });

			core.setResponses([
				fauxAssistantMessage([
					fauxToolCall("paper_set_outline", {
						sections: [
							{ id: "abstract", title: "Abstract", depth: 1, pageStart: 1, pageEnd: 1 },
							{ id: "method-encoder", title: "1.1 Encoder", depth: 2, pageStart: 1, pageEnd: 1 },
							{ id: "method-decoder", title: "1.2 Decoder", depth: 2, pageStart: 1, pageEnd: 1 },
						],
					}),
				]),
				fauxAssistantMessage([fauxText("鸟瞰完成")]),
			]);
			await (await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, input: { type: "text", text: "开始" } }),
				}),
			)).text();
			await drainTurn(id);

			// Read abstract + follow-up
			core.setResponses([fauxAssistantMessage([fauxText("Abstract 初次讲解")])]);
			await (await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, sectionId: "abstract", input: { type: "paper-jump", sectionId: "abstract" } }),
				}),
			)).text();
			await drainTurn(id);

			core.setResponses([fauxAssistantMessage([fauxText("针对追问的回答")])]);
			await (await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, sectionId: "abstract", input: { type: "text", text: "我的追问笔记" } }),
				}),
			)).text();
			await drainTurn(id);

			const beforeReread = chatStore.getChat(id)!;
			const msgCountBeforeReread = beforeReread.paper?.sections?.abstract?.messages.length ?? 0;

			// 1. paper-reread appends to abstract without deleting earlier follow-ups
			core.setResponses([fauxAssistantMessage([fauxText("Abstract 换角度重讲")])]);
			const rereadRes = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, sectionId: "abstract", input: { type: "paper-reread" } }),
				}),
			);
			assert.equal(rereadRes.status, 200);
			await rereadRes.text();
			await drainTurn(id);

			const afterReread = chatStore.getChat(id)!;
			const absMsgs = afterReread.paper?.sections?.abstract?.messages ?? [];
			assert.ok(absMsgs.length > msgCountBeforeReread);
			assert.ok(JSON.stringify(absMsgs).includes("我的追问笔记"));
			assert.ok(JSON.stringify(absMsgs).includes("Abstract 换角度重讲"));

			// 2. reset-section is refused (409) while section is generating
			slowMode = true;
			core.setResponses([fauxAssistantMessage([fauxText("正在重讲")])]);
			const slowRes = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, sectionId: "abstract", input: { type: "text", text: "再问一句" } }),
				}),
			);
			assert.equal(slowRes.status, 200);
			await slowRes.text();
			await slowTurnStarted;

			const resetWhileRunning = await postPaperRoute(
				new Request(`http://localhost/api/chats/${id}/paper`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ action: "reset-section", sectionId: "abstract" }),
				}),
				{ params: Promise.resolve({ id }) },
			);
			assert.equal(resetWhileRunning.status, 409);

			releaseSlowTurn();
			await drainTurn(id);
			slowMode = false;

			// 3. Revise outline: keep method-encoder, drop empty method-decoder, drop non-empty abstract (archived), add app-a
			core.setResponses([
				fauxAssistantMessage([
					fauxToolCall("paper_set_outline", {
						sections: [
							{ id: "method-encoder", title: "1.1 Encoder", depth: 1, pageStart: 1, pageEnd: 1 },
							{ id: "app-a", title: "Appendix A", depth: 1, pageStart: 1, pageEnd: 1, source: "appendix" },
						],
					}),
				]),
				fauxAssistantMessage([fauxText("路线已修订")]),
			]);
			const reviseRes = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, sectionId: "overview", input: { type: "text", text: "修订路线" } }),
				}),
			);
			assert.equal(reviseRes.status, 200);
			await reviseRes.text();
			await drainTurn(id);

			const afterRevise = chatStore.getChat(id)!;
			assert.equal(afterRevise.paper?.sections?.["method-decoder"], undefined, "Empty removed section should be cleaned up");
			assert.equal(afterRevise.paper?.sections?.abstract?.archived, true, "Non-empty removed section should be archived");
			assert.equal(afterRevise.paper?.sections?.abstract?.title, "Abstract");
			assert.ok(afterRevise.paper?.sections?.["app-a"], "New appendix leaf should be initialized");

			// Archived section refuses new writes and refuses reset-section
			const writeArchived = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, sectionId: "abstract", input: { type: "text", text: "写入归档" } }),
				}),
			);
			assert.equal(writeArchived.status, 400);

			const resetArchived = await postPaperRoute(
				new Request(`http://localhost/api/chats/${id}/paper`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ action: "reset-section", sectionId: "abstract" }),
				}),
				{ params: Promise.resolve({ id }) },
			);
			assert.equal(resetArchived.status, 400);

			// 4. reset-section on writable non-running section ("overview") clears messages & digest, preserves turns
			const turnsBeforeReset = afterRevise.turns?.length ?? 0;
			assert.ok(turnsBeforeReset > 0);
			const anchor = (id: string) => ({ messageId: id, partId: `${id}-t0`, blockIndex: 0, blockText: id });
			chatStore.updateSideChats(id, () => [
				{ id: "side_overview", sectionId: "overview", anchor: anchor("overview"), open: true, createdAt: "", messages: [] },
				{ id: "side_other", sectionId: "abstract", anchor: anchor("other"), open: true, createdAt: "", messages: [] },
				{ id: "side_paper", anchor: { ...anchor("paper_p1"), sourceType: "paper" }, open: true, createdAt: "", messages: [] },
			]);
			const resetOk = await postPaperRoute(
				new Request(`http://localhost/api/chats/${id}/paper`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ action: "reset-section", sectionId: "overview" }),
				}),
				{ params: Promise.resolve({ id }) },
			);
			assert.equal(resetOk.status, 200);
			const afterReset = chatStore.getChat(id)!;
			assert.equal(afterReset.paper?.sections?.overview?.messages.length, 0);
			assert.equal(afterReset.paper?.sections?.overview?.digest, undefined);
			assert.equal(afterReset.turns?.length, turnsBeforeReset, "Total turns/cost must be preserved after section reset");
			assert.deepEqual(afterReset.sideChats?.map((thread) => thread.id), ["side_other", "side_paper"]);
		} finally {
			releaseSlowTurn();
			await new Promise((r) => setTimeout(r, 30));
			unregister();
		}
	});
});

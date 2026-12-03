/**
 * Paper section-threads backend integration tests (Ticket 01).
 * Exercises POST /api/chats, GET /api/chats/:id, POST /api/chat (sectionId routing),
 * PATCH /api/chats/:id/paper, leaf-section outline mapping, and legacy compatibility.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import {
	createFauxCore,
	createProvider,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type FauxResponseStep,
} from "@earendil-works/pi-ai";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-paper-sections-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const { PATHS } = await import("../config.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { piModels } = await import("../src/agent/models.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { POST: postChats } = await import("../app/api/chats/route.ts");
const { GET: getChatRoute } = await import("../app/api/chats/[id]/route.ts");
const paperRouteModule = await import("../app/api/chats/[id]/paper/route.ts");

function seedFakeMineruCache(sha = "b".repeat(64), tier = "standard" as const) {
	const cacheKey = `${sha}_${tier}`;
	const cacheDir = path.join(PATHS.mineruCache, cacheKey);
	fs.mkdirSync(cacheDir, { recursive: true });
	const sourcePdf = path.join(TMP_DATA, "section-paper.pdf");
	fs.writeFileSync(sourcePdf, "%PDF-1.4\n%fake\n");

	const page1Md = [
		"# Sectioned Paper Title",
		"",
		"## Abstract",
		"",
		"Abstract content.",
		"",
		"## 1 Introduction",
		"",
		"Intro content.",
	].join("\n");
	const page2Md = [
		"## 2 Method",
		"",
		"Short parent intro.",
		"",
		"### 2.1 Encoder",
		"",
		"Encoder details.",
		"",
		"### 2.2 Decoder",
		"",
		"Decoder details.",
		"",
		"## Appendix A Proofs",
		"",
		"Proof details.",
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

async function drainTurn(chatId: string) {
	const handle = runningTurn(chatId);
	if (handle) await new Response(handle.subscribe()).text();
}

function registerFauxModel(steps: FauxResponseStep[]) {
	const providerId = `faux-sec-${Math.random().toString(36).slice(2, 8)}`;
	const faux = createFauxCore({});
	const fauxModel = { ...faux.getModel(), provider: providerId, id: "faux-section-model" };
	faux.setResponses(steps);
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
	return {
		faux,
		providerId,
		modelId: fauxModel.id,
		unregister: () => piModels().deleteProvider(providerId),
	};
}

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

describe("Paper section-threads core loop (Ticket 01)", () => {
	it("rejects reserved roadmap IDs in threaded papers without changing existing state, while allowing legacy outlines", async () => {
		const { createPaperTools } = await import("../src/agent/tools/paper.ts");
		const { cacheKey } = seedFakeMineruCache("d".repeat(64));
		for (const threaded of [true, false]) {
			const chat = chatStore.createChat("Reserved IDs", "paper", {
				source: { kind: "mineru-cache", cacheKey }, status: "ready",
				...(threaded ? { sectionMode: "threads" as const } : {}),
			});
			const tool = createPaperTools({ chatId: chat.id, chatStore, jobStore: {} as never, spawn: () => {} }).paper_set_outline!;
			const valid = await tool.execute!("valid", { sections: [{ id: "body", title: "Body", depth: 1 }] });
			assert.ok(!valid.isError);
			const before = chatStore.getChat(chat.id)!.paper;
			for (const id of ["overview", "synthesis"]) {
				const result = await tool.execute!(id, { sections: [{ id: ` ${id} `, title: "Heading", depth: 1 }] });
				if (threaded) {
					assert.match(JSON.stringify(result.content), /reserved/i);
					assert.deepEqual(chatStore.getChat(chat.id)!.paper, before);
				} else {
					assert.ok(!result.isError);
					assert.equal(chatStore.getChat(chat.id)!.paper!.outline!.sections[0]!.id, id);
				}
			}
		}
	});
	it("creates new paper sessions with sectionMode='threads', defaults activeSectionId='overview', and maps leaf sections on paper_set_outline", async () => {
		const { cacheKey } = seedFakeMineruCache();
		const { providerId, modelId, unregister } = registerFauxModel([
			fauxAssistantMessage([
				fauxToolCall("paper_set_outline", {
					sections: [
						{ id: "abstract", title: "Abstract", depth: 1, pageStart: 1, pageEnd: 1 },
						{ id: "method", title: "2 Method", depth: 1, pageStart: 2, pageEnd: 2 },
						{ id: "method-encoder", title: "2.1 Encoder", depth: 2, parentId: "method", pageStart: 2, pageEnd: 2 },
						{ id: "method-decoder", title: "2.2 Decoder", depth: 2, parentId: "method", pageStart: 2, pageEnd: 2 },
						{ id: "app-a", title: "Appendix A Proofs", depth: 1, pageStart: 2, pageEnd: 2, source: "appendix" },
					],
				}),
			]),
			fauxAssistantMessage([fauxText("Welcome to the paper overview! Tell me your background.")]),
		]);

		try {
			const createRes = await postChats(
				new Request("http://localhost/api/chats", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						kind: "paper",
						paper: { kind: "mineru-cache", cacheKey },
					}),
				}),
			);
			assert.equal(createRes.status, 200);
			const created = (await createRes.json()) as { id: string };

			const initialGet = await getChatRoute(
				new Request(`http://localhost/api/chats/${created.id}`),
				{ params: Promise.resolve({ id: created.id }) },
			);
			assert.equal(initialGet.status, 200);
			const initialPayload = (await initialGet.json()) as {
				paper: {
					sectionMode?: string;
					activeSectionId?: string;
					sections?: Record<string, { sectionId: string; messages: unknown[] }>;
				};
			};
			assert.equal(initialPayload.paper.sectionMode, "threads");
			assert.equal(initialPayload.paper.activeSectionId, "overview");
			assert.ok(initialPayload.paper.sections?.overview);
			assert.ok(initialPayload.paper.sections?.synthesis);

			chatStore.saveSettings(created.id, {
				model: { provider: providerId, id: modelId },
			});

			const turnRes = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						chatId: created.id,
						sectionId: "overview",
						input: { type: "text", text: "Start overview" },
					}),
				}),
			);
			assert.equal(turnRes.status, 200);
			await turnRes.text();
			await drainTurn(created.id);

			const afterOutlineGet = await getChatRoute(
				new Request(`http://localhost/api/chats/${created.id}`),
				{ params: Promise.resolve({ id: created.id }) },
			);
			const afterPayload = (await afterOutlineGet.json()) as {
				paper: {
					activeSectionId?: string;
					sections?: Record<string, { sectionId: string; messages: unknown[] }>;
				};
			};
			assert.equal(afterPayload.paper.activeSectionId, "overview");
			assert.ok((afterPayload.paper.sections?.overview?.messages.length ?? 0) >= 2);
			// Leaf sections get threads; parent group "method" does NOT get a thread slot
			assert.ok(afterPayload.paper.sections?.abstract);
			assert.ok(afterPayload.paper.sections?.["method-encoder"]);
			assert.ok(afterPayload.paper.sections?.["method-decoder"]);
			assert.ok(afterPayload.paper.sections?.["app-a"]);
			assert.equal(afterPayload.paper.sections?.method, undefined);
			assert.ok(afterPayload.paper.sections?.synthesis);
		} finally {
			unregister();
		}
	});

	it("routes turns independently by sectionId, rejects invalid/parent-group sectionIds, persists activeSectionId via PATCH with fallback, and keeps legacy single-stream paper & teach intact", async () => {
		const { cacheKey } = seedFakeMineruCache("c".repeat(64));
		const { providerId, modelId, unregister } = registerFauxModel([
			fauxAssistantMessage([
				fauxToolCall("paper_set_outline", {
					sections: [
						{ id: "abstract", title: "Abstract", depth: 1, pageStart: 1, pageEnd: 1 },
						{ id: "method", title: "2 Method", depth: 1, pageStart: 2, pageEnd: 2 },
						{ id: "method-encoder", title: "2.1 Encoder", depth: 2, parentId: "method", pageStart: 2, pageEnd: 2 },
					],
				}),
			]),
			fauxAssistantMessage([fauxText("Overview done.")]),
			fauxAssistantMessage([fauxText("Encoder explanation.")]),
			fauxAssistantMessage([fauxText("Follow-up in encoder only.")]),
			fauxAssistantMessage([fauxText("Legacy paper reply.")]),
		]);

		try {
			const createRes = await postChats(
				new Request("http://localhost/api/chats", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						kind: "paper",
						paper: { kind: "mineru-cache", cacheKey },
					}),
				}),
			);
			const { id } = (await createRes.json()) as { id: string };
			chatStore.saveSettings(id, { model: { provider: providerId, id: modelId } });

			// 1. Establish outline in overview
			const overviewRes = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, sectionId: "overview", input: { type: "text", text: "Go" } }),
				}),
			);
			assert.equal(overviewRes.status, 200);
			await overviewRes.text();
			await drainTurn(id);

			// 2. Reject parent group & unknown sectionId
			const parentRes = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, sectionId: "method", input: { type: "text", text: "Explain group" } }),
				}),
			);
			assert.equal(parentRes.status, 400);

			const unknownRes = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, sectionId: "nonexistent", input: { type: "text", text: "Explain unknown" } }),
				}),
			);
			assert.equal(unknownRes.status, 400);

			// 3. Route turn to method-encoder and follow up there
			const encRes1 = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, sectionId: "method-encoder", input: { type: "paper-jump", sectionId: "method-encoder" } }),
				}),
			);
			assert.equal(encRes1.status, 200);
			await encRes1.text();
			await drainTurn(id);

			const encRes2 = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: id, sectionId: "method-encoder", input: { type: "text", text: "Why QKV?" } }),
				}),
			);
			assert.equal(encRes2.status, 200);
			await encRes2.text();
			await drainTurn(id);

			const afterEnc = chatStore.getChat(id)!;
			assert.equal(afterEnc.messages.length, 0);
			assert.equal(afterEnc.paper?.sections?.abstract?.messages.length, 0);
			assert.ok((afterEnc.paper?.sections?.["method-encoder"]?.messages.length ?? 0) >= 4);
			assert.equal(afterEnc.paper?.sections?.overview?.messages.length, 4);

			// 4. PATCH /api/chats/:id/paper persists activeSectionId and restores on GET
			const patchFn = (paperRouteModule as { PATCH?: (req: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response> }).PATCH;
			assert.equal(typeof patchFn, "function", "PATCH /api/chats/:id/paper must be exported");
			const badPatch = await patchFn!(
				new Request(`http://localhost/api/chats/${id}/paper`, {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ activeSectionId: "method" }),
				}),
				{ params: Promise.resolve({ id }) },
			);
			assert.equal(badPatch.status, 400);

			const goodPatch = await patchFn!(
				new Request(`http://localhost/api/chats/${id}/paper`, {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ activeSectionId: "abstract" }),
				}),
				{ params: Promise.resolve({ id }) },
			);
			assert.equal(goodPatch.status, 200);

			const getAfterPatch = await getChatRoute(
				new Request(`http://localhost/api/chats/${id}`),
				{ params: Promise.resolve({ id }) },
			);
			const patchedPayload = (await getAfterPatch.json()) as { paper: { activeSectionId?: string } };
			assert.equal(patchedPayload.paper.activeSectionId, "abstract");

			// Fallback when persisted activeSectionId is missing/invalid
			const rec = chatStore.getChat(id)!;
			chatStore.savePaperState(id, { ...rec.paper!, activeSectionId: "deleted-sec" });
			const getFallback = await getChatRoute(
				new Request(`http://localhost/api/chats/${id}`),
				{ params: Promise.resolve({ id }) },
			);
			const fallbackPayload = (await getFallback.json()) as { paper: { activeSectionId?: string } };
			assert.equal(fallbackPayload.paper.activeSectionId, "method-encoder");

			// 5. Legacy single-stream paper session remains intact
			const legacy = chatStore.createChat("Legacy Paper", "paper", {
				source: { kind: "mineru-cache", cacheKey },
				status: "ready",
				artifacts: rec.paper!.artifacts,
			});
			chatStore.saveSettings(legacy.id, { model: { provider: providerId, id: modelId } });
			const legacyTurn = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: legacy.id, input: { type: "text", text: "Legacy start" } }),
				}),
			);
			assert.equal(legacyTurn.status, 200);
			await legacyTurn.text();
			await drainTurn(legacy.id);
			const savedLegacy = chatStore.getChat(legacy.id)!;
			assert.equal(savedLegacy.paper?.sectionMode, undefined);
			assert.ok(savedLegacy.messages.length >= 2);
		} finally {
			unregister();
		}
	});

	it("aggregates translations, shownFigures, and paragraphTurnMap across all section threads including archived sections on GET /api/chats/:id/paper/document", async () => {
		const { GET: getPaperDocument } = await import("../app/api/chats/[id]/paper/document/route.ts");
		const { cacheKey } = seedFakeMineruCache("d".repeat(64));

		const createRes = await postChats(
			new Request("http://localhost/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "Aggregated Paper", kind: "paper", paper: { cacheKey } }),
			}),
		);
		assert.equal(createRes.status, 200);
		const { id } = (await createRes.json()) as { id: string };
		const chat = chatStore.getChat(id)!;

		const snapId = "a".repeat(64);
		const now = new Date().toISOString();
		chatStore.savePaperState(id, {
			...chat.paper!,
			activeSectionId: "method-encoder",
			translations: { p1: "第一段按需译文" },
			outline: {
				version: 1,
				sections: [
					{ id: "abstract", title: "Abstract", depth: 1, pageStart: 1, pageEnd: 1 },
					{ id: "method-encoder", title: "2.1 Encoder", depth: 2, pageStart: 2, pageEnd: 2 },
				],
			},
			sections: {
				overview: { sectionId: "overview", updatedAt: now, messages: [] },
				synthesis: { sectionId: "synthesis", updatedAt: now, messages: [] },
				abstract: {
					sectionId: "abstract",
					updatedAt: now,
					title: "Abstract",
					messages: [
						{ id: "u-abs", role: "user", content: "Read abstract", timestamp: Date.now() },
						{
							id: "a-abs",
							role: "assistant",
							content: [
								{
									type: "toolCall",
									id: "tc-ex-abs",
									name: "paper_bilingual_excerpt",
									arguments: { paragraphStart: 2, paragraphEnd: 2 },
								},
								{
									type: "toolCall",
									id: "tc-img-abs",
									name: "show_image",
									arguments: { path: "images/fig1.png", caption: "Figure 1" },
								},
							],
							api: "anthropic-messages",
							provider: "anthropic",
							model: "claude-sonnet-4-5",
							usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
							stopReason: "stop",
							timestamp: Date.now(),
						},
						{
							id: "tr-ex-abs",
							role: "toolResult",
							toolCallId: "tc-ex-abs",
							toolName: "paper_bilingual_excerpt",
							content: [{ type: "text", text: "ok" }],
							details: {
								paragraphStart: 2,
								paragraphEnd: 2,
								pageStart: 1,
								pageEnd: 1,
								bilingual: true,
								sectionTitle: "Abstract",
								items: [{ id: "p2", page: 1, original: "Abstract text", translation: "摘要带读译文" }],
							},
							isError: false,
							timestamp: Date.now(),
						},
						{
							id: "tr-img-abs",
							role: "toolResult",
							toolCallId: "tc-img-abs",
							toolName: "show_image",
							content: [{ type: "text", text: "shown" }],
							details: {
								snapshotId: snapId,
								mimeType: "image/png",
								path: "images/fig1.png",
								width: 400,
								height: 300,
								caption: "Figure 1 Architecture",
							},
							isError: false,
							timestamp: Date.now(),
						},
					],
				},
				"method-encoder": {
					sectionId: "method-encoder",
					updatedAt: now,
					title: "2.1 Encoder",
					messages: [],
				},
				"old-sec": {
					sectionId: "old-sec",
					updatedAt: now,
					archived: true,
					title: "Old Section",
					messages: [
						{ id: "u-old", role: "user", content: "Read old", timestamp: Date.now() },
						{
							id: "a-old",
							role: "assistant",
							content: [
								{
									type: "toolCall",
									id: "tc-ex-old",
									name: "paper_bilingual_excerpt",
									arguments: { paragraphStart: 3, paragraphEnd: 3 },
								},
							],
							api: "anthropic-messages",
							provider: "anthropic",
							model: "claude-sonnet-4-5",
							usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
							stopReason: "stop",
							timestamp: Date.now(),
						},
						{
							id: "tr-ex-old",
							role: "toolResult",
							toolCallId: "tc-ex-old",
							toolName: "paper_bilingual_excerpt",
							content: [{ type: "text", text: "ok" }],
							details: {
								paragraphStart: 3,
								paragraphEnd: 3,
								pageStart: 2,
								pageEnd: 2,
								bilingual: true,
								sectionTitle: "Old Section",
								items: [{ id: "p3", page: 2, original: "Old text", translation: "已归档分节译文" }],
							},
							isError: false,
							timestamp: Date.now(),
						},
					],
				},
			},
		});

		const res = await getPaperDocument(new Request(`http://localhost/api/chats/${id}/paper/document`), {
			params: Promise.resolve({ id }),
		});
		assert.equal(res.status, 200);
		const doc = (await res.json()) as {
			translations: Record<string, string>;
			paragraphTurnMap?: Record<string, { sectionId?: string; messageId: string; paragraphStart: number; paragraphEnd: number }>;
			shownFigures?: Array<{ id: string; path: string; snapshotId?: string }>;
		};

		assert.equal(doc.translations.p1, "第一段按需译文");
		assert.equal(doc.translations.p2, "摘要带读译文");
		assert.equal(doc.translations.p3, "已归档分节译文");
		assert.equal(doc.paragraphTurnMap?.p2?.sectionId, "abstract");
		assert.equal(doc.paragraphTurnMap?.p2?.messageId, "a-abs");
		assert.equal(doc.paragraphTurnMap?.p3?.sectionId, "old-sec");
		assert.equal(doc.paragraphTurnMap?.p3?.messageId, "a-old");
		assert.ok(doc.shownFigures?.some((f) => f.snapshotId === snapId && f.path === "images/fig1.png"));
	});
});

/**
 * Paper hierarchical reading outline, explicit progress tracking, and section
 * jump tests (Ticket 04):
 * - paper_set_outline creation & mid-session revision + structural validation
 * - paper_advance_section explicit progress events + sequential derivation
 *   (no-quiz sections light up; revisiting preserves prior visited records)
 * - paper-jump input event validation, marker conversion, and view projection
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

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-paper-outline-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const { PATHS } = await import("../config.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { createPaperAgent } = await import("../src/agent/teacher-agent.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { projectView } = await import("../src/core/view.ts");
const {
	createPaperOutline,
	PaperOutlineError,
	derivePaperOutlineStatuses,
	derivePaperOutlineStatusesLh,
	derivePaperSectionMessageIds,
	derivedPaperSectionStatus,
	latestPaperOutline,
} = await import("../src/core/paper-outline.ts");
const { parseChatInput, inputAppends, ChatInputError } = await import("../src/core/input-events.ts");
const { nativeInputCause, newMessageId } = await import("../src/core/native-messages.ts");

const unusedJobStore = {
	list: () => [],
	get: () => null,
	create: () => {
		throw new Error("unused");
	},
	update: () => {},
	delete: () => false,
} as never;

function seedReadyPaperChat(title = "Irregular Paper") {
	const cacheKey = `${"b".repeat(64)}_standard`;
	const cacheDir = path.join(PATHS.mineruCache, cacheKey);
	fs.mkdirSync(cacheDir, { recursive: true });
	const mdPath = path.join(cacheDir, "markdown.md");
	const pagesPath = path.join(cacheDir, "pages.json");
	const p1 = "Title: Irregular Paper\n\nMotivation without heading numbers.";
	const p2 = "Core Method\n\nDetails of the method.";
	const p3 = "Appendix A: Proof\n\nProof details.";
	fs.writeFileSync(mdPath, `${p1}\n\n${p2}\n\n${p3}\n`, "utf8");
	fs.writeFileSync(
		pagesPath,
		JSON.stringify({
			pageCount: 3,
			pages: [
				{ page: 1, markdown: p1, images: [] },
				{ page: 2, markdown: p2, images: [] },
				{ page: 3, markdown: p3, images: [] },
			],
		}),
		"utf8",
	);

	const chat = chatStore.createChat(title, "paper", {
		source: { kind: "mineru-cache", cacheKey, label: "irregular.pdf" },
		status: "ready",
		artifacts: {
			markdownPath: mdPath,
			pagesJsonPath: pagesPath,
			pageCount: 3,
			tier: "standard",
			cacheKey,
		},
	});
	chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	return chat;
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

async function runPaperTurn(chatId: string, input: unknown, steps: FauxResponseStep[]) {
	const { engine, calls } = scripted(steps);
	const req = new Request("http://test/api/chat", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chatId, input }),
	});
	const res = await handleChatRequest(req, (opts) =>
		createPaperAgent(
			{
				chatId,
				chatStore,
				jobStore: unusedJobStore,
				spawn: () => {},
			},
			{ engine, messages: opts.messages },
		),
	);
	const handle = runningTurn(chatId);
	if (handle) await new Response(handle.subscribe()).text();
	return { res, calls };
}

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

describe("hierarchical paper outline & explicit progress (Ticket 04)", () => {
	it("validates PaperOutline structure (rejects duplicates, cycles, unknown parentId, bad page ranges)", () => {
		assert.throws(
			() => createPaperOutline([]),
			PaperOutlineError,
		);
		assert.throws(
			() =>
				createPaperOutline([
					{ id: "s1", title: "A", depth: 1 },
					{ id: "s1", title: "B", depth: 1 },
				]),
			PaperOutlineError,
		);
		assert.throws(
			() => createPaperOutline([{ id: "s1", title: "A", depth: 1, parentId: "missing" }]),
			PaperOutlineError,
		);
		assert.throws(
			() =>
				createPaperOutline([
					{ id: "a", title: "A", depth: 1, parentId: "b" },
					{ id: "b", title: "B", depth: 1, parentId: "a" },
				]),
			PaperOutlineError,
		);
		assert.throws(
			() => createPaperOutline([{ id: "s1", title: "A", depth: 1, pageStart: 5, pageEnd: 3 }]),
			PaperOutlineError,
		);
	});

	it("persists hierarchical PaperOutline via paper_set_outline, supports mid-session revision, and derives visited/current/upcoming without quizzes", async () => {
		const chat = seedReadyPaperChat();

		// Turn 1: Agent creates initial hierarchical outline (for unnumbered headings) and enters intro
		const { res: res1 } = await runPaperTurn(chat.id, { type: "text", text: "开始带读" }, [
			fauxAssistantMessage(
				[
					fauxToolCall("paper_set_outline", {
						sections: [
							{ id: "intro", title: "Motivation & Setup", depth: 1, pageStart: 1, pageEnd: 1, source: "body" },
							{ id: "method", title: "Core Method", depth: 1, pageStart: 2, pageEnd: 2, source: "body" },
							{ id: "method-loss", title: "Loss Formulation", depth: 2, parentId: "method", pageStart: 2, pageEnd: 2, source: "body" },
						],
					}),
					fauxToolCall("paper_advance_section", { sectionId: "intro", action: "enter" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("全篇鸟瞰与第一节讲解完成。")]),
		]);
		assert.equal(res1.status, 200);

		let saved = chatStore.getChat(chat.id)!;
		assert.equal(saved.tree, undefined, "Paper outline must stay decoupled from Teach's PlanTree");
		assert.equal(saved.paper?.outline?.version, 1);
		assert.equal(saved.paper?.outline?.sections.length, 3);
		assert.equal(saved.paper?.outline?.sections[2]?.parentId, "method");

		let statusesLh = derivePaperOutlineStatusesLh(saved.paper!.outline!, saved.messages);
		assert.equal(statusesLh.current, "intro");
		assert.deepEqual([...statusesLh.visited], []);
		assert.equal(derivedPaperSectionStatus(statusesLh, "intro"), "current");
		assert.equal(derivedPaperSectionStatus(statusesLh, "method"), "upcoming");

		// Turn 2: Agent advances to method (no quiz in intro!), then revises outline to pull in Appendix A, then revisits intro
		const { res: res2 } = await runPaperTurn(chat.id, { type: "text", text: "拉入附录并回头看下引言" }, [
			fauxAssistantMessage(
				[
					fauxToolCall("paper_advance_section", { sectionId: "method", action: "enter" }),
					fauxToolCall("paper_set_outline", {
						sections: [
							{ id: "intro", title: "Motivation & Setup", depth: 1, pageStart: 1, pageEnd: 1, source: "body" },
							{ id: "method", title: "Core Method", depth: 1, pageStart: 2, pageEnd: 2, source: "body" },
							{ id: "method-loss", title: "Loss Formulation", depth: 2, parentId: "method", pageStart: 2, pageEnd: 2, source: "body" },
							{ id: "app-proof", title: "Appendix A: Proof", depth: 1, pageStart: 3, pageEnd: 3, source: "appendix" },
						],
					}),
					fauxToolCall("paper_advance_section", { sectionId: "intro", action: "enter" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("已拉入附录并回到 Motivation 回顾。")]),
		]);
		assert.equal(res2.status, 200);

		saved = chatStore.getChat(chat.id)!;
		assert.equal(saved.paper?.outline?.version, 2);
		assert.equal(saved.paper?.outline?.sections[3]?.source, "appendix");

		statusesLh = derivePaperOutlineStatusesLh(saved.paper!.outline!, saved.messages);
		assert.equal(statusesLh.current, "intro");
		assert.ok(statusesLh.visited.has("method"), "method must remain visited after revisiting intro");
		assert.equal(derivedPaperSectionStatus(statusesLh, "intro"), "current");
		assert.equal(derivedPaperSectionStatus(statusesLh, "method"), "visited");
		assert.equal(derivedPaperSectionStatus(statusesLh, "app-proof"), "upcoming");

		const viewMessages = projectView(saved.messages);
		assert.equal(latestPaperOutline(viewMessages)?.version, 2);
		const statusesView = derivePaperOutlineStatuses(saved.paper!.outline!, viewMessages);
		assert.equal(statusesView.current, "intro");
		assert.ok(statusesView.visited.has("method"));
		assert.equal(derivedPaperSectionStatus(statusesView, "app-proof"), "upcoming");
	});

	it("validates paper-jump input events, blocks when a check is pending, and switches sections while preserving upcoming sections", async () => {
		assert.throws(() => parseChatInput({ type: "paper-jump", sectionId: "" }), ChatInputError);
		assert.deepEqual(parseChatInput({ type: "paper-jump", sectionId: "method" }), {
			type: "paper-jump",
			sectionId: "method",
		});

		const chat = seedReadyPaperChat("Jump Test Paper");
		// Non-paper session rejects paper-jump
		assert.throws(
			() => inputAppends({ kind: "teach", messages: [] }, { type: "paper-jump", sectionId: "intro" }),
			ChatInputError,
		);

		// Turn 1: create outline with 3 sections and enter intro
		await runPaperTurn(chat.id, { type: "text", text: "开始" }, [
			fauxAssistantMessage(
				[
					fauxToolCall("paper_set_outline", {
						sections: [
							{ id: "intro", title: "Introduction", depth: 1, pageStart: 1, pageEnd: 1, source: "body" },
							{ id: "method", title: "Method", depth: 1, pageStart: 2, pageEnd: 2, source: "body" },
							{ id: "conclusion", title: "Conclusion", depth: 1, pageStart: 3, pageEnd: 3, source: "body" },
						],
					}),
					fauxToolCall("paper_advance_section", { sectionId: "intro", action: "enter" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("介绍完毕。")]),
		]);

		const savedAfterIntro = chatStore.getChat(chat.id)!;
		// Unknown sectionId rejects
		assert.throws(
			() => inputAppends(savedAfterIntro, { type: "paper-jump", sectionId: "nonexistent" }),
			ChatInputError,
		);

		// Pending question blocks paper-jump
		const withPendingQuiz = {
			...savedAfterIntro,
			messages: [
				...savedAfterIntro.messages,
				{
					id: newMessageId(),
					role: "assistant" as const,
					content: [
						{
							type: "toolCall" as const,
							id: "q_pending",
							name: "ask_user_question",
							arguments: {
								question: "Which part should we focus on?",
								options: [
									{ label: "Proof", description: "Step-by-step derivation" },
									{ label: "Experiments", description: "Ablations" },
								],
							},
						},
					],
					api: "openai-completions" as const,
					provider: "openrouter",
					model: "test",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "toolUse" as const,
					timestamp: Date.now(),
				},
			],
		};
		assert.throws(
			() => inputAppends(withPendingQuiz, { type: "paper-jump", sectionId: "conclusion" }),
			ChatInputError,
		);

		// Idle jump to conclusion
		const { res, calls } = await runPaperTurn(chat.id, { type: "paper-jump", sectionId: "conclusion" }, [
			fauxAssistantMessage(
				[fauxToolCall("paper_advance_section", { sectionId: "conclusion", action: "enter" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("已跳转至 Conclusion 精读。")]),
		]);
		assert.equal(res.status, 200);
		const lastUserMsg = calls[0]!.messages.at(-1);
		assert.equal(lastUserMsg?.role, "user");
		assert.match(JSON.stringify(lastUserMsg?.content), /conclusion/);

		const savedAfterJump = chatStore.getChat(chat.id)!;
		const jumpMarker = savedAfterJump.messages.find(
			(m) => m.role === "custom" && m.customType === "paper-jump",
		);
		assert.ok(jumpMarker, "expected paper-jump marker in saved messages");
		assert.equal(nativeInputCause(jumpMarker, savedAfterJump.messages), "learner");

		const statuses = derivePaperOutlineStatusesLh(savedAfterJump.paper!.outline!, savedAfterJump.messages);
		assert.equal(statuses.current, "conclusion");
		assert.ok(statuses.visited.has("intro"));
		assert.equal(derivedPaperSectionStatus(statuses, "method"), "upcoming", "skipped section stays upcoming");

		const view = projectView(savedAfterJump.messages);
		assert.ok(
			view.some((m) => m.role === "user" && m.parts.some((p) => p.type === "data-paper-jump")),
			"projectView emits data-paper-jump part",
		);
	});

	it("maps visited/current sections to their explanation message ids via derivePaperSectionMessageIds", () => {
		const outline = createPaperOutline([
			{ id: "intro", title: "1. Intro", depth: 1 },
			{ id: "method", title: "2. Method", depth: 1 },
			{ id: "conclusion", title: "3. Conclusion", depth: 1 },
		]);
		const map = derivePaperSectionMessageIds(outline, [
			{
				id: "msg-intro",
				parts: [
					{ type: "tool-paper_advance_section", state: "output-available", input: { sectionId: "intro", action: "enter" }, output: { ok: true, sectionId: "intro", action: "enter" } },
				],
			},
			{
				id: "msg-method",
				parts: [
					{ type: "tool-paper_advance_section", state: "output-available", input: { sectionId: "intro", action: "complete" }, output: { ok: true, sectionId: "intro", action: "complete" } },
					{ type: "tool-paper_advance_section", state: "output-available", input: { sectionId: "method", action: "enter" }, output: { ok: true, sectionId: "method", action: "enter" } },
				],
			},
			{
				id: "msg-err",
				parts: [
					{ type: "tool-paper_advance_section", state: "output-error", input: { sectionId: "conclusion", action: "enter" } },
				],
			},
		]);
		assert.equal(map.get("intro"), "msg-intro", "complete should not overwrite prior enter message id");
		assert.equal(map.get("method"), "msg-method");
		assert.equal(map.has("conclusion"), false, "errored tool call must not record a message id");
	});
});

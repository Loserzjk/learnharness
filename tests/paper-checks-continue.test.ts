/**
 * Paper understanding checks (quiz/explain with sectionId), one-click continue
 * (paper-continue), completion gating, and prompt completeness tests (Ticket 05).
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

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-paper-05-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const { PATHS } = await import("../config.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { createPaperAgent, composeInstructions } = await import("../src/agent/teacher-agent.ts");
const { effectivePromptSegments } = await import("../src/agent/prompt-segments.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { createPaperOutline, derivePaperOutlineStatusesLh, isPaperOutlineComplete } = await import("../src/core/paper-outline.ts");
const { danglingQuestionOf, nativeInputCause, newMessageId } = await import("../src/core/native-messages.ts");
const { parseChatInput, inputAppends, ChatInputError } = await import("../src/core/input-events.ts");
const { projectView } = await import("../src/core/view.ts");

const unusedJobStore = {
	list: () => [],
	get: () => null,
	create: () => {
		throw new Error("unused");
	},
	update: () => {},
	delete: () => false,
} as never;

function seedReadyPaperChatWithOutline(title = "Attention Paper", explain = false) {
	const cacheKey = `${"c".repeat(64)}_standard`;
	const cacheDir = path.join(PATHS.mineruCache, cacheKey);
	fs.mkdirSync(cacheDir, { recursive: true });
	const mdPath = path.join(cacheDir, "markdown.md");
	const pagesPath = path.join(cacheDir, "pages.json");
	const p1 = "# 1. Introduction\n\nMotivation for self-attention.";
	const p2 = "# 2. Method\n\nScaled dot-product attention.";
	fs.writeFileSync(mdPath, `${p1}\n\n${p2}\n`, "utf8");
	fs.writeFileSync(
		pagesPath,
		JSON.stringify({
			pageCount: 2,
			pages: [
				{ page: 1, markdown: p1, images: [] },
				{ page: 2, markdown: p2, images: [] },
			],
		}),
		"utf8",
	);

	const chat = chatStore.createChat(title, "paper", {
		source: { kind: "mineru-cache", cacheKey, label: "attention.pdf" },
		status: "ready",
		artifacts: {
			markdownPath: mdPath,
			pagesJsonPath: pagesPath,
			pageCount: 2,
			tier: "standard",
			cacheKey,
		},
		outline: createPaperOutline([
			{ id: "intro", title: "1. Introduction", depth: 1, pageStart: 1, pageEnd: 1, source: "body" },
			{ id: "method", title: "2. Method", depth: 1, pageStart: 2, pageEnd: 2, source: "body" },
		]),
	});
	chatStore.saveSettings(chat.id, {
		model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" },
		...(explain ? { tools: { explain: true } } : {}),
	});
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

async function runPaperTurn(chatId: string, input: unknown, steps: FauxResponseStep[], toolToggles?: Record<string, boolean>) {
	const { engine, calls } = scripted(steps);
	let toolNames: string[] = [];
	const req = new Request("http://test/api/chat", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chatId, input }),
	});
	const res = await handleChatRequest(req, (opts) => {
		const agent = createPaperAgent(
			{
				chatId,
				chatStore,
				jobStore: unusedJobStore,
				spawn: () => {},
			},
			{ engine, messages: opts.messages, toolToggles: toolToggles ?? opts.toolToggles },
		);
		toolNames = agent.state.tools.map((t) => t.name);
		return agent;
	});
	const handle = runningTurn(chatId);
	if (handle) await new Response(handle.subscribe()).text();
	return { res, calls, toolNames };
}

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

describe("paper understanding checks with sectionId validation (Ticket 05)", () => {
	it("rejects quiz with unknown sectionId as a retryable error, terminates turn on valid sectionId, and resumes on answer", async () => {
		const chat = seedReadyPaperChatWithOutline("MC Check Paper", false);

		const turn1 = await runPaperTurn(chat.id, { type: "text", text: "Start section 2" }, [
			fauxAssistantMessage([
				fauxToolCall("quiz", {
					type: "check",
					sectionId: "nonexistent-sec",
					question: "Why divide by sqrt(d_k)?",
					options: [
						{ label: "Prevent softmax saturation", value: "a" },
						{ label: "Reduce memory", value: "b" },
					],
					correctAnswer: "a",
					explanation: "Scaling keeps dot products from growing too large.",
				}),
			]),
			fauxAssistantMessage([
				fauxToolCall("quiz", {
					type: "check",
					sectionId: "method",
					question: "Why divide by sqrt(d_k)?",
					options: [
						{ label: "Prevent softmax saturation", value: "a" },
						{ label: "Reduce memory", value: "b" },
					],
					correctAnswer: "a",
					explanation: "Scaling keeps dot products from growing too large.",
				}),
			]),
		]);

		assert.equal(turn1.res.status, 200);
		assert.equal(turn1.calls.length, 2);
		assert.ok(turn1.toolNames.includes("quiz"));
		assert.ok(!turn1.toolNames.includes("explain"));

		const afterPose = chatStore.getChat(chat.id)!;
		const badResult = afterPose.messages.find(
			(m) => m.role === "toolResult" && m.toolName === "quiz" && m.isError,
		);
		assert.ok(badResult, "expected retryable error toolResult for invalid sectionId");
		assert.match(
			(badResult.content[0] as { text?: string })?.text ?? "",
			/sectionId|paper_set_outline|method/,
		);

		const pending = danglingQuestionOf(afterPose.messages);
		assert.ok(pending, "valid quiz must leave a pending question terminating the turn");
		assert.equal(pending.tool, "quiz");

		// Learner answers -> turn resumes
		const turn2 = await runPaperTurn(
			chat.id,
			{
				type: "answer",
				toolCallId: pending.toolCallId,
				answer: { selected: "a", correct: true },
			},
			[fauxAssistantMessage([fauxText("正确！缩放因子防止点积过大导致 softmax 梯度消失。")])],
		);

		assert.equal(turn2.res.status, 200);
		const afterAnswer = chatStore.getChat(chat.id)!;
		assert.equal(danglingQuestionOf(afterAnswer.messages), null);
	});

	it("arms explain instead of quiz when tools.explain=true, validates sectionId, and resumes on answer", async () => {
		const chat = seedReadyPaperChatWithOutline("Explain Check Paper", true);

		const turn1 = await runPaperTurn(chat.id, { type: "text", text: "Check my understanding" }, [
			fauxAssistantMessage([
				fauxToolCall("explain", {
					type: "check",
					sectionId: "bad-id",
					question: "Explain why scaled dot-product attention scales by 1/sqrt(d_k).",
					correctAnswer: "Large d_k increases dot-product variance, pushing softmax into small-gradient regions.",
				}),
			]),
			fauxAssistantMessage([
				fauxToolCall("explain", {
					type: "check",
					sectionId: "method",
					question: "Explain why scaled dot-product attention scales by 1/sqrt(d_k).",
					correctAnswer: "Large d_k increases dot-product variance, pushing softmax into small-gradient regions.",
				}),
			]),
		], { explain: true });

		assert.equal(turn1.res.status, 200);
		assert.equal(turn1.calls.length, 2);
		assert.ok(turn1.toolNames.includes("explain"));
		assert.ok(!turn1.toolNames.includes("quiz"));

		const afterPose = chatStore.getChat(chat.id)!;
		const badResult = afterPose.messages.find(
			(m) => m.role === "toolResult" && m.toolName === "explain" && m.isError,
		);
		assert.ok(badResult, "expected retryable error toolResult for invalid sectionId on explain");

		const pending = danglingQuestionOf(afterPose.messages);
		assert.ok(pending);
		assert.equal(pending.tool, "explain");

		const turn2 = await runPaperTurn(
			chat.id,
			{
				type: "answer",
				toolCallId: pending.toolCallId,
				answer: { text: "Because large dot products saturate softmax." },
			},
			[fauxAssistantMessage([fauxText("抓住了核心：点积方差随维度增大，缩放避免 softmax 饱和。")])],
		);

		assert.equal(turn2.res.status, 200);
		assert.equal(danglingQuestionOf(chatStore.getChat(chat.id)!.messages), null);
	});
});

describe("paper-continue input event & completion gating (Ticket 05)", () => {
	it("parses paper-continue and enforces kind, ready status, no-pending-check, and not-finished guards", () => {
		assert.deepEqual(parseChatInput({ type: "paper-continue" }), { type: "paper-continue" });

		// Non-paper session rejected
		assert.throws(
			() => inputAppends({ kind: "teach", messages: [] }, { type: "paper-continue" }),
			ChatInputError,
		);
		assert.throws(
			() => inputAppends({ kind: "practice", messages: [] }, { type: "paper-continue" }),
			ChatInputError,
		);

		// Paper not ready rejected
		assert.throws(
			() =>
				inputAppends(
					{
						kind: "paper",
						paper: { source: { kind: "pdf", sourcePath: "/tmp/a.pdf" }, status: "parsing" },
						messages: [],
					},
					{ type: "paper-continue" },
				),
			ChatInputError,
		);

		// Pending check rejected
		assert.throws(
			() =>
				inputAppends(
					{
						kind: "paper",
						paper: {
							source: { kind: "mineru-cache", cacheKey: "x" },
							status: "ready",
							outline: createPaperOutline([{ id: "intro", title: "1. Intro", depth: 1 }]),
						},
						messages: [
							{
								id: newMessageId(),
								role: "assistant",
								content: [
									{
										type: "toolCall",
										id: "q1",
										name: "quiz",
										arguments: {
											type: "check",
											sectionId: "intro",
											question: "Q?",
											options: [{ label: "A", value: "a" }, { label: "B", value: "b" }],
											correctAnswer: "a",
											explanation: "A is right.",
										},
									},
								],
								api: "openai-completions",
								provider: "openrouter",
								model: "test",
								usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
								stopReason: "toolUse",
								timestamp: Date.now(),
							},
						],
					},
					{ type: "paper-continue" },
				),
			ChatInputError,
		);

		// Valid paper-continue appends learner-caused marker & projects data-paper-continue
		const appended = inputAppends(
			{
				kind: "paper",
				paper: {
					source: { kind: "mineru-cache", cacheKey: "x" },
					status: "ready",
					outline: createPaperOutline([{ id: "intro", title: "1. Intro", depth: 1 }]),
				},
				messages: [],
			},
			{ type: "paper-continue" },
		);
		assert.equal(appended.length, 1);
		assert.equal(nativeInputCause(appended[0]!, appended), "learner");
		const view = projectView(appended);
		assert.equal(view[0]?.parts[0]?.type, "data-paper-continue");
	});

	it("drives paper-continue turns via handleChatRequest and blocks once all outline sections are completed", async () => {
		const chat = seedReadyPaperChatWithOutline("Continue Flow Paper", false);

		// Turn 1: enter & complete intro (no quiz — transitional section)
		const t1 = await runPaperTurn(chat.id, { type: "text", text: "Start reading" }, [
			fauxAssistantMessage([
				fauxToolCall("paper_advance_section", { sectionId: "intro", action: "enter" }),
				fauxToolCall("paper_advance_section", { sectionId: "intro", action: "complete" }),
			]),
			fauxAssistantMessage([fauxText("第 1 节（Introduction）讲解完毕，点击继续进入第 2 节。")]),
		]);
		assert.equal(t1.res.status, 200);

		const mid = chatStore.getChat(chat.id)!;
		assert.equal(
			isPaperOutlineComplete(mid.paper!.outline, derivePaperOutlineStatusesLh(mid.paper!.outline!, mid.messages)),
			false,
		);

		// Turn 2: learner sends paper-continue -> agent enters & completes method and delivers synthesis
		const t2 = await runPaperTurn(chat.id, { type: "paper-continue" }, [
			fauxAssistantMessage([
				fauxToolCall("paper_advance_section", { sectionId: "method", action: "enter" }),
				fauxToolCall("paper_advance_section", { sectionId: "method", action: "complete" }),
			]),
			fauxAssistantMessage([fauxText("## 收尾复盘\n全篇核心逻辑链与贡献总结。")]),
		]);
		assert.equal(t2.res.status, 200);

		const done = chatStore.getChat(chat.id)!;
		assert.equal(
			isPaperOutlineComplete(done.paper!.outline, derivePaperOutlineStatusesLh(done.paper!.outline!, done.messages)),
			true,
		);

		// Turn 3: paper-continue after completion returns 400
		const t3 = await runPaperTurn(chat.id, { type: "paper-continue" }, []);
		assert.equal(t3.res.status, 400);
	});
});

describe("paper prompt segments completeness (Ticket 05)", () => {
	it("includes pacing, key-node checks, detour (支路补课), and end-of-paper synthesis (收尾复盘) rules", () => {
		const segments = effectivePromptSegments("paper", {});
		const paperSegments = segments.filter((s) => s.path.startsWith("paper/"));
		assert.ok(paperSegments.length >= 3, "expected paper/ prompt segments including pacing/checks/detours/synthesis");

		const prompt = composeInstructions("paper");
		// Pacing: short vs long sections (2-3 logical blocks: motivation -> method/formula -> intuition/boundaries)
		assert.match(prompt, /2[–-]3\s*(natural\s+)?logical blocks/i);
		// Key-node checks & sectionId & repair in place
		assert.match(prompt, /sectionId/);
		assert.match(prompt, /repair.*in place/i);
		// Related Work & Appendix
		assert.match(prompt, /Related Work/i);
		assert.match(prompt, /Appendix/i);
		// Detour (支路补课) & huge prerequisite -> Teach session suggestion
		assert.match(prompt, /支路补课/);
		assert.match(prompt, /Teach/);
		// End-of-paper synthesis (收尾复盘)
		assert.match(prompt, /收尾复盘/);
		assert.match(prompt, /core logical chain/i);
		assert.match(prompt, /assumptions.*limitations|limitations/i);
	});
});

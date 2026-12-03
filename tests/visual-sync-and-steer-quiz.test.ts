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
} from "@earendil-works/pi-ai";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-visual-steer-reg-"));
process.env.LH_DATA_DIR = path.join(tmpDir, "data");
process.env.LH_AUTH_FILE = path.join(tmpDir, "auth.json");
process.env.OPENROUTER_API_KEY ??= "test-key";
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { createTeacherTools } = await import("../src/agent/tools.ts");
const { createJobRunner, visualModelOverride } = await import("../src/agent/subagents/runner.ts");
const { isTurnRunning } = await import("../src/server/turn-liveness.ts");
const { stores } = await import("../src/server/stores.ts");
const { steerLiveChat } = await import("../src/server/jobs.ts");
const { newUserMessage } = await import("../src/core/native-messages.ts");

after(() => {
	visualModelOverride.current = undefined;
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function waitForTurn(chatId: string) {
	const deadline = Date.now() + 5000;
	while (isTurnRunning(chatId)) {
		if (Date.now() > deadline) throw new Error("Turn timed out");
		await new Promise((r) => setTimeout(r, 10));
	}
}

function createTeacherChat(title: string) {
	const chat = stores.chatStore.createChat(title);
	stores.chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	stores.chatStore.saveTree(chat.id, {
		nodes: [{ id: "n1", title: "For loops" }],
		edges: [],
		version: 1,
	});
	stores.chatStore.saveMessages(chat.id, [
		{
			id: "u0",
			role: "user",
			content: [{ type: "text", text: "Start" }],
			timestamp: 1,
		},
		{
			id: "a0",
			role: "assistant",
			content: [{ type: "toolCall", id: "pd1", name: "probe_done", arguments: { summary: "ok" } }],
			api: "openai-completions",
			provider: "faux",
			model: "faux",
			timestamp: 2,
		},
		{
			id: "tr0",
			role: "toolResult",
			toolCallId: "pd1",
			toolName: "probe_done",
			content: [{ type: "text", text: "done" }],
			isError: false,
			timestamp: 3,
		},
	] as any);
	return chat;
}

describe("Regression: synchronous visual & follow-up quiz enforcement", () => {
	it("visual awaits completion before teacher generates prose, and stores details on toolResult", async () => {
		const chat = createTeacherChat("Visual sync regression");

		const faux = createFauxCore({});
		const promptsSeen: string[] = [];
		faux.setResponses([
			() => fauxAssistantMessage([
				fauxToolCall("visual", { brief: "Draw triangle ABC" }, { id: "vis1" }),
			]),
			(ctx) => {
				promptsSeen.push(JSON.stringify(ctx.messages));
				return fauxAssistantMessage([
					fauxText("Here is the explanation based on the figure."),
				]);
			},
		]);

		let visualFinished = false;
		let receivedInlineOption = false;
		const engine = { model: faux.getModel(), streamFn: faux.streamSimple } as any;
		const req = new Request("http://localhost/api/chat", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ chatId: chat.id, input: { type: "text", text: "Teach me with a diagram" } }),
		});

		const res = await handleChatRequest(req, (opts) => {
			const ctx = {
				chatId: chat.id,
				chatStore: stores.chatStore,
				jobStore: stores.jobStore,
				spawn: (job: any, _input: any, spawnOpts?: { inlineDelivery?: boolean }) =>
					new Promise<void>((resolve) => {
						receivedInlineOption = Boolean(spawnOpts?.inlineDelivery);
						setTimeout(() => {
							visualFinished = true;
							stores.jobStore.updateJob(job.id, {
								status: "done",
								result: {
									svg: "<svg></svg>",
									notes: "UNIQUE_VISUAL_DETAIL_HYPOTENUSE_5",
								},
							});
							resolve();
						}, 100);
					}),
			};
			return createTeacherAgent(ctx, { ...opts, engine, tools: createTeacherTools(ctx, opts.toolToggles) });
		});
		assert.equal(res.status, 200);
		await res.text();
		await waitForTurn(chat.id);

		assert.equal(receivedInlineOption, true);
		assert.equal(visualFinished, true, "Expected visual to finish before teacher generates final content");
		assert.match(promptsSeen[0] ?? "", /UNIQUE_VISUAL_DETAIL_HYPOTENUSE_5/);

		const saved = stores.chatStore.getChat(chat.id)!;
		const visualResultMsg = saved.messages.find(
			(m) => m.role === "toolResult" && (m as any).toolName === "visual",
		) as any;
		assert.equal(visualResultMsg?.details?.svg, "<svg></svg>");
		assert.equal(visualResultMsg?.details?.notes, "UNIQUE_VISUAL_DETAIL_HYPOTENUSE_5");
	});

	it("inlineDelivery skips duplicate subagent steer delivery in jobRunner", async () => {
		const chat = createTeacherChat("Inline delivery skip");
		const fauxVisual = createFauxCore({});
		fauxVisual.setResponses([]);
		visualModelOverride.current = { model: fauxVisual.getModel(), streamFn: fauxVisual.streamSimple } as any;

		let deliveries = 0;
		const runner = createJobRunner({
			chatStore: stores.chatStore,
			jobStore: stores.jobStore,
			deliver: async () => {
				deliveries++;
			},
		});
		const job = stores.jobStore.createJob({
			kind: "visual",
			chatId: chat.id,
			toolCallId: "vis_inline_1",
			input: { brief: "Draw a square" },
		});
		await runner.runJob(job.id, { brief: "Draw a square" }, { inlineDelivery: true });
		const settled = stores.jobStore.getJob(job.id)!;
		assert.equal(settled.status, "error");
		assert.equal(settled.delivery?.status, "delivered");
		assert.equal(deliveries, 0);
	});

	it("mid-turn follow-up steers still require a comprehension quiz before ending the turn", async () => {
		const chat = createTeacherChat("Follow-up quiz enforcement");

		const faux = createFauxCore({});
		let stepCount = 0;
		faux.setResponses([
			() => {
				stepCount++;
				steerLiveChat(chat.id, { ...newUserMessage("Wait, what about while loops?"), id: "steer_1" });
				return fauxAssistantMessage([
					fauxText("Let me explain loops first."),
					fauxToolCall("plan_init", {
						title: "Loops",
						nodes: [{ id: "n1", title: "For loops", status: "active" }],
						mermaid: "graph TD\n  n1[For loops]",
					}, { id: "p1" }),
				]);
			},
			() => {
				stepCount++;
				return fauxAssistantMessage([
					fauxText("To answer your follow-up about while loops: a while loop checks a condition before each iteration."),
				]);
			},
			() => {
				stepCount++;
				return fauxAssistantMessage([
					fauxToolCall("quiz", {
						question: "What does a while loop check before each iteration?",
						options: [{ label: "Condition" }, { label: "Index" }],
						correctAnswer: "Condition",
						explanation: "It checks the condition.",
						type: "check",
						nodeId: "n1",
					}, { id: "q1" }),
				]);
			},
		]);

		const engine = { model: faux.getModel(), streamFn: faux.streamSimple } as any;
		const req = new Request("http://localhost/api/chat", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ chatId: chat.id, input: { type: "text", text: "Teach me loops" } }),
		});

		const res = await handleChatRequest(req, (opts) => {
			const ctx = {
				chatId: chat.id,
				chatStore: stores.chatStore,
				jobStore: stores.jobStore,
				spawn: () => {},
			};
			return createTeacherAgent(ctx, { ...opts, engine, tools: createTeacherTools(ctx, opts.toolToggles) });
		});
		assert.equal(res.status, 200);
		await res.text();
		await waitForTurn(chat.id);

		const saved = stores.chatStore.getChat(chat.id)!;
		const hasQuiz = saved.messages.some(
			(m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((c: any) => c.type === "toolCall" && c.name === "quiz"),
		);
		assert.equal(hasQuiz, true, `Expected a quiz to be generated, stepCount=${stepCount}`);
		const persistedNudge = saved.messages.some(
			(m) => JSON.stringify(m).includes("You just answered the learner's follow-up question(s)"),
		);
		assert.equal(persistedNudge, false, "Transient nudge must not be persisted to chat record");
	});
});

/**
 * Backend seam tests for Ticket 06:
 * - Paper paragraph side-question anchor (including unread future paragraphs)
 * - Adjacent paragraph context injection
 * - Main 通篇带读 progress untouched & open-quiz spoiler guard preserved
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-paper-side-chat-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { chatStore } = await import("../src/store/chats.ts");
const { createSideChatService } = await import("../src/server/side-chat.ts");
const { composeSideChatInstructions } = await import("../src/agent/side-chat.ts");
const { parseSideAskInput } = await import("../src/core/side-chat.ts");
const { serializeCitation } = await import("../src/core/citations.ts");
import { createFauxCore, fauxAssistantMessage, fauxText, type AssistantMessage, type ToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { PaperDocumentIndex } from "../src/agent/tools/paper-document.ts";
import type { PiEngine } from "../src/agent/models.ts";

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

let seq = 0;
function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop"): LhMessage {
	const base = fauxAssistantMessage("x");
	return { ...base, content, stopReason, id: `msg_a${seq++}` } as LhMessage;
}
const textBlock = (t: string) => ({ type: "text" as const, text: t });
const call = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({
	type: "toolCall",
	id,
	name,
	arguments: args as ToolCall["arguments"],
});

const SAMPLE_DOC: PaperDocumentIndex = {
	title: "Attention Is All You Need",
	pageCount: 3,
	hasPdf: true,
	sections: [
		{ id: "sec-1", title: "1 Introduction", depth: 2, pageStart: 1, pageEnd: 1, paragraphStart: 1, paragraphEnd: 2, images: [] },
		{ id: "sec-2", title: "3 Model Architecture", depth: 2, pageStart: 2, pageEnd: 3, paragraphStart: 3, paragraphEnd: 5, images: [] },
	],
	paragraphs: [
		{ index: 1, id: "p1", page: 1, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "Recurrent models factor computation along symbol positions.", images: [] },
		{ index: 2, id: "p2", page: 1, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "Attention mechanisms allow modeling of dependencies without regard to distance.", images: [] },
		{ index: 3, id: "p3", page: 2, sectionId: "sec-2", sectionTitle: "3 Model Architecture", text: "The encoder is composed of a stack of N = 6 identical layers.", images: [] },
		{ index: 4, id: "p4", page: 2, sectionId: "sec-2", sectionTitle: "3 Model Architecture", text: "Multi-head attention allows the model to jointly attend to information from different representation subspaces.", images: [] },
		{ index: 5, id: "p5", page: 3, sectionId: "sec-2", sectionTitle: "3 Model Architecture", text: "We employ a residual connection around each of the two sub-layers, followed by layer normalization.", images: [] },
	],
	figures: [],
};

async function drainNdjson(response: Response): Promise<Array<Record<string, unknown>>> {
	const raw = await response.text();
	return raw
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean)
		.map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("Paper unread-paragraph side-chat service (Ticket 06)", () => {
	it("creates and continues a side thread on an unread future paragraph with adjacent context, leaving main progress untouched and keeping open-quiz spoiler guard", async () => {
		const capturedContexts: TranscriptContext[] = [];
		const faux = createFauxCore({});
		faux.appendResponses([
			(context) => {
				capturedContexts.push(context);
				return fauxAssistantMessage([fauxText("Multi-head attention projects Q, K, V into h subspaces.")]);
			},
			(context) => {
				capturedContexts.push(context);
				return fauxAssistantMessage([fauxText("Yes, residual connections help gradient flow.")]);
			},
		]);

		const openQuizMessage = assistant(
			[
				textBlock("我们先来看第 1 段。"),
				call("q_open_1", "quiz", {
					type: "check",
					nodeId: "intro",
					question: "Why do recurrent models struggle with parallelization?",
					options: [
						{ label: "Sequential dependency across positions", value: "seq" },
						{ label: "Too many parameters", value: "params" },
					],
					correctIndex: 0,
					explanation: "SECRET_QUIZ_ANSWER_KEY_DO_NOT_LEAK",
				}),
			],
			"toolUse",
		);

		const chat = chatStore.createChat("Attention Paper", "paper", {
			source: { kind: "mineru-cache", cacheKey: `${"a".repeat(64)}_standard`, label: "attention.pdf" },
			status: "ready",
			artifacts: { markdownPath: "/fake/markdown.md", pdfPath: "/fake/paper.pdf", pageCount: 3 },
		});
		chatStore.saveMessages(chat.id, [openQuizMessage]);
		const beforeMessagesJson = JSON.stringify(chatStore.getChat(chat.id)!.messages);

		const engine: PiEngine = {
			model: faux.getModel(),
			streamFn: faux.streamSimple,
		};

		const service = createSideChatService({
			chatStore,
			engineFor: async () => engine,
			instructions: () => composeSideChatInstructions(),
			loadPaper: async () => SAMPLE_DOC,
		});

		const selectedQuote = "jointly attend to information from different representation subspaces";
		const quoteCitation = serializeCitation({
			version: 1,
			chatId: chat.id,
			messageId: "paper_p4",
			text: selectedQuote,
			start: 0,
			end: selectedQuote.length,
			prefix: "",
			suffix: "",
			sourceType: "paper",
			paragraphIndex: 4,
			page: 2,
		});

		const input1 = parseSideAskInput({
			anchor: {
				messageId: "paper_p4",
				partId: "paper_p4-t0",
				blockIndex: 0,
				blockText: selectedQuote,
				sourceType: "paper",
				paragraphId: "p4",
				paragraphIndex: 4,
				page: 2,
			},
			text: "What does different representation subspaces mean?",
			quotes: [selectedQuote],
			quoteCitations: [quoteCitation],
		});

		const res1 = await service.ask(chat.id, input1);
		assert.equal(res1.status, 200);
		const events1 = await drainNdjson(res1);
		const done1 = events1.find((e) => e.type === "done") as { thread: { id: string; messages: unknown[] } } | undefined;
		assert.ok(done1, "expected done event for unread paragraph side question");
		assert.equal(done1.thread.id, "side_paper_p4");

		assert.equal(capturedContexts.length, 1);
		const firstUserTurn = JSON.stringify(capturedContexts[0]!.messages);
		assert.match(firstUserTurn, /Multi-head attention allows the model/, "should inject target paragraph p4");
		assert.match(firstUserTurn, /stack of N = 6 identical layers/, "should inject preceding adjacent paragraph p3");
		assert.match(firstUserTurn, /residual connection around each of the two sub-layers/, "should inject following adjacent paragraph p5");
		assert.doesNotMatch(firstUserTurn, /SECRET_QUIZ_ANSWER_KEY_DO_NOT_LEAK/, "must preserve open-quiz spoiler guard");

		// Follow-up in the same unread-paragraph thread
		const input2 = parseSideAskInput({
			threadId: "side_paper_p4",
			text: "How does p5 relate to this?",
		});
		const res2 = await service.ask(chat.id, input2);
		assert.equal(res2.status, 200);
		const events2 = await drainNdjson(res2);
		const done2 = events2.find((e) => e.type === "done") as { thread: { messages: unknown[] } } | undefined;
		assert.equal(done2?.thread.messages.length, 4);

		// Main 通篇带读 progress (record.messages) must remain completely untouched
		assert.equal(JSON.stringify(chatStore.getChat(chat.id)!.messages), beforeMessagesJson);
	});

	it("supports PDF page provenance anchors (paper_page_2) with page paragraph context", async () => {
		const capturedContexts: TranscriptContext[] = [];
		const faux = createFauxCore({});
		faux.appendResponses([
			(context) => {
				capturedContexts.push(context);
				return fauxAssistantMessage([fauxText("Page 2 introduces the encoder stack.")]);
			},
		]);
		const chat = chatStore.createChat("Attention PDF", "paper", {
			source: { kind: "mineru-cache", cacheKey: `${"b".repeat(64)}_standard`, label: "attention.pdf" },
			status: "ready",
			artifacts: { markdownPath: "/fake/markdown.md", pdfPath: "/fake/paper.pdf", pageCount: 3 },
		});
		const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple };
		const service = createSideChatService({
			chatStore,
			engineFor: async () => engine,
			instructions: () => composeSideChatInstructions(),
			loadPaper: async () => SAMPLE_DOC,
		});

		const quote = "stack of N = 6 identical layers";
		const input = parseSideAskInput({
			anchor: {
				messageId: "paper_page_2",
				partId: "paper_page_2-t0",
				blockIndex: 0,
				blockText: quote,
				sourceType: "paper",
				page: 2,
			},
			text: "Why N=6?",
			quotes: [quote],
		});

		const res = await service.ask(chat.id, input);
		assert.equal(res.status, 200);
		const events = await drainNdjson(res);
		const done = events.find((e) => e.type === "done") as { thread: { id: string } } | undefined;
		assert.equal(done?.thread.id, "side_paper_page_2");
		const promptText = JSON.stringify(capturedContexts[0]!.messages);
		assert.match(promptText, /stack of N = 6 identical layers/);
	});
});

/**
 * Paper side-chat context, Markdown export, and prompt tests (Ticket 03):
 * Exercises sideChatLessonDocument (visible bilingual excerpts + spoiler guard),
 * sessionMarkdown (bilingual excerpts, 精读拆解, inline image captions, 理解检验),
 * and composeInstructions("paper") prompt guidance.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sideChatLessonDocument } from "../src/core/side-chat.ts";
import { sessionMarkdown } from "../src/core/session-markdown.ts";
import { composeInstructions } from "../src/agent/teacher-agent.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

describe("paper side-chat context, Markdown export & prompts (Ticket 03)", () => {
	it("sideChatLessonDocument includes visible bilingual excerpt original + translation and preserves open-quiz spoiler guard", () => {
		const messages: LhMessage[] = [
			{
				id: "m1",
				role: "assistant",
				api: "openai-completions",
				provider: "openrouter",
				model: "test",
				usage,
				stopReason: "toolUse",
				timestamp: 1,
				content: [
					{
						type: "toolCall",
						id: "call_ex",
						name: "paper_bilingual_excerpt",
						arguments: { paragraphStart: 1, paragraphEnd: 1, translations: ["中文对照译文"] },
					},
				],
			},
			{
				id: "m2",
				role: "toolResult",
				toolCallId: "call_ex",
				toolName: "paper_bilingual_excerpt",
				isError: false,
				timestamp: 2,
				content: [{ type: "text", text: "Presented bilingual excerpt p1..p1" }],
				details: {
					paragraphStart: 1,
					paragraphEnd: 1,
					pageStart: 2,
					pageEnd: 2,
					sectionTitle: "2 Method",
					bilingual: true,
					items: [{ id: "p1", page: 2, original: "We scale dot products by 1/sqrt(d_k).", translation: "我们将点积缩放 1/sqrt(d_k)。" }],
				},
			},
			{
				id: "m3",
				role: "assistant",
				api: "openai-completions",
				provider: "openrouter",
				model: "test",
				usage,
				stopReason: "toolUse",
				timestamp: 3,
				content: [
					{ type: "text", text: "**精读拆解**：缩放因子防止点积过大导致梯度消失。" },
					{
						type: "toolCall",
						id: "call_q1",
						name: "quiz",
						arguments: {
							type: "check",
							nodeId: "sec-2",
							question: "Why divide by sqrt(d_k)?",
							options: [
								{ label: "Keep variance stable", value: "var" },
								{ label: "Speed up matrix multiply", value: "speed" },
							],
							correctAnswer: "var",
							explanation: "SECRET_SPOILER_EXPLANATION",
						},
					},
				],
			},
		];

		const doc = sideChatLessonDocument(messages);
		assert.ok(doc.includes("We scale dot products by 1/sqrt(d_k)."), "side-chat doc should include original excerpt");
		assert.ok(doc.includes("我们将点积缩放 1/sqrt(d_k)。"), "side-chat doc should include translated excerpt");
		assert.ok(doc.includes("精读拆解"), "side-chat doc should include prose");
		assert.ok(doc.includes("Why divide by sqrt(d_k)?"), "side-chat doc should include open question prompt");
		assert.ok(!doc.includes("SECRET_SPOILER_EXPLANATION"), "side-chat doc must NOT leak unanswered quiz answer key");
	});

	it("sessionMarkdown exports bilingual excerpts, 精读拆解, inline image captions, and 理解检验", () => {
		const messages: LhMessage[] = [
			{
				id: "m1",
				role: "assistant",
				api: "openai-completions",
				provider: "openrouter",
				model: "test",
				usage,
				stopReason: "toolUse",
				timestamp: 1,
				content: [
					{
						type: "toolCall",
						id: "call_ex",
						name: "paper_bilingual_excerpt",
						arguments: { paragraphStart: 1, paragraphEnd: 1, translations: ["中文对照译文"] },
					},
					{
						type: "toolCall",
						id: "call_img",
						name: "show_image",
						arguments: { path: "/tmp/images/fig1.png", caption: "Figure 1: Transformer Architecture" },
					},
				],
			},
			{
				id: "m2",
				role: "toolResult",
				toolCallId: "call_ex",
				toolName: "paper_bilingual_excerpt",
				isError: false,
				timestamp: 2,
				content: [{ type: "text", text: "Presented bilingual excerpt" }],
				details: {
					paragraphStart: 1,
					paragraphEnd: 1,
					pageStart: 1,
					pageEnd: 1,
					sectionTitle: "1 Intro",
					bilingual: true,
					items: [{ id: "p1", page: 1, original: "Transformer relies solely on attention.", translation: "Transformer 完全依赖注意力机制。" }],
				},
			},
			{
				id: "m3",
				role: "toolResult",
				toolCallId: "call_img",
				toolName: "show_image",
				isError: false,
				timestamp: 3,
				content: [{ type: "text", text: "Shown image" }],
				details: {
					snapshotId: "a".repeat(64),
					mimeType: "image/png",
					path: "/tmp/images/fig1.png",
					caption: "Figure 1: Transformer Architecture",
					width: 100,
					height: 100,
				},
			},
			{
				id: "m4",
				role: "assistant",
				api: "openai-completions",
				provider: "openrouter",
				model: "test",
				usage,
				stopReason: "stop",
				timestamp: 4,
				content: [{ type: "text", text: "**精读拆解**：编码器与解码器均由多层注意力堆叠而成。" }],
			},
			{
				id: "m5",
				role: "toolResult",
				toolCallId: "call_q1",
				toolName: "quiz",
				isError: false,
				timestamp: 5,
				content: [{ type: "text", text: "Answered" }],
				details: {
					questionText: "Does Transformer use recurrence?",
					correct: true,
				},
			},
		];

		const md = sessionMarkdown(messages, { title: "Attention Is All You Need", anchors: false });
		assert.ok(md.includes("Transformer relies solely on attention."), "export should include original excerpt");
		assert.ok(md.includes("Transformer 完全依赖注意力机制。"), "export should include translated excerpt");
		assert.ok(md.includes("Figure 1: Transformer Architecture"), "export should include inline image caption");
		assert.ok(md.includes("**精读拆解**"), "export should include 精读拆解");
		assert.ok(md.includes("Does Transformer use recurrence?"), "export should include 理解检验");
	});

	it("composeInstructions('paper') instructs Agent to call paper_bilingual_excerpt before 精读拆解 and use paper_render_page when needed", () => {
		const prompt = composeInstructions("paper");
		assert.ok(prompt.includes("paper_bilingual_excerpt"), "paper prompt should mention paper_bilingual_excerpt");
		assert.ok(prompt.includes("paper_render_page"), "paper prompt should mention paper_render_page");
	});

	it("composeInstructions('paper') specifies concise inline 定位锚点 ([¶N], [¶N–M], [Fig. X] / [图 X]) while keeping tool sources of truth", () => {
		const prompt = composeInstructions("paper");
		assert.ok(prompt.includes("[¶N]") && prompt.includes("[¶N–M]"), "paper prompt should specify paragraph inline anchor format");
		assert.ok(prompt.includes("[Fig. X]") && prompt.includes("[图 X]"), "paper prompt should specify figure inline anchor format");
		assert.ok(prompt.includes("paper_bilingual_excerpt") && prompt.includes("show_image"), "paper prompt should keep tool calls as source of truth");
	});

	it("sessionMarkdown keeps inline 定位锚点 as clean readable plain text without HTML pollution", () => {
		const messages: LhMessage[] = [
			{
				id: "m-anchor-1",
				role: "assistant",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
				timestamp: 10,
				content: [
					{
						type: "text",
						text: "在 [¶12] 中作者提出核心假设，结合 [¶13–14] 的推导与 [Fig. 1d]（以及 Fig. 1d）的曲线可以看出明显增益。",
					},
				],
			},
		];
		const md = sessionMarkdown(messages, { title: "Anchor Export", anchors: false });
		assert.ok(md.includes("[¶12]"), "should preserve [¶12] as plain text");
		assert.ok(md.includes("[¶13–14]"), "should preserve [¶13–14] as plain text");
		assert.ok(md.includes("[Fig. 1d]"), "should preserve [Fig. 1d] as plain text");
		assert.ok(md.includes("Fig. 1d"), "should preserve Fig. 1d as plain text");
		assert.ok(!/<[a-z][^>]*>/i.test(md), "should not contain HTML tag pollution");
	});
});

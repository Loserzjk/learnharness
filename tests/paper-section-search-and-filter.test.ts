import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	derivePaperDirectoryEntries,
	filterPaperDirectoryEntries,
	filterPaperOutlineSections,
	resolvePaperSessionMessages,
} from "../src/core/paper-outline.ts";
import { searchPaperSectionThreads } from "../src/core/session-find.ts";
import type { PaperOutline, PaperSessionState } from "../src/core/contracts/chat.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

function makeOutline(): PaperOutline {
	return {
		version: 1,
		sections: [
			{ id: "abstract", title: "Abstract", depth: 1, pageStart: 1, pageEnd: 1 },
			{ id: "method", title: "2 Method", depth: 1, pageStart: 2, pageEnd: 4 },
			{ id: "method-encoder", title: "2.1 Encoder", depth: 2, parentId: "method", pageStart: 2, pageEnd: 3 },
			{ id: "method-decoder", title: "2.2 Decoder", depth: 2, parentId: "method", pageStart: 3, pageEnd: 4 },
			{ id: "experiments", title: "3 Experiments", depth: 1, pageStart: 5, pageEnd: 6 },
			{ id: "app-a", title: "Appendix A Proofs", depth: 1, pageStart: 7, pageEnd: 8, source: "appendix" },
		],
	};
}

function makePaperState(): PaperSessionState {
	const outline = makeOutline();
	return {
		source: { kind: "pdf", sourcePath: "/tmp/a.pdf", label: "a.pdf" },
		status: "ready",
		sectionMode: "threads",
		activeSectionId: "overview",
		outline,
		sections: {
			overview: { sectionId: "overview", messages: [], updatedAt: "2026-12-03T00:00:00Z" },
			abstract: { sectionId: "abstract", title: "Abstract", messages: [], updatedAt: "2026-12-03T00:00:00Z" },
			"method-encoder": { sectionId: "method-encoder", title: "2.1 Encoder", messages: [], updatedAt: "2026-12-03T00:00:00Z" },
			"method-decoder": { sectionId: "method-decoder", title: "2.2 Decoder", messages: [], updatedAt: "2026-12-03T00:00:00Z" },
			experiments: { sectionId: "experiments", title: "3 Experiments", messages: [], updatedAt: "2026-12-03T00:00:00Z" },
			"app-a": { sectionId: "app-a", title: "Appendix A Proofs", source: "appendix", messages: [], updatedAt: "2026-12-03T00:00:00Z" },
			synthesis: { sectionId: "synthesis", messages: [], updatedAt: "2026-12-03T00:00:00Z" },
		},
	};
}

it("reopens the active paper thread while preserving empty, archived and legacy histories", () => {
	const paper = makePaperState();
	const saved: LhMessage[] = [{ id: "saved-intro", role: "user", content: "Earlier introduction question", timestamp: 1 }];
	paper.activeSectionId = "abstract";
	paper.sections!.abstract!.messages = saved;
	assert.equal(resolvePaperSessionMessages(paper, []), saved);
	paper.activeSectionId = "method-encoder";
	assert.deepEqual(resolvePaperSessionMessages(paper, saved), [], "an empty section must not borrow another section's messages");
	paper.sections!["old-intro"] = { sectionId: "old-intro", archived: true, messages: saved, updatedAt: "2026-12-04" };
	paper.activeSectionId = "old-intro";
	assert.equal(resolvePaperSessionMessages(paper, []), saved);
	assert.equal(resolvePaperSessionMessages({ ...paper, sectionMode: undefined }, saved), saved);
	assert.equal(resolvePaperSessionMessages(undefined, saved), saved);
});

describe("filterPaperDirectoryEntries & filterPaperOutlineSections", () => {
	it("returns full list on empty/whitespace query, preserves parent group when child matches, and returns empty on no match", () => {
		const entries = derivePaperDirectoryEntries(makeOutline(), makePaperState());

		assert.equal(filterPaperDirectoryEntries(entries, "").length, entries.length);
		assert.equal(filterPaperDirectoryEntries(entries, "   ").length, entries.length);

		// Match child "Encoder" (case-insensitive) -> preserves parent group "2 Method", drops unrelated siblings/sections
		const encoderFiltered = filterPaperDirectoryEntries(entries, "encoder");
		assert.deepEqual(
			encoderFiltered.map((e) => e.id),
			["method", "method-encoder"],
		);

		// Match parent group "Method" -> preserves group and its children
		const methodFiltered = filterPaperDirectoryEntries(entries, "METHOD");
		assert.deepEqual(
			methodFiltered.map((e) => e.id),
			["method", "method-encoder", "method-decoder"],
		);

		// No match -> empty array
		assert.deepEqual(filterPaperDirectoryEntries(entries, "nonexistent-xyz"), []);

		// Outline sections filter (for PaperOutlineDrawer)
		const outlineSections = makeOutline().sections;
		assert.deepEqual(
			filterPaperOutlineSections(outlineSections, "decoder").map((s) => s.id),
			["method", "method-decoder"],
		);
		assert.deepEqual(filterPaperOutlineSections(outlineSections, "nonexistent-xyz"), []);
	});
});

function makeAssistantMsg(
	id: string,
	content: Extract<LhMessage, { role: "assistant" }>["content"],
	stopReason: "stop" | "toolUse" = "stop",
): LhMessage {
	return {
		id,
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason,
		timestamp: Date.now(),
	};
}

describe("searchPaperSectionThreads — cross-section literal search & spoiler guard", () => {
	it("searches across overview, body, appendix, synthesis, and archived sections while excluding tool noise and unanswered check answers", () => {
		const paper = makePaperState();
		paper.sections!.overview!.messages = [
			{ id: "u1", role: "user", content: "Tell me about attention.", timestamp: 1 },
			makeAssistantMsg("a1", [
				{ type: "thinking", thinking: "Internal thinking about secret-thinking-needle" },
				{ type: "toolCall", id: "tc_read", name: "paper_read", arguments: { query: "secret-tool-arg" } },
				{ type: "text", text: "Overview explains scaled dot-product attention." },
			]),
			{
				id: "tr_read",
				role: "toolResult",
				toolCallId: "tc_read",
				toolName: "paper_read",
				content: [{ type: "text", text: "Raw tool output secret-tool-result" }],
				isError: false,
				timestamp: 2,
			},
		];
		paper.sections!["method-encoder"]!.messages = [
			makeAssistantMsg("a2", [
				{ type: "text", text: "Encoder uses multi-head attention (a.b notation)." },
				{
					type: "toolCall",
					id: "tc_quiz_open",
					name: "quiz",
					arguments: {
						question: "Why scale dot-product attention?",
						options: [{ label: "To prevent softmax saturation" }, { label: "To reduce memory" }],
						correctAnswer: "To prevent softmax saturation",
						explanation: "SECRET_HIDDEN_ANSWER_KEY",
					},
				},
			], "toolUse"),
			{
				id: "tr_excerpt",
				role: "toolResult",
				toolCallId: "tc_excerpt",
				toolName: "paper_bilingual_excerpt",
				content: [{ type: "text", text: "ok" }],
				details: {
					paragraphStart: 10,
					paragraphEnd: 10,
					pageStart: 2,
					pageEnd: 2,
					bilingual: true,
					items: [{ id: "p10", page: 2, original: "Self-attention connects all positions.", translation: "自注意力连接所有位置。" }],
				},
				isError: false,
				timestamp: 3,
			},
		];
		paper.sections!.synthesis!.messages = [
			makeAssistantMsg("a3", [{ type: "text", text: "Synthesis recaps attention." }]),
		];
		paper.sections!["old-archived"] = {
			sectionId: "old-archived",
			archived: true,
			title: "Old Section",
			updatedAt: "2026-12-03T00:00:00Z",
			messages: [
				makeAssistantMsg("a4", [{ type: "text", text: "Archived attention note." }]),
			],
		};

		const entries = derivePaperDirectoryEntries(paper.outline, paper);
		const res = searchPaperSectionThreads({
			entries,
			sections: paper.sections,
			activeSectionId: "overview",
			query: "ATTENTION",
		});

		assert.equal(res.groups.length, 4);
		assert.deepEqual(
			res.groups.map((g) => g.sectionId),
			["overview", "method-encoder", "synthesis", "old-archived"],
		);
		assert.equal(res.totalMatches, 7);
		for (const group of res.groups) {
			for (const match of group.matches) {
				assert.equal(match.snippet.slice(match.matchStart, match.matchEnd).toLowerCase(), "attention");
			}
		}

		// Regex metacharacters are literal
		const literalRes = searchPaperSectionThreads({ entries, sections: paper.sections, query: "a.b" });
		assert.equal(literalRes.totalMatches, 1);
		assert.equal(literalRes.groups[0]!.sectionId, "method-encoder");

		// Bilingual excerpt translation is searchable
		const zhRes = searchPaperSectionThreads({ entries, sections: paper.sections, query: "自注意力" });
		assert.equal(zhRes.totalMatches, 1);
		assert.equal(zhRes.groups[0]!.sectionId, "method-encoder");

		// Tool noise & thinking & hidden answer key are NEVER leaked
		assert.equal(searchPaperSectionThreads({ entries, sections: paper.sections, query: "secret-thinking-needle" }).totalMatches, 0);
		assert.equal(searchPaperSectionThreads({ entries, sections: paper.sections, query: "secret-tool-arg" }).totalMatches, 0);
		assert.equal(searchPaperSectionThreads({ entries, sections: paper.sections, query: "secret-tool-result" }).totalMatches, 0);
		assert.equal(searchPaperSectionThreads({ entries, sections: paper.sections, query: "SECRET_HIDDEN_ANSWER_KEY" }).totalMatches, 0);
		// Open question prompt IS visible
		assert.equal(searchPaperSectionThreads({ entries, sections: paper.sections, query: "softmax saturation" }).totalMatches, 1);
	});
});

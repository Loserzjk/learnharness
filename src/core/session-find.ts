import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { citationsToReadableText } from "./citations.ts";
import type { PaperSectionThread } from "./contracts/chat.ts";
import {
	failedOutputCallIds,
	pluginQuestionResultMatches,
	questionCallsOf,
	userFacingTextOf,
	type LhMessage,
} from "./native-messages.ts";
import { parseBilingualExcerptDetails } from "./paper-excerpt.ts";
import type { PaperDirectoryEntry } from "./paper-outline.ts";
import { QUESTION_TOOLS, toolQuestionKind } from "./pending.ts";
import { readPluginQuestionMessageAnnotation } from "./plugin-questions.ts";
import { questionDisplayOptions, type QuestionAnswerData } from "./question-core.ts";
import { parseQuestionInput } from "./tool-parts.ts";

/** Literal, case-insensitive session Find (owner, 2026-10-13). The DOM seam
 * supplies only displayed text; no transcript/Markdown/TeX indexing lives here. */
export interface SessionTextMatch {
	start: number;
	end: number;
}

export function findSessionTextMatches(text: string, query: string): SessionTextMatch[] {
	if (!query) return [];
	// Escape the user's string, never expose regex semantics. RegExp retains
	// ORIGINAL UTF-16 offsets, unlike lowercasing text (İ can change length).
	const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const pattern = new RegExp(literal, "giu");
	return Array.from(text.matchAll(pattern), (m) => ({ start: m.index, end: m.index + m[0].length }));
}

export function stepSessionMatch(index: number, count: number, direction: 1 | -1): number {
	if (!count) return -1;
	return ((index + direction) % count + count) % count;
}

export interface PaperSectionSearchMatch {
	sectionId: string;
	matchIndexInSection: number;
	messageId: string;
	contextOccurrence: number;
	snippet: string;
	matchStart: number;
	matchEnd: number;
}

export interface PaperSectionSearchGroup {
	sectionId: string;
	title: string;
	kind: PaperDirectoryEntry["kind"];
	source?: "body" | "appendix";
	matchCount: number;
	matches: PaperSectionSearchMatch[];
}

export interface PaperSectionSearchResult {
	totalMatches: number;
	groups: PaperSectionSearchGroup[];
}

function pushCleanSegment(out: string[], raw: unknown): void {
	if (typeof raw !== "string") return;
	const readable = citationsToReadableText(raw).replace(/\s+/g, " ").trim();
	if (readable) out.push(readable);
}

function extractOpenQuestionVisibleSegments(out: string[], tool: string, input: unknown, toolCallId: string): void {
	if (!input || typeof input !== "object") return;
	const args = input as Record<string, unknown>;
	pushCleanSegment(out, args.question);
	pushCleanSegment(out, args.details);
	if (tool !== "explain" && tool !== "recall") {
		const parsed = parseQuestionInput(tool, input);
		if (parsed && "options" in parsed) {
			const { options } = questionDisplayOptions(parsed.options, toolQuestionKind(tool), parsed.multiSelect === true, toolCallId);
			for (const opt of options) pushCleanSegment(out, opt.label);
		}
	}
}

function extractAnsweredQuestionVisibleSegments(out: string[], result: ToolResultMessage): void {
	const answer = result.details as QuestionAnswerData | undefined;
	if (!answer || typeof answer !== "object" || typeof answer.questionText !== "string") return;
	pushCleanSegment(out, answer.readingThinking);
	pushCleanSegment(out, answer.questionText);
	if (answer.options) {
		for (const opt of answer.options) pushCleanSegment(out, opt.label);
	}
	pushCleanSegment(out, answer.other);
	pushCleanSegment(out, answer.text);
	pushCleanSegment(out, answer.thinking ?? answer.note);
	pushCleanSegment(out, answer.explanation);
	pushCleanSegment(out, answer.committed);
}

/** Extract only learner-visible prose, excerpts, and visible question/answer
 *  text from a section's native messages. Never exposes thinking blocks,
 *  internal tool arguments/results, or unanswered check-question answers. */
function extractSearchableSectionSegments(messages: readonly LhMessage[]): Array<{ text: string; messageId: string }> {
	if (messages.length === 0) return [];
	const segments: Array<{ text: string; messageId: string }> = [];
	const callOwners = new Map<string, string>();
	for (const message of messages) if (message.role === "assistant") {
		for (const block of message.content) if (block.type === "toolCall") callOwners.set(block.id, message.id);
	}
	const failedOutputs = failedOutputCallIds(messages);
	const openQuestions = new Set(questionCallsOf(messages).filter((c) => c.status === "answerable").map((c) => c.toolCallId));

	for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
		const m = messages[messageIndex]!;
		const out: string[] = [];
		if (m.role === "user") {
			for (const text of userFacingTextOf(m.content)) pushCleanSegment(out, text);
		} else if (m.role === "assistant") {
			for (const text of userFacingTextOf(m.content, failedOutputs)) pushCleanSegment(out, text);
			for (let contentIndex = 0; contentIndex < m.content.length; contentIndex++) {
				const block = m.content[contentIndex]!;
				if (block.type !== "toolCall") continue;
				const annotation = readPluginQuestionMessageAnnotation(m, contentIndex);
				if (annotation.status === "posed") {
					const occurrence = { messageId: m.id, contentIndex, toolCallId: block.id, toolName: block.name };
					const hasResult = messages.slice(messageIndex + 1).some((res) => pluginQuestionResultMatches(res, occurrence, annotation));
					if (!hasResult) {
						pushCleanSegment(out, annotation.snapshot.input.question);
					}
					continue;
				}
				if (openQuestions.has(block.id)) {
					extractOpenQuestionVisibleSegments(out, block.name, block.arguments, block.id);
				}
			}
		} else if (m.role === "toolResult") {
			const result = m as ToolResultMessage;
			if (result.isError) continue;
			if (result.toolName === "paper_bilingual_excerpt") {
				const excerpt = parseBilingualExcerptDetails(result.details);
				if (excerpt) {
					for (const item of excerpt.items) {
						pushCleanSegment(out, item.original);
						if (excerpt.bilingual) pushCleanSegment(out, item.translation);
					}
				}
			} else if ((QUESTION_TOOLS as readonly string[]).includes(result.toolName)) {
				extractAnsweredQuestionVisibleSegments(out, result);
			}
		}
		for (const text of out) segments.push({ text, messageId: m.role === "toolResult" ? (callOwners.get(m.toolCallId) ?? m.id) : m.id });
	}
	return segments;
}

const SNIPPET_BEFORE = 32;
const SNIPPET_AFTER = 48;

function buildSnippet(segment: string, start: number, end: number): { snippet: string; matchStart: number; matchEnd: number } {
	const sliceStart = Math.max(0, start - SNIPPET_BEFORE);
	const sliceEnd = Math.min(segment.length, end + SNIPPET_AFTER);
	const prefix = sliceStart > 0 ? "…" : "";
	const suffix = sliceEnd < segment.length ? "…" : "";
	const snippet = prefix + segment.slice(sliceStart, sliceEnd) + suffix;
	const matchStart = prefix.length + (start - sliceStart);
	const matchEnd = matchStart + (end - start);
	return { snippet, matchStart, matchEnd };
}

export function searchPaperSectionThreads(params: {
	entries: readonly PaperDirectoryEntry[];
	sections: Record<string, PaperSectionThread> | undefined;
	activeSectionId?: string;
	activeMessages?: readonly LhMessage[];
	query: string;
}): PaperSectionSearchResult {
	const { entries, sections, activeSectionId, activeMessages, query } = params;
	if (!query) return { totalMatches: 0, groups: [] };

	const groups: PaperSectionSearchGroup[] = [];
	let totalMatches = 0;

	for (const entry of entries) {
		if (!entry.clickable) continue;
		const messages =
			entry.id === activeSectionId && activeMessages
				? activeMessages
				: (sections?.[entry.id]?.messages ?? []);
		const segments = extractSearchableSectionSegments(messages);
		if (segments.length === 0) continue;

		const matches: PaperSectionSearchMatch[] = [];
		const occurrences = new Map<string, number>();
		for (const segment of segments) {
			for (const m of findSessionTextMatches(segment.text, query)) {
				const { snippet, matchStart, matchEnd } = buildSnippet(segment.text, m.start, m.end);
				const occurrenceKey = JSON.stringify([segment.messageId, snippet, matchStart]);
				const contextOccurrence = occurrences.get(occurrenceKey) ?? 0;
				occurrences.set(occurrenceKey, contextOccurrence + 1);
				matches.push({
					sectionId: entry.id,
					matchIndexInSection: matches.length,
					messageId: segment.messageId,
					contextOccurrence,
					snippet,
					matchStart,
					matchEnd,
				});
			}
		}
		if (matches.length > 0) {
			totalMatches += matches.length;
			groups.push({
				sectionId: entry.id,
				title: entry.title,
				kind: entry.kind,
				source: entry.source,
				matchCount: matches.length,
				matches,
			});
		}
	}

	return { totalMatches, groups };
}

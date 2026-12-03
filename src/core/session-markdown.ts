/**
 * Session → markdown — the ONE formatting engine (owner ruling 2026-09-27).
 *
 * The extractor's view of a teaching session and the future user-facing
 * session export share this engine: a session is rendered as clean,
 * readable markdown — speaker headers, quiz/check-in blocks, tool notes —
 * with optional message-id anchors. Since the submit-schema slim
 * (2026-09-28) propositions no longer report message ids — the extractor
 * renders anchorless and provenance is chat-level — so the anchors today
 * serve only the future user-facing export; `anchors: false` mints the
 * same document without them.
 *
 * Pure core: native messages in (LhMessage), string out. Content parity
 * with the coverage line builder (core/coverage.ts messageViewLines) is
 * deliberate — every message that produces view lines produces a markdown
 * block, in the same order — but the formats are SEPARATE by design
 * (2026-09-27): coverage fingerprints hash the line format and stay stable
 * (no mass re-extraction when presentation changes); markdown is
 * presentation. A failed tool call renders nothing (retry context, not
 * learning evidence); custom markers are invisible, same as the view.
 */

import { citationsToReadableText } from "./citations.ts";
import { formatBilingualExcerptMarkdown, parseBilingualExcerptDetails } from "./paper-excerpt.ts";
import type { LhMessage } from "./native-messages.ts";
import {
	failedOutputCallIds,
	PRACTICE_CONCLUDE_TOOL,
	PRACTICE_PROBLEM_TOOL,
	problemInputForConclude,
	SEND_TO_USER_TOOL,
	userFacingTextOf,
	pluginQuestionResultMatches,
} from "./native-messages.ts";
import { readPluginQuestionMessageAnnotation, readPluginQuestionAnswer, readPluginQuestionCancellation } from "./plugin-questions.ts";
import { readPluginProblemSnapshot, readPluginProblemSubmission, pluginProblemById } from "./plugin-problems.ts";
import type { DemoResult, SteerDetails, VisualResult } from "./contracts/jobs.ts";
import type { ToolResultMessage } from "@earendil-works/pi-ai";

/** The practice join context (owner-approved, 2026-10-06 export round):
 *  practice tool RESULTS are acks — the statement, outcome, and verdict
 *  all live in the assistant's call arguments, and the model solution
 *  commits at POSE time. The markdown blocks join them the same way the
 *  view seam folds cards (clean-only: a refused pose's result is errored
 *  and renders nothing before this join is ever reached). */
export interface MarkdownContext {
	messages: ReadonlyArray<LhMessage>;
	/** toolCallId → the call part's name + arguments. */
	calls: Map<string, { name: string; args: Record<string, unknown> | undefined }>;
	failedOutputCalls?: ReadonlySet<string>;
	deliveredSteerCalls?: ReadonlySet<string>;
}

function markdownContext(messages: ReadonlyArray<LhMessage>): MarkdownContext {
	const calls: MarkdownContext["calls"] = new Map();
	const deliveredSteerCalls = new Set<string>();
	for (const message of messages) {
		if ((message as { role?: string }).role === "custom" && (message as { customType?: string }).customType === "subagent-steer") {
			const details = (message as { details?: Partial<SteerDetails> }).details;
			if ((details?.kind === "demo" || details?.kind === "visual") && typeof details.toolCallId === "string" && details.toolCallId) {
				deliveredSteerCalls.add(details.toolCallId);
			}
			continue;
		}
		if ((message as { role?: string }).role !== "assistant") continue;
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			const block = part as { type?: string; id?: string; name?: string; arguments?: unknown };
			if (block.type === "toolCall" && typeof block.id === "string") {
				calls.set(block.id, {
					name: typeof block.name === "string" ? block.name : "",
					args: (block.arguments ?? undefined) as Record<string, unknown> | undefined,
				});
			}
		}
	}
	return { messages, calls, failedOutputCalls: failedOutputCallIds(messages), deliveredSteerCalls };
}

function excerptText(text: string, maxChars: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= maxChars) return trimmed;
	return `${trimmed.slice(0, maxChars).trimEnd()}\n… (truncated)`;
}

function briefTitle(callArgs: Record<string, unknown> | undefined, fallback: string): string {
	const title = typeof callArgs?.title === "string" ? callArgs.title.trim() : "";
	if (title) return title;
	const brief = typeof callArgs?.brief === "string" ? callArgs.brief.replace(/\s+/g, " ").trim() : "";
	if (!brief) return fallback;
	return brief.length > 80 ? `${brief.slice(0, 77).trimEnd()}...` : brief;
}

function formatVisualMarkdown(
	visual: Partial<VisualResult>,
	callArgs?: Record<string, unknown>,
): { heading: string; body: string[] } {
	const specTitle =
		visual.spec && "title" in visual.spec && typeof visual.spec.title === "string" && visual.spec.title.trim()
			? visual.spec.title.trim()
			: "";
	const title = specTitle || briefTitle(callArgs, "Visual Figure");
	const heading = `Visual: ${title}`;
	const svg = typeof visual.svg === "string" ? visual.svg.trim() : "";
	if (!svg) {
		return { heading, body: [visual.notes?.trim() || "Visual generation failed."] };
	}
	const body: string[] = [];
	const engine = visual.renderMeta?.engine ?? visual.spec?.kind;
	if (engine) body.push(`**Engine:** ${engine}`);
	if (visual.image?.path) {
		body.push(`**Source:** ${visual.image.path}${visual.image.page !== undefined ? ` (page ${visual.image.page})` : ""}`);
	}
	if (typeof visual.notes === "string" && visual.notes.trim()) {
		body.push(`**Notes:** ${visual.notes.trim()}`);
	}
	if (visual.spec) {
		body.push(`\`\`\`json\n${excerptText(JSON.stringify(visual.spec, null, 2), 2000)}\n\`\`\``);
	} else {
		body.push(`\`\`\`svg\n${excerptText(svg, 1200)}\n\`\`\``);
	}
	return { heading, body };
}

function formatDemoMarkdown(
	demo: Partial<DemoResult>,
	callArgs?: Record<string, unknown>,
): { heading: string; body: string[] } {
	const title = (typeof demo.title === "string" && demo.title.trim()) || briefTitle(callArgs, "Interactive Demo");
	const heading = `Interactive Demo: ${title}`;
	const html = typeof demo.html === "string" ? demo.html.trim() : "";
	if (!html) {
		return { heading, body: [demo.notes?.trim() || "Interactive demo failed."] };
	}
	const body: string[] = [];
	if (Array.isArray(demo.kits) && demo.kits.length > 0) {
		body.push(`**Kits:** ${demo.kits.join(", ")}`);
	}
	if (typeof demo.notes === "string" && demo.notes.trim()) {
		body.push(`**Notes:** ${demo.notes.trim()}`);
	}
	body.push(`\`\`\`html\n${excerptText(html, 1600)}\n\`\`\``);
	return { heading, body };
}

/** solvedWithHints → "Solved with hints" — the outcome enum reads as prose. */
function outcomeLabel(outcome: string): string {
	const spaced = outcome.replace(/([a-z])([A-Z])/g, (_, lo: string, hi: string) => `${lo} ${hi.toLowerCase()}`);
	return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** One tool result's learner-visible outcome, rendered as body lines. */
function toolResultBody(result: ToolResultMessage, ctx?: MarkdownContext): { heading: string; body: string[] } {
	const pluginAnswer = readPluginQuestionAnswer(result.details);
	const cancellation = readPluginQuestionCancellation(result.details);
	if (pluginAnswer || cancellation) {
		const bound = ctx?.messages.some(message => message.role === "assistant" && Array.isArray(message.content) && message.content.some((block, contentIndex) => {
			if (block.type !== "toolCall") return false;
			const annotation = readPluginQuestionMessageAnnotation(message, contentIndex);
			return annotation.status !== "absent" && pluginQuestionResultMatches(result as LhMessage, { messageId: message.id, contentIndex, toolCallId: block.id, toolName: block.name }, annotation);
		}));
		if (!bound) return { heading: "Question", body: ["Question unavailable"] };
		if (cancellation) return { heading: "Question", body: ["The question was cancelled without a learner answer."] };
		const body = [`**Answer:** ${typeof pluginAnswer!.answer === "string" ? pluginAnswer!.answer : JSON.stringify(pluginAnswer!.answer)}`];
		if (pluginAnswer!.thinking !== undefined) body.push(`**Thinking:** ${pluginAnswer!.thinking}`);
		if (pluginAnswer!.readingThinking !== undefined) body.push(`**Reading thinking:** ${pluginAnswer!.readingThinking}`);
		return { heading: "Learner answer", body };
	}
	const out = result.details as
		| Partial<{
				questionText: string;
				correct: boolean;
				dontKnow: boolean;
				note: string;
				text: string;
				answers: string[];
				other: string;
				dismissed: boolean;
		  }>
		| undefined;

	if (
		result.toolName === "quiz" ||
		result.toolName === "probe" ||
		result.toolName === "explain" ||
		result.toolName === "recall"
	) {
		const heading =
			result.toolName === "quiz"
				? "Quiz"
				: result.toolName === "probe"
					? "Probe"
					: result.toolName === "recall"
						? "Recall"
						: "Recall check"; // explain — the teach free-recall name
		const question = typeof out?.questionText === "string" && out.questionText ? out.questionText : "(no question text)";
		const body = [`**Q:** ${question}`];
		if (out?.dismissed === true) body.push("The learner skipped this check.");
		else if (out?.dontKnow === true) body.push("The learner did not know.");
		else if (out?.correct === true) body.push("The learner answered correctly.");
		else if (out?.correct === false) body.push("The learner answered incorrectly.");
		else if (typeof out?.text === "string" && out.text.trim()) body.push(`The learner answered in his own words: ${out.text.trim()}`);
		if (typeof out?.note === "string" && out.note) body.push(`*(his thinking: ${out.note})*`);
		return { heading, body };
	}

	const pluginProblem = readPluginProblemSnapshot((result.details as { pluginProblem?: unknown } | undefined)?.pluginProblem);
	if (pluginProblem && ctx && pluginProblemById(ctx.messages, pluginProblem.problemId)) {
		return { heading: "Problem", body: [pluginProblem.input.statement] };
	}
	if (ctx !== undefined && result.toolName === PRACTICE_PROBLEM_TOOL) {
		const statement = ctx.calls.get(result.toolCallId)?.args?.statement;
		return {
			heading: "Problem",
			body: [typeof statement === "string" && statement.trim() ? statement.trim() : "(no statement)"],
		};
	}

	if (ctx !== undefined && result.toolName === PRACTICE_CONCLUDE_TOOL) {
		const args = ctx.calls.get(result.toolCallId)?.args;
		const outcome = typeof args?.outcome === "string" && args.outcome.trim() ? args.outcome.trim() : "";
		const verdict = typeof args?.verdict === "string" && args.verdict.trim() ? args.verdict.trim() : undefined;
		if (outcome === "dismissed") return { heading: "Concluded", body: ["The learner skipped this problem."] };
		const label = outcome !== "" ? `**${outcomeLabel(outcome)}.**` : "**Concluded.**";
		const body = [verdict !== undefined ? `${label} ${verdict}` : label];
		// The reveal (owner round, 2026-10-05): the solution committed at
		// pose time — the newest cleanly-posed problem before this conclude.
		const input = problemInputForConclude(ctx.messages, result.toolCallId);
		const solution = typeof input?.modelSolution === "string" && input.modelSolution.trim() ? input.modelSolution.trim() : undefined;
		if (solution !== undefined) body.push(`> **Model solution**\n>\n> ${solution.replace(/\n/g, "\n> ")}`);
		return { heading: "Concluded", body };
	}

	if (result.toolName === "ask_user_question") {
		const question = typeof out?.questionText === "string" && out.questionText ? out.questionText : "(no question text)";
		const body = [`**Q:** ${question}`];
		const chosen = [
			...(Array.isArray(out?.answers) ? out!.answers! : []),
			...(typeof out?.other === "string" && out.other.trim() ? [out.other.trim()] : []),
		];
		if (typeof out?.text === "string" && out.text.trim()) body.push(`The learner answered: ${out.text.trim()}`);
		else if (chosen.length > 0) body.push(`The learner chose: ${chosen.join(", ")}`);
		else if (out?.dismissed === true) body.push("The learner skipped this question.");
		if (typeof out?.note === "string" && out.note) body.push(`*(his thinking: ${out.note})*`);
		return { heading: "Question", body };
	}

	if (result.toolName === "paper_bilingual_excerpt") {
		const excerpt = parseBilingualExcerptDetails(result.details);
		if (excerpt) {
			return {
				heading: excerpt.bilingual ? "Bilingual Excerpt" : "Original Excerpt",
				body: [formatBilingualExcerptMarkdown(excerpt)],
			};
		}
	}

	if (result.toolName === "show_image") {
		const imgDetails = result.details as { path?: unknown; caption?: unknown } | undefined;
		const callArgs = ctx?.calls.get(result.toolCallId)?.args;
		const imgPath =
			typeof imgDetails?.path === "string" && imgDetails.path.trim()
				? imgDetails.path.trim()
				: typeof callArgs?.path === "string" && callArgs.path.trim()
					? callArgs.path.trim()
					: "";
		const caption =
			typeof imgDetails?.caption === "string" && imgDetails.caption.trim()
				? imgDetails.caption.trim()
				: typeof callArgs?.caption === "string" && callArgs.caption.trim()
					? callArgs.caption.trim()
					: undefined;
		if (imgPath) {
			return {
				heading: "Figure",
				body: [`![${caption ?? "Figure"}](${imgPath})`],
			};
		}
	}

	if (result.toolName === "visual") {
		return formatVisualMarkdown((result.details ?? {}) as Partial<VisualResult>, ctx?.calls.get(result.toolCallId)?.args);
	}

	if (result.toolName === "demo") {
		const callArgs = ctx?.calls.get(result.toolCallId)?.args;
		const demo = result.details as Partial<DemoResult> | undefined;
		if (demo && typeof demo.html === "string") {
			return formatDemoMarkdown(demo, callArgs);
		}
		const title = briefTitle(callArgs, "Interactive Demo");
		return { heading: `Interactive Demo: ${title}`, body: [`Dispatched: **${title}**`] };
	}

	// Parity with the line builder: other clean tool results are one line.
	return { heading: "Tool", body: [`*${result.toolName} result delivered*`] };
}

/**
 * ONE message as a markdown block — `null` when the message renders
 * nothing (a failed tool call, a bare marker, an empty text part set).
 * `mid` is the provenance anchor shown when `anchors` is on.
 */
export function messageMarkdown(
	message: LhMessage,
	mid: string,
	anchors = true,
	ctx?: MarkdownContext,
): string | null {
	const role = (message as { role?: string }).role;
	const anchor = anchors ? ` · ${mid}` : "";
	const parts: string[] = [];

	if (message.role === "custom" && message.customType === "plugin-problem-submission") {
		const submitted = readPluginProblemSubmission(message.details);
		if (submitted) parts.push(`### Learner${anchor}\n\n\`\`\`json\n${JSON.stringify({ submission: submitted.submission, thinking: submitted.thinking, ...(submitted.processing ? { processing: submitted.processing } : {}) }, null, 2)}\n\`\`\``);
	} else if (message.role === "custom" && message.customType === "subagent-steer") {
		const details = message.details as Partial<SteerDetails> | undefined;
		if (!details?.aborted && details?.kind === "demo" && details.result) {
			const { heading, body } = formatDemoMarkdown(
				details.result as Partial<DemoResult>,
				details.toolCallId ? ctx?.calls.get(details.toolCallId)?.args : undefined,
			);
			parts.push(`### ${heading}${anchor}\n\n${citationsToReadableText(body.join("\n\n"))}`);
		} else if (!details?.aborted && details?.kind === "visual" && details.result) {
			const { heading, body } = formatVisualMarkdown(
				details.result as Partial<VisualResult>,
				details.toolCallId ? ctx?.calls.get(details.toolCallId)?.args : undefined,
			);
			parts.push(`### ${heading}${anchor}\n\n${citationsToReadableText(body.join("\n\n"))}`);
		}
	} else if (role === "user") {
		for (const text of userFacingTextOf((message as { content: unknown }).content)) {
			parts.push(`### Learner${anchor}\n\n${citationsToReadableText(text).trim()}`);
		}
	} else if (role === "assistant") {
		for (const text of userFacingTextOf((message as { content: unknown }).content, ctx?.failedOutputCalls ?? failedOutputCallIds([message]))) {
			parts.push(`### Teacher${anchor}\n\n${text.trim()}`);
		}
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const [contentIndex, block] of message.content.entries()) {
				if (block.type !== "toolCall") continue;
				const annotation = readPluginQuestionMessageAnnotation(message, contentIndex);
				if (annotation.status === "posed") parts.push(`### Question${anchor}\n\n${annotation.snapshot.input.question}`);
			}
		}
	} else if (role === "toolResult") {
		const result = message as ToolResultMessage;
		if (result.isError || result.toolName === SEND_TO_USER_TOOL) return null; // retry context or output ack, not learning evidence
		if (result.toolName === "demo" && ctx?.deliveredSteerCalls?.has(result.toolCallId)) {
			const details = result.details as Partial<DemoResult> | undefined;
			if (!details || typeof details.html !== "string") return null;
		}
		const { heading, body } = toolResultBody(result, ctx);
		parts.push(`### ${heading}${anchor}\n\n${citationsToReadableText(body.join("\n\n"))}`);
	}

	// custom markers are invisible, same as the extraction view.
	return parts.length > 0 ? parts.join("\n\n") : null;
}

/**
 * A whole session (or one extraction BATCH — same engine, subset of
 * messages) as one markdown document. Blocks render in message order;
 * messages that render nothing are skipped silently. The optional title
 * mints the document header (`# <title>`).
 */
export function sessionMarkdown(
	messages: ReadonlyArray<LhMessage>,
	opts: { title?: string; anchors?: boolean } = {},
): string {
	const blocks: string[] = [];
	if (opts.title !== undefined && opts.title.length > 0) blocks.push(`# ${opts.title}`);
	const ctx = markdownContext(messages);
	for (const message of messages) {
		const block = messageMarkdown(message, (message as { id?: string }).id ?? "", opts.anchors ?? true, ctx);
		if (block !== null) blocks.push(block);
	}
	return blocks.join("\n\n");
}

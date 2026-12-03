/**
 * Paper deep-reading hierarchical outline & explicit progress derivation.
 *
 * Pure, browser-safe (no node deps). Decoupled from Teach's Mermaid PlanTree:
 * - `createPaperOutline` validates hierarchical sections (even for unnumbered
 *   or irregular headings) and stamps an incrementing version.
 * - `derivePaperOutlineStatuses` / `derivePaperOutlineStatusesLh` derive
 *   `visited` / `current` / `upcoming` sequentially from explicit
 *   `paper_advance_section` calls in the transcript, so sections without
 *   quizzes still light up and revisiting a section preserves prior visited
 *   records.
 */

import type { ChatKind, PaperOutline, PaperOutlineSection, PaperSessionStatus } from "./contracts/chat.ts";
import type { LhMessage } from "./native-messages.ts";

export type PaperSectionStatus = "current" | "visited" | "upcoming";

export class PaperOutlineError extends Error {}

const SECTION_ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;

export function createPaperOutline(
	rawSections: readonly PaperOutlineSection[],
	previousVersion = 0,
): PaperOutline {
	if (!Array.isArray(rawSections) || rawSections.length === 0) {
		throw new PaperOutlineError("Outline must include at least one section.");
	}

	const normalized: PaperOutlineSection[] = [];
	const seen = new Set<string>();

	for (const raw of rawSections) {
		const id = typeof raw.id === "string" ? raw.id.trim() : "";
		if (!id || !SECTION_ID_RE.test(id)) {
			throw new PaperOutlineError(
				`Invalid section id "${raw.id}" — use a non-empty slug (letters, digits, '.', '_', '-').`,
			);
		}
		if (seen.has(id)) {
			throw new PaperOutlineError(`Duplicate section id "${id}" — section ids must be unique.`);
		}
		seen.add(id);

		const title = typeof raw.title === "string" ? raw.title.trim() : "";
		if (!title) {
			throw new PaperOutlineError(`Section "${id}" needs a non-empty title.`);
		}

		if (typeof raw.depth !== "number" || !Number.isInteger(raw.depth) || raw.depth < 1 || raw.depth > 6) {
			throw new PaperOutlineError(`Section "${id}" depth must be an integer between 1 and 6.`);
		}

		const parentId = typeof raw.parentId === "string" && raw.parentId.trim() ? raw.parentId.trim() : undefined;
		if (parentId === id) {
			throw new PaperOutlineError(`Section "${id}" cannot have itself as parentId.`);
		}

		if (raw.pageStart !== undefined && (!Number.isInteger(raw.pageStart) || raw.pageStart < 1)) {
			throw new PaperOutlineError(`Section "${id}" pageStart must be a positive integer.`);
		}
		if (raw.pageEnd !== undefined && (!Number.isInteger(raw.pageEnd) || raw.pageEnd < 1)) {
			throw new PaperOutlineError(`Section "${id}" pageEnd must be a positive integer.`);
		}
		if (raw.pageStart !== undefined && raw.pageEnd !== undefined && raw.pageEnd < raw.pageStart) {
			throw new PaperOutlineError(`Section "${id}" pageEnd (${raw.pageEnd}) cannot be less than pageStart (${raw.pageStart}).`);
		}

		const source = raw.source ?? "body";
		if (source !== "body" && source !== "appendix") {
			throw new PaperOutlineError(`Section "${id}" source must be "body" or "appendix".`);
		}

		normalized.push({
			id,
			title,
			depth: raw.depth,
			...(parentId !== undefined ? { parentId } : {}),
			...(raw.pageStart !== undefined ? { pageStart: raw.pageStart } : {}),
			...(raw.pageEnd !== undefined ? { pageEnd: raw.pageEnd } : {}),
			source,
		});
	}

	const byId = new Map(normalized.map((s) => [s.id, s]));
	for (const sec of normalized) {
		if (sec.parentId && !byId.has(sec.parentId)) {
			throw new PaperOutlineError(`Section "${sec.id}" references unknown parentId "${sec.parentId}".`);
		}
		// Cycle check along parentId chain
		const chain = new Set<string>([sec.id]);
		let cursor = sec.parentId;
		while (cursor) {
			if (chain.has(cursor)) {
				throw new PaperOutlineError(`Cycle detected in parentId chain involving "${cursor}".`);
			}
			chain.add(cursor);
			cursor = byId.get(cursor)?.parentId;
		}
	}

	return {
		version: Math.max(0, Math.floor(previousVersion)) + 1,
		sections: normalized,
	};
}

/** Render the hierarchical reading route verbatim with visited/current/upcoming
 *  statuses derived from the transcript (for paper compaction snapshots). */
export function paperOutlineToText(outline: PaperOutline | undefined, messages: readonly LhMessage[]): string | null {
	if (!outline || outline.sections.length === 0) return null;
	const statuses = derivePaperOutlineStatusesLh(outline, messages);
	const lines: string[] = [];
	for (const sec of outline.sections) {
		const status = derivedPaperSectionStatus(statuses, sec.id);
		const indent = "  ".repeat(Math.max(0, sec.depth - 1));
		const meta: string[] = [sec.id];
		if (sec.pageStart !== undefined) {
			meta.push(
				sec.pageEnd !== undefined && sec.pageEnd !== sec.pageStart
					? `pp. ${sec.pageStart}-${sec.pageEnd}`
					: `p. ${sec.pageStart}`,
			);
		}
		if (sec.source === "appendix") meta.push("appendix");
		lines.push(`${indent}- [${status}] ${sec.title} (${meta.join(", ")})`);
	}
	return lines.join("\n");
}

interface PartsCarrier {
	id?: string;
	parts: Array<{ type: string; state?: string; input?: unknown; output?: unknown }>;
}

export interface DerivedPaperOutlineStatuses {
	current: string | null;
	visited: ReadonlySet<string>;
}

export function derivedPaperSectionStatus(
	statuses: DerivedPaperOutlineStatuses,
	sectionId: string,
): PaperSectionStatus {
	if (statuses.current === sectionId) return "current";
	if (statuses.visited.has(sectionId)) return "visited";
	return "upcoming";
}

export function isPaperOutlineComplete(
	outline: PaperOutline | undefined,
	statuses: DerivedPaperOutlineStatuses,
): boolean {
	if (!outline || outline.sections.length === 0) return false;
	if (statuses.current !== null) return false;
	return outline.sections.every((s) => statuses.visited.has(s.id));
}

export function isPaperContinueReady(state: {
	kind?: ChatKind;
	paperStatus?: PaperSessionStatus;
	hasPendingQuestion: boolean;
	busy: boolean;
	compacting: boolean;
	hasAssistantTurn: boolean;
	outline?: PaperOutline;
	statuses?: DerivedPaperOutlineStatuses;
}): boolean {
	if (state.kind !== "paper" || state.paperStatus !== "ready") return false;
	if (state.hasPendingQuestion || state.busy || state.compacting || !state.hasAssistantTurn) return false;
	if (state.outline && state.statuses && isPaperOutlineComplete(state.outline, state.statuses)) {
		return false;
	}
	return true;
}

function applyAdvanceEvent(
	state: { current: string | null; visited: Set<string> },
	validIds: ReadonlySet<string>,
	sectionId: unknown,
	action: unknown,
): void {
	if (typeof sectionId !== "string" || !validIds.has(sectionId)) return;
	if (action === "complete") {
		if (state.current !== null && state.current !== sectionId) {
			state.visited.add(state.current);
		}
		state.visited.add(sectionId);
		state.current = null;
		return;
	}
	// Default action: "enter"
	if (state.current !== null && state.current !== sectionId) {
		state.visited.add(state.current);
	}
	state.current = sectionId;
}

export function derivePaperOutlineStatuses(
	outline: PaperOutline,
	messages: readonly PartsCarrier[],
): DerivedPaperOutlineStatuses {
	const validIds = new Set(outline.sections.map((s) => s.id));
	const state: { current: string | null; visited: Set<string> } = {
		current: null,
		visited: new Set<string>(),
	};

	for (const m of messages) {
		for (const part of m.parts) {
			if (part.type !== "tool-paper_advance_section") continue;
			if (part.state === "output-error") continue;
			const input = part.input as { sectionId?: unknown; action?: unknown } | undefined;
			const output = part.output as { sectionId?: unknown; action?: unknown; ok?: unknown } | undefined;
			if (output && output.ok === false) continue;
			const sectionId = output?.sectionId ?? input?.sectionId;
			const action = output?.action ?? input?.action;
			applyAdvanceEvent(state, validIds, sectionId, action);
		}
	}

	return state;
}

/**
 * Map each sectionId in the outline to the assistant message id where its
 * explanation lives (`paper_advance_section` with `action: "enter"` preferred;
 * falls back to the first non-error `paper_advance_section` call if only
 * `"complete"` was recorded).
 */
export function derivePaperSectionMessageIds(
	outline: PaperOutline,
	messages: readonly PartsCarrier[],
): ReadonlyMap<string, string> {
	const validIds = new Set(outline.sections.map((s) => s.id));
	const result = new Map<string, string>();

	for (const m of messages) {
		if (!m.id) continue;
		for (const part of m.parts) {
			if (part.type !== "tool-paper_advance_section") continue;
			if (part.state === "output-error") continue;
			const input = part.input as { sectionId?: unknown; action?: unknown } | undefined;
			const output = part.output as { sectionId?: unknown; action?: unknown; ok?: unknown } | undefined;
			if (output && output.ok === false) continue;
			const sectionId = output?.sectionId ?? input?.sectionId;
			const action = output?.action ?? input?.action;
			if (typeof sectionId !== "string" || !validIds.has(sectionId)) continue;
			if (action !== "complete" || !result.has(sectionId)) {
				result.set(sectionId, m.id);
			}
		}
	}

	return result;
}

export function derivePaperOutlineStatusesLh(
	outline: PaperOutline,
	messages: readonly LhMessage[],
): DerivedPaperOutlineStatuses {
	const validIds = new Set(outline.sections.map((s) => s.id));
	const errorCallIds = new Set<string>();
	for (const m of messages) {
		if (m.role === "toolResult" && m.toolName === "paper_advance_section" && m.isError) {
			errorCallIds.add(m.toolCallId);
		}
	}

	const state: { current: string | null; visited: Set<string> } = {
		current: null,
		visited: new Set<string>(),
	};

	for (const m of messages) {
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const block of m.content) {
			if (block.type !== "toolCall" || block.name !== "paper_advance_section") continue;
			if (errorCallIds.has(block.id)) continue;
			const args = block.arguments as { sectionId?: unknown; action?: unknown } | undefined;
			applyAdvanceEvent(state, validIds, args?.sectionId, args?.action);
		}
	}

	return state;
}

/** Read the most recent successfully committed PaperOutline from projected view messages. */
export function latestPaperOutline(messages: readonly PartsCarrier[]): PaperOutline | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const parts = messages[i]!.parts;
		for (let j = parts.length - 1; j >= 0; j--) {
			const p = parts[j]!;
			if (p.type !== "tool-paper_set_outline" || p.state !== "output-available") continue;
			const out = p.output as { ok?: unknown; outline?: PaperOutline } | undefined;
			if (out?.ok === true && out.outline && Array.isArray(out.outline.sections)) {
				return out.outline;
			}
		}
	}
	return null;
}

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

import {
	PAPER_OVERVIEW_SECTION_ID,
	PAPER_SYNTHESIS_SECTION_ID,
	type ChatKind,
	type PaperOutline,
	type PaperOutlineSection,
	type PaperSectionThread,
	type PaperSessionState,
	type PaperSessionStatus,
} from "./contracts/chat.ts";
import { danglingQuestionOf, pendingPluginQuestionOf, type LhMessage } from "./native-messages.ts";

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

export function resolveNextPaperSectionId(
	paper?: PaperSessionState | null,
	fromSectionId?: string,
): string | null {
	if (!paper || !isPaperSectionThreadsEnabled(paper)) return null;
	const currentId = fromSectionId ?? resolveActivePaperSectionId(paper);
	if (paper.sections?.[currentId]?.archived) return null;
	const leaves = derivePaperLeafSections(paper.outline);
	const isUpcoming = (sectionId: string) =>
		deriveSectionThreadStatus(sectionId, paper.sections?.[sectionId]) === "upcoming";
	const synthesisEmpty = (paper.sections?.[PAPER_SYNTHESIS_SECTION_ID]?.messages.length ?? 0) === 0;

	if (currentId === PAPER_OVERVIEW_SECTION_ID) {
		if (leaves.length === 0) return null;
		const firstUnread = leaves.find((s) => isUpcoming(s.id));
		if (firstUnread) return firstUnread.id;
		return synthesisEmpty ? PAPER_SYNTHESIS_SECTION_ID : null;
	}

	if (currentId === PAPER_SYNTHESIS_SECTION_ID) {
		return synthesisEmpty ? PAPER_SYNTHESIS_SECTION_ID : null;
	}

	const currentIndex = leaves.findIndex((s) => s.id === currentId);
	const after = currentIndex >= 0 ? leaves.slice(currentIndex + 1) : leaves;
	const before = currentIndex > 0 ? leaves.slice(0, currentIndex) : [];
	const nextUnread = after.find((s) => isUpcoming(s.id)) ?? before.find((s) => isUpcoming(s.id));
	if (nextUnread) return nextUnread.id;
	return synthesisEmpty ? PAPER_SYNTHESIS_SECTION_ID : null;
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
	paper?: PaperSessionState;
	activeSectionId?: string;
}): boolean {
	if (state.kind !== "paper" || state.paperStatus !== "ready") return false;
	if (state.hasPendingQuestion || state.busy || state.compacting || !state.hasAssistantTurn) return false;
	if (isPaperSectionThreadsEnabled(state.paper)) {
		return resolveNextPaperSectionId(state.paper, state.activeSectionId) !== null;
	}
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

// ─── Section-threaded paper reading helpers (ADR 0006) ───────────────────────

export function isPaperSectionThreadsEnabled(paper?: PaperSessionState | null): boolean {
	return paper?.sectionMode === "threads";
}

/** Sections that have at least one child in `outline.sections` act solely as
 *  non-clickable directory groups and never own an independent thread. */
export function derivePaperParentSectionIds(outline?: PaperOutline | null): ReadonlySet<string> {
	const parents = new Set<string>();
	if (!outline) return parents;
	for (const sec of outline.sections) {
		if (sec.parentId) parents.add(sec.parentId);
	}
	return parents;
}

/** Leaf sections (childless top-level chapters + leaf subsections) map 1:1 to
 *  clickable body/appendix section threads. */
export function derivePaperLeafSections(outline?: PaperOutline | null): PaperOutlineSection[] {
	if (!outline) return [];
	const parents = derivePaperParentSectionIds(outline);
	return outline.sections.filter((sec) => !parents.has(sec.id));
}

export function isPaperLeafSection(outline: PaperOutline | undefined, sectionId: string): boolean {
	if (!outline) return false;
	const parents = derivePaperParentSectionIds(outline);
	return outline.sections.some((sec) => sec.id === sectionId && !parents.has(sec.id));
}

export function isValidPaperSectionId(paper: PaperSessionState | undefined, sectionId: string): boolean {
	if (!paper) return false;
	if (sectionId === PAPER_OVERVIEW_SECTION_ID || sectionId === PAPER_SYNTHESIS_SECTION_ID) return true;
	if (isPaperLeafSection(paper.outline, sectionId)) return true;
	return Boolean(paper.sections?.[sectionId]?.archived);
}

export function isWritablePaperSectionId(paper: PaperSessionState | undefined, sectionId: string): boolean {
	if (!paper) return false;
	if (sectionId === PAPER_OVERVIEW_SECTION_ID || sectionId === PAPER_SYNTHESIS_SECTION_ID) return true;
	return isPaperLeafSection(paper.outline, sectionId);
}

export function initPaperSectionThreads(now = new Date().toISOString()): Record<string, PaperSectionThread> {
	return {
		[PAPER_OVERVIEW_SECTION_ID]: {
			sectionId: PAPER_OVERVIEW_SECTION_ID,
			messages: [],
			updatedAt: now,
		},
		[PAPER_SYNTHESIS_SECTION_ID]: {
			sectionId: PAPER_SYNTHESIS_SECTION_ID,
			messages: [],
			updatedAt: now,
		},
	};
}

/** Reconcile persisted section threads when `paper_set_outline` creates or
 *  revises the reading roadmap: preserve existing leaf/reserved threads,
 *  create empty threads for new leaf sections, and archive non-empty removed
 *  or parent-converted sections rather than dropping history. */
export function reconcilePaperSectionThreads(
	existing: Record<string, PaperSectionThread> | undefined,
	outline: PaperOutline,
	previousOutline?: PaperOutline,
	now = new Date().toISOString(),
): Record<string, PaperSectionThread> {
	const prev = existing ?? {};
	const next: Record<string, PaperSectionThread> = {
		[PAPER_OVERVIEW_SECTION_ID]: prev[PAPER_OVERVIEW_SECTION_ID] ?? {
			sectionId: PAPER_OVERVIEW_SECTION_ID,
			messages: [],
			updatedAt: now,
		},
		[PAPER_SYNTHESIS_SECTION_ID]: prev[PAPER_SYNTHESIS_SECTION_ID] ?? {
			sectionId: PAPER_SYNTHESIS_SECTION_ID,
			messages: [],
			updatedAt: now,
		},
	};

	const leafSections = derivePaperLeafSections(outline);
	const leafIds = new Set(leafSections.map((s) => s.id));
	const prevOutlineById = new Map((previousOutline?.sections ?? []).map((s) => [s.id, s]));

	for (const sec of leafSections) {
		const existingThread = prev[sec.id];
		if (existingThread) {
			const { archived: _archived, ...rest } = existingThread;
			next[sec.id] = {
				...rest,
				sectionId: sec.id,
				title: sec.title,
				pageStart: sec.pageStart,
				pageEnd: sec.pageEnd,
				source: sec.source,
			};
		} else {
			next[sec.id] = {
				sectionId: sec.id,
				messages: [],
				updatedAt: now,
				title: sec.title,
				pageStart: sec.pageStart,
				pageEnd: sec.pageEnd,
				source: sec.source,
			};
		}
	}

	for (const [id, thread] of Object.entries(prev)) {
		if (id === PAPER_OVERVIEW_SECTION_ID || id === PAPER_SYNTHESIS_SECTION_ID || leafIds.has(id)) continue;
		if (thread.messages.length === 0) continue;
		const oldMeta = prevOutlineById.get(id);
		next[id] = {
			...thread,
			archived: true,
			title: thread.title ?? oldMeta?.title ?? id,
			...(thread.pageStart !== undefined ? {} : oldMeta?.pageStart !== undefined ? { pageStart: oldMeta.pageStart } : {}),
			...(thread.pageEnd !== undefined ? {} : oldMeta?.pageEnd !== undefined ? { pageEnd: oldMeta.pageEnd } : {}),
			...(thread.source !== undefined ? {} : oldMeta?.source !== undefined ? { source: oldMeta.source } : {}),
		};
	}

	return next;
}

export function deriveSectionThreadStatus(sectionId: string, thread?: PaperSectionThread): PaperSectionStatus {
	if (!thread || thread.messages.length === 0) return "upcoming";
	const errorCallIds = new Set<string>();
	for (const m of thread.messages) {
		if (m.role === "toolResult" && m.toolName === "paper_advance_section" && m.isError) {
			errorCallIds.add(m.toolCallId);
		}
	}
	for (const m of thread.messages) {
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const block of m.content) {
			if (block.type !== "toolCall" || block.name !== "paper_advance_section") continue;
			if (errorCallIds.has(block.id)) continue;
			const args = block.arguments as { sectionId?: unknown; action?: unknown } | undefined;
			if (args?.action === "complete" && (args.sectionId === sectionId || sectionId === PAPER_OVERVIEW_SECTION_ID || sectionId === PAPER_SYNTHESIS_SECTION_ID)) {
				return "visited";
			}
		}
	}
	return "current";
}

export function resolveActivePaperSectionId(paper?: PaperSessionState | null): string {
	if (!paper) return PAPER_OVERVIEW_SECTION_ID;
	if (paper.activeSectionId && isValidPaperSectionId(paper, paper.activeSectionId)) {
		return paper.activeSectionId;
	}
	const leafSections = derivePaperLeafSections(paper.outline);
	for (const sec of leafSections) {
		const status = deriveSectionThreadStatus(sec.id, paper.sections?.[sec.id]);
		if (status === "current") return sec.id;
	}
	return PAPER_OVERVIEW_SECTION_ID;
}

export interface PaperDirectoryEntry {
	id: string;
	title: string;
	depth: number;
	kind: "overview" | "section" | "group" | "synthesis" | "archived";
	clickable: boolean;
	status: PaperSectionStatus;
	hasPendingCheck?: boolean;
	pageStart?: number;
	pageEnd?: number;
	source?: "body" | "appendix";
	parentTitle?: string;
}

function hasSectionPendingCheck(thread?: PaperSectionThread): boolean {
	if (!thread || thread.messages.length === 0) return false;
	return danglingQuestionOf(thread.messages) !== null || pendingPluginQuestionOf(thread.messages) !== null;
}

export function derivePaperDirectoryEntries(
	outline: PaperOutline | undefined,
	paper: PaperSessionState | undefined,
): PaperDirectoryEntry[] {
	const sections = paper?.sections;
	const entries: PaperDirectoryEntry[] = [
		{
			id: PAPER_OVERVIEW_SECTION_ID,
			title: "全篇鸟瞰",
			depth: 1,
			kind: "overview",
			clickable: true,
			status: deriveSectionThreadStatus(PAPER_OVERVIEW_SECTION_ID, sections?.[PAPER_OVERVIEW_SECTION_ID]),
			hasPendingCheck: hasSectionPendingCheck(sections?.[PAPER_OVERVIEW_SECTION_ID]),
		},
	];

	if (outline) {
		const parents = derivePaperParentSectionIds(outline);
		const byId = new Map(outline.sections.map((s) => [s.id, s]));
		for (const sec of outline.sections) {
			const isGroup = parents.has(sec.id);
			const thread = sections?.[sec.id];
			entries.push({
				id: sec.id,
				title: sec.title,
				depth: sec.depth,
				kind: isGroup ? "group" : "section",
				clickable: !isGroup,
				status: isGroup ? "upcoming" : deriveSectionThreadStatus(sec.id, thread),
				hasPendingCheck: !isGroup && hasSectionPendingCheck(thread),
				pageStart: sec.pageStart,
				pageEnd: sec.pageEnd,
				source: sec.source,
				...(sec.parentId ? { parentTitle: byId.get(sec.parentId)?.title } : {}),
			});
		}
	}

	entries.push({
		id: PAPER_SYNTHESIS_SECTION_ID,
		title: "收尾复盘",
		depth: 1,
		kind: "synthesis",
		clickable: true,
		status: deriveSectionThreadStatus(PAPER_SYNTHESIS_SECTION_ID, sections?.[PAPER_SYNTHESIS_SECTION_ID]),
		hasPendingCheck: hasSectionPendingCheck(sections?.[PAPER_SYNTHESIS_SECTION_ID]),
	});

	if (sections) {
		for (const thread of Object.values(sections)) {
			if (!thread.archived) continue;
			entries.push({
				id: thread.sectionId,
				title: thread.title ?? thread.sectionId,
				depth: 1,
				kind: "archived",
				clickable: true,
				status: deriveSectionThreadStatus(thread.sectionId, thread),
				hasPendingCheck: hasSectionPendingCheck(thread),
				pageStart: thread.pageStart,
				pageEnd: thread.pageEnd,
				source: thread.source,
			});
		}
	}

	return entries;
}


/**
 * Pure cross-section projection helpers for PaperWorkbench (ADR 0006).
 * Browser-safe: shared by `GET /api/chats/[id]/paper/document`, `paper-translate`,
 * and client-side `PaperWorkbench` so translations, reverse-locate anchors,
 * and shown figures aggregate consistently across all section threads.
 */

import {
	PAPER_OVERVIEW_SECTION_ID,
	PAPER_SYNTHESIS_SECTION_ID,
	type PaperSectionThread,
	type PaperSessionState,
	type ShowImageDetails,
} from "./contracts/chat.ts";
import type { PaperFigureCategory, PaperFigureSource, PaperFigureStatus } from "./paper-figures.ts";
import {
	aggregatePaperExcerpts,
	collectPaperTranslationsFromMessages,
	parseBilingualExcerptDetails,
	type BilingualExcerptDetails,
	type PaperExcerptAggregation,
} from "./paper-excerpt.ts";
import type { LhMessage } from "./native-messages.ts";
import { projectView, type LhViewMessage } from "./view.ts";

export interface PaperStageFigure {
	id: string;
	path: string;
	caption: string;
	summary?: string;
	label?: string;
	primaryKey?: string;
	parentKey?: string;
	keys?: string[];
	category?: PaperFigureCategory;
	status?: PaperFigureStatus;
	source?: PaperFigureSource;
	page?: number;
	snapshotId?: string;
	assetUrl?: string;
	width?: number;
	height?: number;
}

export interface PaperParagraphTurnAnchor {
	sectionId?: string;
	messageId: string;
	sourceMessageId?: string;
	paragraphStart: number;
	paragraphEnd: number;
	sectionTitle?: string;
}

/** Extract paragraph translations from live UIMessages (`tool-paper_bilingual_excerpt` parts). */
export function extractTranslationsFromUiMessages(messages: ReadonlyArray<LhViewMessage>): {
	translations: Record<string, string>;
	anyBilingual: boolean;
	allNonBilingual: boolean;
	hasExcerpt: boolean;
	latestExcerptTurnKey: string | null;
	latestExcerptRange: { start: number; end: number } | null;
} {
	const excerpts: BilingualExcerptDetails[] = [];
	let latestExcerptTurnKey: string | null = null;
	let latestExcerptRange: { start: number; end: number } | null = null;

	for (const msg of messages) {
		for (const [partIdx, part] of (msg.parts ?? []).entries()) {
			const p = part as { type?: string; state?: string; output?: unknown; toolCallId?: string };
			if (p.type !== "tool-paper_bilingual_excerpt" || p.state !== "output-available") continue;
			const parsed = parseBilingualExcerptDetails(p.output);
			if (!parsed) continue;
			excerpts.push(parsed);
			latestExcerptRange = { start: parsed.paragraphStart, end: parsed.paragraphEnd };
			latestExcerptTurnKey = `${msg.id}:${p.toolCallId ?? partIdx}:${parsed.paragraphStart}-${parsed.paragraphEnd}`;
		}
	}

	return {
		...aggregatePaperExcerpts(excerpts),
		latestExcerptTurnKey,
		latestExcerptRange,
	};
}

/** Build reverse map `paragraphId -> turnAnchor` from `tool-paper_bilingual_excerpt` parts. */
export function extractParagraphTurnMapFromUiMessages(
	messages: ReadonlyArray<LhViewMessage>,
	sectionId?: string,
): Record<string, PaperParagraphTurnAnchor> {
	const map: Record<string, PaperParagraphTurnAnchor> = {};
	for (const msg of messages) {
		for (const part of msg.parts ?? []) {
			const p = part as {
				type?: string;
				state?: string;
				output?: unknown;
				sourceMessageId?: string;
			};
			if (p.type !== "tool-paper_bilingual_excerpt" || p.state !== "output-available") continue;
			const parsed = parseBilingualExcerptDetails(p.output);
			if (!parsed) continue;
			const anchor: PaperParagraphTurnAnchor = {
				...(sectionId ? { sectionId } : {}),
				messageId: msg.id,
				sourceMessageId: typeof p.sourceMessageId === "string" ? p.sourceMessageId : undefined,
				paragraphStart: parsed.paragraphStart,
				paragraphEnd: parsed.paragraphEnd,
				sectionTitle: parsed.sectionTitle,
			};
			for (const item of parsed.items) {
				map[item.id] = anchor;
			}
		}
	}
	return map;
}

function isValidShowImageOutput(raw: unknown): raw is ShowImageDetails {
	const v = raw as Partial<ShowImageDetails> | null | undefined;
	return (
		typeof v?.snapshotId === "string" &&
		/^[a-f0-9]{64}$/.test(v.snapshotId) &&
		(v.mimeType === "image/png" || v.mimeType === "image/jpeg") &&
		typeof v.path === "string" &&
		typeof v.width === "number" &&
		typeof v.height === "number"
	);
}

function fileBaseName(rawPath: string): string {
	return rawPath.split(/[\\/]/).pop() || "image";
}

/** Extract ordered `show_image` figure batches from assistant messages. */
export function extractShowImageTurnsFromUiMessages(messages: ReadonlyArray<LhViewMessage>): {
	latestTurnKey: string | null;
	latestTurnFigures: PaperStageFigure[];
	allFigures: PaperStageFigure[];
	orderedShowImages: PaperStageFigure[];
} {
	let latestTurnKey: string | null = null;
	let latestTurnFigures: PaperStageFigure[] = [];
	const seen = new Set<string>();
	const allFigures: PaperStageFigure[] = [];
	const orderedShowImages: PaperStageFigure[] = [];

	for (const msg of messages) {
		const turnFigures: PaperStageFigure[] = [];
		for (const part of msg.parts ?? []) {
			const p = part as { type?: string; state?: string; output?: unknown };
			if (p.type !== "tool-show_image" || p.state !== "output-available") continue;
			if (!isValidShowImageOutput(p.output)) continue;
			const details = p.output;
			const fig: PaperStageFigure = {
				id: `snap:${details.snapshotId}`,
				path: details.path,
				caption: details.caption?.trim() || fileBaseName(details.path),
				snapshotId: details.snapshotId,
				width: details.width,
				height: details.height,
			};
			turnFigures.push(fig);
			orderedShowImages.push(fig);
			if (!seen.has(fig.id)) {
				seen.add(fig.id);
				allFigures.push(fig);
			}
		}
		if (turnFigures.length > 0) {
			latestTurnFigures = turnFigures;
			latestTurnKey = `${msg.id}:${turnFigures.map((f) => f.id).join(",")}`;
		}
	}

	return { latestTurnKey, latestTurnFigures, allFigures, orderedShowImages };
}

/** Return section threads in deterministic outline order (overview -> outline -> archived -> synthesis). */
export function orderedPaperSectionThreads(paper?: PaperSessionState | null): PaperSectionThread[] {
	const sections = paper?.sections;
	if (!sections) return [];
	const ordered: PaperSectionThread[] = [];
	const seen = new Set<string>();

	const pushIfPresent = (id: string) => {
		if (seen.has(id)) return;
		const thread = sections[id];
		if (!thread) return;
		seen.add(id);
		ordered.push(thread);
	};

	pushIfPresent(PAPER_OVERVIEW_SECTION_ID);
	for (const sec of paper?.outline?.sections ?? []) {
		pushIfPresent(sec.id);
	}
	for (const [id, thread] of Object.entries(sections)) {
		if (id === PAPER_SYNTHESIS_SECTION_ID || thread.archived) continue;
		pushIfPresent(id);
	}
	for (const [id, thread] of Object.entries(sections)) {
		if (thread.archived) pushIfPresent(id);
	}
	pushIfPresent(PAPER_SYNTHESIS_SECTION_ID);

	return ordered;
}

export interface PaperWorkbenchAggregatedArtifacts {
	excerptStats: PaperExcerptAggregation;
	paragraphTurnMap: Record<string, PaperParagraphTurnAnchor>;
	shownFigures: PaperStageFigure[];
}

/** Aggregate guided-reading translations, reverse paragraph anchors, and shown figures
 *  across all section threads (including archived) when sectionMode is enabled, or
 *  from the legacy flat message stream otherwise. */
export function collectPaperWorkbenchArtifacts(
	paper: PaperSessionState | undefined,
	legacyMessages: ReadonlyArray<LhMessage>,
): PaperWorkbenchAggregatedArtifacts {
	const sources: Array<{ sectionId?: string; messages: ReadonlyArray<LhMessage> }> =
		paper?.sectionMode === "threads" && paper.sections
			? orderedPaperSectionThreads(paper).map((thread) => ({
					sectionId: thread.sectionId,
					messages: thread.messages,
				}))
			: [{ messages: legacyMessages }];

	const translations: Record<string, string> = {};
	let hasExcerpt = false;
	let anyBilingual = false;
	let allNonBilingual = true;
	const paragraphTurnMap: Record<string, PaperParagraphTurnAnchor> = {};
	const seenFigures = new Set<string>();
	const shownFigures: PaperStageFigure[] = [];

	for (const src of sources) {
		if (src.messages.length === 0) continue;
		const viewMessages = projectView(src.messages);
		const excerpt = collectPaperTranslationsFromMessages(src.messages);
		if (excerpt.hasExcerpt) {
			hasExcerpt = true;
			if (excerpt.anyBilingual) anyBilingual = true;
			if (!excerpt.allNonBilingual) allNonBilingual = false;
			Object.assign(translations, excerpt.translations);
		}
		Object.assign(paragraphTurnMap, extractParagraphTurnMapFromUiMessages(viewMessages, src.sectionId));
		const images = extractShowImageTurnsFromUiMessages(viewMessages);
		for (const fig of images.allFigures) {
			if (seenFigures.has(fig.id)) continue;
			seenFigures.add(fig.id);
			shownFigures.push(fig);
		}
	}

	return {
		excerptStats: {
			translations,
			hasExcerpt,
			anyBilingual,
			allNonBilingual: hasExcerpt && allNonBilingual,
		},
		paragraphTurnMap,
		shownFigures,
	};
}

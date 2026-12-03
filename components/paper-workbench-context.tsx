"use client";

import { createContext, useContext } from "react";
import {
	aggregatePaperExcerpts,
	parseBilingualExcerptDetails,
	type BilingualExcerptDetails,
	type LhViewMessage,
	type PaperFigureCalibrationSnapshot,
	type PaperFigureCategory,
	type PaperFigureSource,
	type PaperFigureStatus,
	type ShowImageDetails,
} from "@/src/core";

export interface PaperWorkbenchParagraph {
	index: number;
	id: string;
	page: number;
	sectionId: string | null;
	sectionTitle: string | null;
	text: string;
	images: string[];
}

export interface PaperWorkbenchSection {
	id: string;
	title: string;
	depth: number;
	pageStart: number;
	pageEnd: number;
	paragraphStart: number;
	paragraphEnd: number;
	images: string[];
}

export interface PaperDocumentFigure {
	id: string;
	page: number;
	path: string;
	assetUrl: string;
	caption: string;
	summary?: string;
	label?: string;
	primaryKey?: string;
	parentKey?: string;
	keys?: string[];
	category?: PaperFigureCategory;
	status?: PaperFigureStatus;
	source?: PaperFigureSource;
	paragraphId?: string;
	model?: string;
	updatedAt?: string;
}

export interface PaperFigurePageGroup {
	page: number;
	items: PaperDocumentFigure[];
}

export interface PaperDocumentPayload {
	title: string;
	pageCount: number;
	hasPdf: boolean;
	bilingual: boolean;
	sections: PaperWorkbenchSection[];
	paragraphs: PaperWorkbenchParagraph[];
	figures?: PaperFigurePageGroup[];
	ignoredFigures?: PaperDocumentFigure[];
	figureCalibration?: PaperFigureCalibrationSnapshot;
	translations: Record<string, string>;
}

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

export interface PaperParagraphPreview {
	firstSentence: string;
	page: number;
}

export interface PaperParagraphTurnAnchor {
	messageId: string;
	sourceMessageId?: string;
	paragraphStart: number;
	paragraphEnd: number;
	sectionTitle?: string;
}

export interface PaperWorkbenchContextValue {
	isPaperWorkbench: true;
	activeParagraphRange: { start: number; end: number } | null;
	pulsingRange: { start: number; end: number } | null;
	locateParagraphRange: (start: number, end: number) => void;
	activeFigureId: string | null;
	pinFigure: (figure: PaperStageFigure) => void;
	openFigureByKey?: (key: string) => void;
	shownFigureKeys: readonly string[];
	getParagraphPreview: (index: number) => PaperParagraphPreview | null;
	findFigureByKey: (key: string) => PaperStageFigure | null;
}

export const PaperWorkbenchContext = createContext<PaperWorkbenchContextValue | null>(null);

export function usePaperWorkbench(): PaperWorkbenchContextValue | null {
	return useContext(PaperWorkbenchContext);
}

export function getFigureStatusBadge(fig: {
	status?: PaperFigureStatus;
	source?: PaperFigureSource;
}): { text: string; className: string } {
	if (fig.source === "manual") {
		return {
			text: "人工确认",
			className: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
		};
	}
	if (fig.status === "verified") {
		return {
			text: "已核验",
			className: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
		};
	}
	if (fig.status === "uncertain") {
		return {
			text: "待确认",
			className: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
		};
	}
	return {
		text: "未核验",
		className: "border-border/70 bg-muted/50 text-muted-foreground",
	};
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

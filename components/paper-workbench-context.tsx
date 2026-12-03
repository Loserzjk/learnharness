"use client";

import { createContext, useContext } from "react";
import {
	extractParagraphTurnMapFromUiMessages,
	extractShowImageTurnsFromUiMessages,
	extractTranslationsFromUiMessages,
	type LhViewMessage,
	type PaperFigureCalibrationSnapshot,
	type PaperFigureCategory,
	type PaperFigureSource,
	type PaperFigureStatus,
	type PaperParagraphTurnAnchor,
	type PaperStageFigure,
	type PaperRegion,
	type PaperLayoutPage,
} from "@/src/core";

export type { PaperParagraphTurnAnchor, PaperStageFigure };
export {
	extractParagraphTurnMapFromUiMessages,
	extractShowImageTurnsFromUiMessages,
	extractTranslationsFromUiMessages,
};

export interface PaperWorkbenchParagraph {
	regions?: PaperRegion[];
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
	regions?: PaperRegion[];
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
	hasLayoutIndex?: boolean;
	canUpgradeLayoutIndex?: boolean;
	canUpgradeLayoutIndexFromCache?: boolean;
	layoutPages?: PaperLayoutPage[];
	bilingual: boolean;
	sections: PaperWorkbenchSection[];
	paragraphs: PaperWorkbenchParagraph[];
	figures?: PaperFigurePageGroup[];
	ignoredFigures?: PaperDocumentFigure[];
	figureCalibration?: PaperFigureCalibrationSnapshot;
	translations: Record<string, string>;
	paragraphTurnMap?: Record<string, PaperParagraphTurnAnchor>;
	shownFigures?: PaperStageFigure[];
}

export interface PaperParagraphPreview {
	firstSentence: string;
	page: number;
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

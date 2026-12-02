"use client";

import { createContext, useContext } from "react";
import { parseBilingualExcerptDetails, type LhViewMessage } from "@/src/core";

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

export interface PaperDocumentPayload {
	title: string;
	pageCount: number;
	hasPdf: boolean;
	bilingual: boolean;
	sections: PaperWorkbenchSection[];
	paragraphs: PaperWorkbenchParagraph[];
	translations: Record<string, string>;
}

export interface PaperWorkbenchContextValue {
	isPaperWorkbench: true;
	activeParagraphRange: { start: number; end: number } | null;
	pulsingRange: { start: number; end: number } | null;
	locateParagraphRange: (start: number, end: number) => void;
}

export const PaperWorkbenchContext = createContext<PaperWorkbenchContextValue | null>(null);

export function usePaperWorkbench(): PaperWorkbenchContextValue | null {
	return useContext(PaperWorkbenchContext);
}

/** Extract paragraph translations from live UIMessages (`tool-paper_bilingual_excerpt` parts). */
export function extractTranslationsFromUiMessages(messages: ReadonlyArray<LhViewMessage>): {
	translations: Record<string, string>;
	anyBilingual: boolean;
	allNonBilingual: boolean;
	hasExcerpt: boolean;
} {
	const translations: Record<string, string> = {};
	let hasExcerpt = false;
	let anyBilingual = false;
	let allNonBilingual = true;

	for (const msg of messages) {
		for (const part of msg.parts ?? []) {
			const p = part as { type?: string; state?: string; output?: unknown };
			if (p.type !== "tool-paper_bilingual_excerpt" || p.state !== "output-available") continue;
			const parsed = parseBilingualExcerptDetails(p.output);
			if (!parsed) continue;
			hasExcerpt = true;
			if (parsed.bilingual) {
				anyBilingual = true;
				allNonBilingual = false;
			}
			for (const item of parsed.items) {
				if (typeof item.translation === "string" && item.translation.trim().length > 0) {
					translations[item.id] = item.translation;
				}
			}
		}
	}

	return {
		translations,
		hasExcerpt,
		anyBilingual,
		allNonBilingual: hasExcerpt && allNonBilingual,
	};
}
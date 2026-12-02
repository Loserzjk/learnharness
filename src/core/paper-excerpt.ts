/**
 * Pure contracts and helpers for verbatim bilingual excerpts (`paper_bilingual_excerpt`).
 * Browser-safe: shared by the paper tool, UI card, side-chat context, and Markdown export.
 */

export interface BilingualExcerptItem {
	id: string;
	page: number;
	original: string;
	translation?: string;
}

export interface BilingualExcerptDetails {
	paragraphStart: number;
	paragraphEnd: number;
	pageStart: number;
	pageEnd: number;
	sectionTitle?: string;
	bilingual: boolean;
	items: BilingualExcerptItem[];
}

export function parseBilingualExcerptDetails(raw: unknown): BilingualExcerptDetails | null {
	if (!raw || typeof raw !== "object") return null;
	const d = raw as Partial<BilingualExcerptDetails>;
	if (
		typeof d.paragraphStart !== "number" ||
		typeof d.paragraphEnd !== "number" ||
		typeof d.pageStart !== "number" ||
		typeof d.pageEnd !== "number" ||
		typeof d.bilingual !== "boolean" ||
		!Array.isArray(d.items)
	) {
		return null;
	}
	const items: BilingualExcerptItem[] = [];
	for (const item of d.items) {
		if (!item || typeof item !== "object") return null;
		const it = item as Partial<BilingualExcerptItem>;
		if (typeof it.id !== "string" || typeof it.page !== "number" || typeof it.original !== "string") {
			return null;
		}
		items.push({
			id: it.id,
			page: it.page,
			original: it.original,
			...(typeof it.translation === "string" ? { translation: it.translation } : {}),
		});
	}
	return {
		paragraphStart: d.paragraphStart,
		paragraphEnd: d.paragraphEnd,
		pageStart: d.pageStart,
		pageEnd: d.pageEnd,
		...(typeof d.sectionTitle === "string" && d.sectionTitle.trim() ? { sectionTitle: d.sectionTitle.trim() } : {}),
		bilingual: d.bilingual,
		items,
	};
}

export function formatExcerptPageRange(pageStart: number, pageEnd: number): string {
	return pageStart === pageEnd ? `p. ${pageStart}` : `pp. ${pageStart}–${pageEnd}`;
}

export function formatBilingualExcerptMarkdown(details: BilingualExcerptDetails): string {
	const meta = [details.sectionTitle, formatExcerptPageRange(details.pageStart, details.pageEnd)].filter(Boolean).join(" · ");
	const lines: string[] = [];
	if (meta) lines.push(`*${meta}*`);
	for (const item of details.items) {
		if (details.bilingual && item.translation !== undefined) {
			lines.push(`**[${item.id}] Original**\n\n${item.original}\n\n**[${item.id}] Translation**\n\n${item.translation}`);
		} else {
			lines.push(`**[${item.id}]**\n\n${item.original}`);
		}
	}
	return lines.join("\n\n");
}

export interface PaperExcerptAggregation {
	translations: Record<string, string>;
	hasExcerpt: boolean;
	anyBilingual: boolean;
	allNonBilingual: boolean;
}

/** Aggregate translation map and bilingual flags from parsed `paper_bilingual_excerpt` payloads. */
export function aggregatePaperExcerpts(
	excerpts: Iterable<BilingualExcerptDetails>,
): PaperExcerptAggregation {
	const translations: Record<string, string> = {};
	let hasExcerpt = false;
	let anyBilingual = false;
	let allNonBilingual = true;

	for (const parsed of excerpts) {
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

	return {
		translations,
		hasExcerpt,
		anyBilingual,
		allNonBilingual: hasExcerpt && allNonBilingual,
	};
}

/** Collect paragraph translations from persisted `paper_bilingual_excerpt` tool results in message history. */
export function collectPaperTranslationsFromMessages(
	messages: ReadonlyArray<{ role?: string; toolName?: string; details?: unknown }>,
): PaperExcerptAggregation {
	const excerpts: BilingualExcerptDetails[] = [];
	for (const msg of messages) {
		if (msg.role !== "toolResult" || msg.toolName !== "paper_bilingual_excerpt") continue;
		const parsed = parseBilingualExcerptDetails(msg.details);
		if (parsed) excerpts.push(parsed);
	}
	return aggregatePaperExcerpts(excerpts);
}

/** Determine whether a paper session is cross-language (bilingual) vs same-language. */
export function inferPaperBilingual(opts: {
	language?: string | null;
	excerptStats: { hasExcerpt: boolean; anyBilingual: boolean; allNonBilingual: boolean };
}): boolean {
	if (opts.excerptStats.anyBilingual) return true;
	if (opts.excerptStats.allNonBilingual) return false;
	const lang = opts.language?.trim().toLowerCase();
	if (lang && (/^zh\b/.test(lang) || lang === "chinese")) return false;
	return true;
}
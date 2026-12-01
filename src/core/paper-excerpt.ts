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

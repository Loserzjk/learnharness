/**
 * Pure-logic PDF TextLayer paragraph matcher for Markdown -> PDF paragraph-level
 * locating and highlighting without requiring MinerU block bboxes.
 */

export interface ParagraphOrderInPage {
	positionInPage: number;
	totalInPage: number;
}

export type TextLayerMatchResult =
	| {
			matched: true;
			startSpanIndex: number;
			endSpanIndex: number;
			confidence: number;
	  }
	| {
			matched: false;
	  };

const DISPLAY_MATH_ONLY_RE = /^\s*(?:\$\$[\s\S]*\$\$|\\\[[\s\S]*\\\])\s*$/;
const MIN_MATCHABLE_CHARS = 8;
const MIN_COVERAGE_THRESHOLD = 0.55;

/**
 * Strip Markdown/LaTeX syntax and normalize whitespace, hyphens, case, and
 * punctuation into a canonical lowercase alphanumeric/CJK token string.
 */
export function normalizeMatchText(raw: string): string {
	let text = raw
		.replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/\$\$[\s\S]*?\$\$/g, " ")
		.replace(/\\\[[\s\S]*?\\\]/g, " ")
		.replace(/\\[a-zA-Z]+/g, " ")
		.replace(/^\s{0,3}#{1,6}\s+/gm, "")
		.replace(/^\s*>\s?/gm, "")
		.replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
		.replace(/[`*_~$^{}]/g, " ");

	// Merge hyphenated line breaks and intra-word hyphens uniformly
	text = text.replace(/([\p{L}\p{N}])-\s*([\p{L}\p{N}])/gu, "$1$2");

	// Keep letters/numbers, replace other punctuation with spaces, collapse whitespace
	text = text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim()
		.replace(/\s+/g, " ");

	return text;
}

export function extractMatchableParagraphText(markdownText: string): string {
	const trimmed = markdownText.trim();
	if (!trimmed || DISPLAY_MATH_ONLY_RE.test(trimmed)) {
		return "";
	}
	const withoutImages = trimmed.replace(/!\[[^\]]*\]\([^)]*\)/g, "").trim();
	if (!withoutImages || DISPLAY_MATH_ONLY_RE.test(withoutImages)) {
		return "";
	}
	const norm = normalizeMatchText(withoutImages);
	const compactLen = norm.replace(/\s+/g, "").length;
	if (compactLen < MIN_MATCHABLE_CHARS) {
		return "";
	}
	return norm;
}

interface NormalizedSpanStream {
	text: string;
	charToSpan: number[];
}

function buildNormalizedSpanStream(spanTexts: ReadonlyArray<string>): NormalizedSpanStream {
	let out = "";
	const charToSpan: number[] = [];
	let pendingHyphen = false;

	for (let spanIdx = 0; spanIdx < spanTexts.length; spanIdx++) {
		const raw = spanTexts[spanIdx] ?? "";
		const trimmedEnd = raw.replace(/\s+$/, "");
		const endsWithWordHyphen = /[\p{L}\p{N}]-$/u.test(trimmedEnd);

		const norm = normalizeMatchText(raw);
		if (!norm) {
			pendingHyphen = false;
			continue;
		}

		// If previous span ended with a word-hyphen and this span starts with a letter/number,
		// join them without a space to match de-hyphenated Markdown text.
		const startsWithWord = /^[\p{L}\p{N}]/u.test(raw.trimStart());
		if (out.length > 0) {
			if (pendingHyphen && startsWithWord) {
				// No space inserted
			} else {
				out += " ";
				charToSpan.push(spanIdx);
			}
		}

		for (let i = 0; i < norm.length; i++) {
			out += norm[i]!;
			charToSpan.push(spanIdx);
		}

		pendingHyphen = endsWithWordHyphen;
	}

	return { text: out, charToSpan };
}

function tokenizeForMatch(norm: string): string[] {
	const parts = norm.split(" ").filter(Boolean);
	const tokens: string[] = [];
	for (const part of parts) {
		// Split long CJK runs into 2-char shingles for resilient matching
		if (/[\u4e00-\u9fff]{4,}/.test(part)) {
			for (let i = 0; i < part.length - 1; i++) {
				tokens.push(part.slice(i, i + 2));
			}
		} else {
			tokens.push(part);
		}
	}
	return tokens;
}

interface CandidateWindow {
	start: number;
	end: number;
	score: number;
}

function evaluateWindow(
	pageText: string,
	winStart: number,
	winEnd: number,
	targetTokens: string[],
): CandidateWindow | null {
	const slice = pageText.slice(winStart, winEnd);
	if (!slice) return null;

	let searchFrom = 0;
	let matchedCount = 0;
	let firstHit = -1;
	let lastHit = -1;

	for (const token of targetTokens) {
		const idx = slice.indexOf(token, searchFrom);
		if (idx !== -1) {
			if (firstHit === -1) firstHit = winStart + idx;
			lastHit = winStart + idx + token.length;
			searchFrom = idx + token.length;
			matchedCount++;
		}
	}

	if (matchedCount === 0 || firstHit === -1 || lastHit <= firstHit) {
		return null;
	}

	const coverage = matchedCount / targetTokens.length;
	const matchedSpanChars = lastHit - firstHit;
	if (coverage < MIN_COVERAGE_THRESHOLD || (matchedCount < 2 && matchedSpanChars < 12)) {
		return null;
	}

	return {
		start: firstHit,
		end: lastHit,
		score: coverage,
	};
}

/**
 * Match a Markdown paragraph against a PDF page's TextLayer `<span>` texts.
 * Returns `{ matched: false }` for pure math/image blocks or low-confidence matches.
 */
export function matchParagraphInTextLayer(
	paragraphText: string,
	spanTexts: ReadonlyArray<string>,
	orderInPage?: ParagraphOrderInPage,
): TextLayerMatchResult {
	const targetNorm = extractMatchableParagraphText(paragraphText);
	if (!targetNorm) return { matched: false };

	const stream = buildNormalizedSpanStream(spanTexts);
	if (!stream.text || stream.charToSpan.length === 0) {
		return { matched: false };
	}

	const targetTokens = tokenizeForMatch(targetNorm);
	if (targetTokens.length === 0) return { matched: false };

	const candidates: CandidateWindow[] = [];

	// 1. Exact normalized substring hits
	let exactIdx = stream.text.indexOf(targetNorm);
	while (exactIdx !== -1) {
		candidates.push({
			start: exactIdx,
			end: exactIdx + targetNorm.length,
			score: 1.0,
		});
		exactIdx = stream.text.indexOf(targetNorm, exactIdx + Math.max(1, Math.floor(targetNorm.length / 2)));
	}

	// 2. Anchor-based window search when exact match isn't found (or to find partial/OCR variants)
	if (candidates.length === 0) {
		const anchors: Array<{ phrase: string; approxOffset: number }> = [];
		if (targetTokens.length >= 3) {
			const head = targetTokens.slice(0, 3).join(" ");
			anchors.push({ phrase: head, approxOffset: 0 });
			const midIdx = Math.floor(targetTokens.length / 2);
			const mid = targetTokens.slice(Math.max(0, midIdx - 1), midIdx + 2).join(" ");
			anchors.push({ phrase: mid, approxOffset: Math.floor(targetNorm.length * 0.45) });
			const tail = targetTokens.slice(-3).join(" ");
			anchors.push({ phrase: tail, approxOffset: Math.max(0, targetNorm.length - tail.length) });
		} else {
			anchors.push({ phrase: targetNorm, approxOffset: 0 });
		}

		const windowLen = Math.ceil(targetNorm.length * 1.45) + 32;
		const seenStarts = new Set<number>();

		for (const anchor of anchors) {
			if (anchor.phrase.length < 4) continue;
			let pos = stream.text.indexOf(anchor.phrase);
			while (pos !== -1) {
				const estStart = Math.max(0, pos - anchor.approxOffset - 16);
				const bucket = Math.floor(estStart / 16);
				if (!seenStarts.has(bucket)) {
					seenStarts.add(bucket);
					const estEnd = Math.min(stream.text.length, estStart + windowLen);
					const cand = evaluateWindow(stream.text, estStart, estEnd, targetTokens);
					if (cand) {
						candidates.push(cand);
					}
				}
				pos = stream.text.indexOf(anchor.phrase, pos + anchor.phrase.length);
			}
		}
	}

	if (candidates.length === 0) {
		return { matched: false };
	}

	// Pick best candidate, disambiguating near-ties using relative paragraph order on the page
	const maxScore = Math.max(...candidates.map((c) => c.score));
	const nearBest = candidates.filter((c) => c.score >= maxScore - 0.08);

	let chosen = nearBest[0]!;
	if (nearBest.length > 1 && orderInPage && orderInPage.totalInPage > 1 && stream.text.length > 0) {
		const expectedRel = orderInPage.positionInPage / (orderInPage.totalInPage - 1);
		let bestCombined = -Infinity;
		for (const cand of nearBest) {
			const candRel = (cand.start + cand.end) / 2 / stream.text.length;
			const combined = cand.score - 0.15 * Math.abs(candRel - expectedRel);
			if (combined > bestCombined) {
				bestCombined = combined;
				chosen = cand;
			}
		}
	} else {
		nearBest.sort((a, b) => b.score - a.score || a.start - b.start);
		chosen = nearBest[0]!;
	}

	const startSpanIndex = stream.charToSpan[chosen.start];
	const endSpanIndex = stream.charToSpan[Math.max(chosen.start, chosen.end - 1)];
	if (startSpanIndex === undefined || endSpanIndex === undefined || endSpanIndex < startSpanIndex) {
		return { matched: false };
	}

	return {
		matched: true,
		startSpanIndex,
		endSpanIndex,
		confidence: chosen.score,
	};
}

export interface ReverseParagraphCandidate {
	id: string;
	index: number;
	page: number;
	text: string;
}

export interface ReverseTextLayerMatchResult<T extends ReverseParagraphCandidate = ReverseParagraphCandidate> {
	paragraph: T;
	startSpanIndex: number;
	endSpanIndex: number;
}

/**
 * Reverse-lookup which Markdown paragraph on a page owns the clicked PDF TextLayer span.
 */
export function reverseMatchParagraphFromTextLayer<T extends ReverseParagraphCandidate>(
	clickedSpanIndex: number,
	spanTexts: ReadonlyArray<string>,
	pageParagraphs: ReadonlyArray<T>,
): ReverseTextLayerMatchResult<T> | null {
	if (clickedSpanIndex < 0 || clickedSpanIndex >= spanTexts.length || pageParagraphs.length === 0) {
		return null;
	}

	const totalInPage = pageParagraphs.length;
	const matchedEntries: Array<{ paragraph: T; startSpanIndex: number; endSpanIndex: number; confidence: number }> = [];

	for (let i = 0; i < totalInPage; i++) {
		const para = pageParagraphs[i]!;
		const res = matchParagraphInTextLayer(para.text, spanTexts, {
			positionInPage: i,
			totalInPage,
		});
		if (res.matched) {
			matchedEntries.push({
				paragraph: para,
				startSpanIndex: res.startSpanIndex,
				endSpanIndex: res.endSpanIndex,
				confidence: res.confidence,
			});
		}
	}

	const directHits = matchedEntries.filter(
		(entry) => clickedSpanIndex >= entry.startSpanIndex && clickedSpanIndex <= entry.endSpanIndex,
	);
	if (directHits.length > 0) {
		directHits.sort(
			(a, b) =>
				b.confidence - a.confidence ||
				a.endSpanIndex - a.startSpanIndex - (b.endSpanIndex - b.startSpanIndex),
		);
		const best = directHits[0]!;
		return {
			paragraph: best.paragraph,
			startSpanIndex: best.startSpanIndex,
			endSpanIndex: best.endSpanIndex,
		};
	}

	// Fallback: check local span window token overlap against paragraphs on this page
	const localSlice = spanTexts
		.slice(Math.max(0, clickedSpanIndex - 1), Math.min(spanTexts.length, clickedSpanIndex + 2))
		.join(" ");
	const localNorm = normalizeMatchText(localSlice);
	if (!localNorm) return null;
	const localTokens = tokenizeForMatch(localNorm);
	if (localTokens.length === 0) return null;

	let bestPara: T | null = null;
	let bestScore = 0;
	for (const para of pageParagraphs) {
		const targetNorm = extractMatchableParagraphText(para.text);
		if (!targetNorm) continue;
		let hits = 0;
		for (const token of localTokens) {
			if (targetNorm.includes(token)) hits++;
		}
		const ratio = hits / localTokens.length;
		if (hits >= 2 && ratio >= 0.5 && ratio > bestScore) {
			bestScore = ratio;
			bestPara = para;
		}
	}

	if (!bestPara) return null;
	const existing = matchedEntries.find((e) => e.paragraph.id === bestPara!.id);
	return {
		paragraph: bestPara,
		startSpanIndex: existing ? existing.startSpanIndex : clickedSpanIndex,
		endSpanIndex: existing ? existing.endSpanIndex : clickedSpanIndex,
	};
}

/**
 * Pure, browser-safe Paper Figure Index domain model, canonical key parser,
 * subpanel range expander, natural logical sorter, claim matcher, and document
 * figure fusion engine.
 *
 * Shared across `src/agent`, `src/server`, `app/**`, and `components/**` via
 * the `@/src/core` barrel. Must never import Node builtins or IO layers.
 */

export const PAPER_FIGURE_INDEX_VERSION = 1 as const;

export type PaperFigureCategory = "figure" | "table" | "unnumbered" | "decorative";
export type PaperFigureStatus = "verified" | "uncertain" | "unverified";
export type PaperFigureSource = "vision" | "manual" | "heuristic";
export type PaperFigureKind = "fig" | "table" | "edfig" | "edtable" | "sfig" | "stable";

export interface PaperFigureEntry {
	/** Deterministic ID derived from normalized relative path (stable across refreshes). */
	id: string;
	/** 1-based page number where the image appears. */
	page: number;
	/** Normalized POSIX relative path (e.g. "images/fig1b.png"). */
	path: string;
	category: PaperFigureCategory;
	/** Canonical display label (e.g. "Fig. 1b", "Fig. 5d–f", "Extended Data Fig. 2a", "Table 1"). */
	label?: string;
	/** Canonical primary key (e.g. "fig:1b", "fig:5d-f", "edfig:2a", "sfig:3", "table:1"). */
	primaryKey?: string;
	/** Parent figure key when this entry is a subpanel or subpanel range (e.g. "fig:1", "fig:5"). */
	parentKey?: string;
	/** All canonical keys covered by this entry, including primaryKey and expanded subpanel keys. */
	keys: string[];
	/** Short caption or visual content summary. */
	summary: string;
	status: PaperFigureStatus;
	source: PaperFigureSource;
	/** Optional provider-qualified model identifier ("provider:id"). */
	model?: string;
	/** ISO timestamp of last update. */
	updatedAt?: string;
}

export interface PaperFigurePageRecord {
	page: number;
	status: "completed" | "failed";
	model?: string;
	usedPdf?: boolean;
	updatedAt: string;
	error?: string;
}

export interface PaperFigureIndex {
	version: typeof PAPER_FIGURE_INDEX_VERSION;
	updatedAt: string;
	/** Entries keyed by normalized relative path (e.g. "images/fig1b.png"). */
	entries: Record<string, PaperFigureEntry>;
	/** Per-page calibration status keyed by String(page). */
	pages: Record<string, PaperFigurePageRecord>;
}

export type PaperFigureCalibrationStatus =
	| "idle"
	| "running"
	| "completed"
	| "partial"
	| "unavailable";

export type PaperFigureUnavailableCode =
	| "no_vision_model"
	| "missing_provider_key"
	| "model_unavailable";

export interface PaperFigurePageCalibrationSnapshot {
	page: number;
	status: "pending" | "running" | "completed" | "failed";
	model?: string;
	usedPdf?: boolean;
	updatedAt?: string;
	error?: string;
}

export interface PaperFigureCalibrationSnapshot {
	status: PaperFigureCalibrationStatus;
	totalPages: number;
	completedPages: number;
	failedPages: number;
	inFlightPages: number;
	model?: string;
	unavailableCode?: PaperFigureUnavailableCode;
	unavailableReason?: string;
	pages: PaperFigurePageCalibrationSnapshot[];
}

export interface RawPaperDocumentFigure {
	id: string;
	page: number;
	path: string;
	caption: string;
	label?: string;
	paragraphId?: string;
	regions?: import("./paper-layout.ts").PaperRegion[];
}

export interface RawPaperFigurePageGroup {
	page: number;
	items: RawPaperDocumentFigure[];
}

export interface PaperDocumentFigureItem {
	id: string;
	page: number;
	path: string;
	assetUrl: string;
	/** Display caption (calibrated summary when available, else heuristic caption). */
	caption: string;
	/** Concise visual/caption summary from calibration or manual edit (empty when uncalibrated). */
	summary: string;
	label?: string;
	primaryKey?: string;
	parentKey?: string;
	keys: string[];
	category: PaperFigureCategory;
	status: PaperFigureStatus;
	source: PaperFigureSource;
	paragraphId?: string;
	regions?: import("./paper-layout.ts").PaperRegion[];
	model?: string;
	updatedAt?: string;
}

export interface PaperDocumentFigurePageGroup {
	page: number;
	items: PaperDocumentFigureItem[];
}

export interface ParsedFigureReference {
	raw: string;
	kind: PaperFigureKind;
	category: "figure" | "table";
	/** Primary numeric value (e.g. 1 for Fig. 1b). */
	number: number;
	/** Optional sub-number for dotted numbering (e.g. 2 for Fig. 1.2). */
	subNumber?: number;
	/** Canonical numeric token (e.g. "1" or "1.2"). */
	numberToken: string;
	/** Lowercase subpanel letters covered by this reference (e.g. ["d", "e", "f"]). */
	subpanels: string[];
	/** Canonical display label (e.g. "Fig. 1b", "Fig. 5d–f", "Extended Data Fig. 2b", "Table 1"). */
	canonicalLabel: string;
	primaryKey: string;
	parentKey?: string;
	keys: string[];
}

export type FigureClaimMatchResult =
	| { kind: "no_claim"; claimedRefs: [] }
	| { kind: "match"; claimedRefs: ParsedFigureReference[]; matchedKeys: string[] }
	| {
			kind: "parent_only";
			claimedRefs: ParsedFigureReference[];
			matchedParentKey: string;
			actualLabel?: string;
	  }
	| {
			kind: "conflict";
			claimedRefs: ParsedFigureReference[];
			primaryClaimedKey: string;
			primaryClaimedLabel: string;
	  };

/** Normalize a relative figure path to POSIX form without leading `./` or `/`. */
export function normalizeFigureRelativePath(rawPath: string): string {
	return rawPath
		.trim()
		.replace(/\\/g, "/")
		.replace(/^(?:\.\/)+/, "")
		.replace(/^\/+/, "");
}

/**
 * Deterministic, browser-safe figure ID derived solely from the normalized
 * relative path so stage pan/zoom state stays stable across calibration refreshes.
 */
export function stableFigureId(relativePath: string): string {
	const norm = normalizeFigureRelativePath(relativePath);
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b9;
	for (let i = 0; i < norm.length; i++) {
		const c = norm.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 0x01000193);
		h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
	}
	const hex1 = (h1 >>> 0).toString(16).padStart(8, "0");
	const hex2 = (h2 >>> 0).toString(16).padStart(8, "0");
	return `fig_${hex1}${hex2}`;
}

const PREFIX_RE_SOURCE =
	"(?:" +
	"(?<edfig>(?:Extended\\s+Data|ED)\\s+(?:Fig(?:ure)?s?\\.?)|扩展数据图)" +
	"|(?<edtable>(?:Extended\\s+Data|ED)\\s+(?:Tab(?:le)?s?\\.?)|扩展数据表)" +
	"|(?<sfig>(?:Supp(?:lementary)?\\.?\\s+(?:Fig(?:ure)?s?\\.?)|SFig\\.?|补充图|附图))" +
	"|(?<stable>(?:Supp(?:lementary)?\\.?\\s+(?:Tab(?:le)?s?\\.?)|STab(?:le)?\\.?|补充表|附表))" +
	"|(?<fig>\\bFig(?:ure)?s?\\.?|图)" +
	"|(?<table>\\bTab(?:le)?s?\\.?|表)" +
	")";

// Tail matches:
// - optional S prefix before number (e.g. Fig. S3a, Table S1, Supplementary Fig. S2b)
// - primary number (+ optional .subNumber)
// - optional subpanel spec:
//   1) parenthesized range: (d)–(f) or (d-f)
//   2) range: d–f or d-5f (with dash/en-dash/em-dash/minus/tilde)
//   3) comma/ampersand list: a, b, c (no prose swallowing)
//   4) parenthesized single: (b)
//   5) attached single: b (not followed by another ASCII letter)
//   6) spaced single: " d" ONLY when followed by end-of-string, punctuation, or non-ASCII (never "Fig. 1 a clear peak")
const DASH_CLASS = "[–—−\\-~～]";
const FIGURE_REF_RE = new RegExp(
	`${PREFIX_RE_SOURCE}\\s*(?<sPrefix>[Ss](?=\\d))?(?<num>\\d+(?:\\.\\d+)?)(?:` +
		`\\s*\\((?<prStart>[a-zA-Z])\\s*${DASH_CLASS}\\s*(?:[Ss]?\\d+\\s*)?(?<prEnd>[a-zA-Z])\\)` +
		`|\\s*\\((?<prStart2>[a-zA-Z])\\)\\s*${DASH_CLASS}\\s*\\((?<prEnd2>[a-zA-Z])\\)` +
		`|\\s*(?<rStart>[a-zA-Z])\\s*${DASH_CLASS}\\s*(?:[Ss]?\\d+\\s*)?(?<rEnd>[a-zA-Z])(?![A-Za-z])` +
		`|\\s*(?<listFirst>[a-zA-Z])(?<listRest>(?:\\s*[,，&]\\s*[a-zA-Z])+)(?![A-Za-z])` +
		`|\\s*\\((?<pSingle>[a-zA-Z])\\)` +
		`|(?<aSingle>[a-zA-Z])(?![A-Za-z])` +
		`|\\s+(?<sSingle>[a-zA-Z])(?=$|[\\s.,;:!?\\])}>】），。、；：！？\\u4e00-\\u9fff])(?!(?:\\s+[A-Za-z]{2,}))` +
		`)?`,
	"gu",
);

const ASCII_WORD_CHAR_RE = /[A-Za-z0-9_]/;

function expandLetterRange(startChar: string, endChar: string): string[] | null {
	const start = startChar.toLowerCase().charCodeAt(0);
	const end = endChar.toLowerCase().charCodeAt(0);
	if (start < 97 || start > 122 || end < 97 || end > 122) return null;
	if (end < start || end - start > 25) return null;
	const out: string[] = [];
	for (let code = start; code <= end; code++) {
		out.push(String.fromCharCode(code));
	}
	return out;
}

function formatCanonicalLabel(
	kind: PaperFigureKind,
	numberToken: string,
	subpanels: string[],
	isRange: boolean,
): string {
	const prefixMap: Record<PaperFigureKind, string> = {
		fig: "Fig.",
		table: "Table",
		edfig: "Extended Data Fig.",
		edtable: "Extended Data Table",
		sfig: "Supplementary Fig.",
		stable: "Supplementary Table",
	};
	const prefix = prefixMap[kind];
	if (subpanels.length === 0) return `${prefix} ${numberToken}`;
	if (subpanels.length === 1) return `${prefix} ${numberToken}${subpanels[0]}`;
	if (isRange) return `${prefix} ${numberToken}${subpanels[0]}–${subpanels[subpanels.length - 1]}`;
	return `${prefix} ${numberToken}${subpanels.join(",")}`;
}

function buildParsedReference(
	raw: string,
	groups: Record<string, string | undefined>,
): ParsedFigureReference | null {
	const numToken = groups.num;
	if (!numToken) return null;

	const hasSPrefix = Boolean(groups.sPrefix);
	let kind: PaperFigureKind;
	if (groups.edfig) kind = "edfig";
	else if (groups.edtable) kind = "edtable";
	else if (groups.sfig) kind = "sfig";
	else if (groups.stable) kind = "stable";
	else if (groups.table) kind = hasSPrefix ? "stable" : "table";
	else kind = hasSPrefix ? "sfig" : "fig";

	const category: "figure" | "table" =
		kind === "table" || kind === "edtable" || kind === "stable" ? "table" : "figure";

	const [primaryStr, subStr] = numToken.split(".");
	const number = Number.parseInt(primaryStr!, 10);
	if (!Number.isFinite(number)) return null;
	const subNumber = subStr !== undefined ? Number.parseInt(subStr, 10) : undefined;

	let subpanels: string[] = [];
	let isRange = false;

	const rangeStart = groups.prStart ?? groups.prStart2 ?? groups.rStart;
	const rangeEnd = groups.prEnd ?? groups.prEnd2 ?? groups.rEnd;
	if (rangeStart && rangeEnd) {
		const expanded = expandLetterRange(rangeStart, rangeEnd);
		if (expanded && expanded.length >= 2) {
			subpanels = expanded;
			isRange = true;
		} else if (expanded && expanded.length === 1) {
			subpanels = expanded;
		}
	} else if (groups.listFirst && groups.listRest) {
		const items = [
			groups.listFirst.toLowerCase(),
			...groups.listRest
				.split(/[,，&]/)
				.map((s) => s.trim().toLowerCase())
				.filter((s) => /^[a-z]$/.test(s)),
		];
		subpanels = Array.from(new Set(items)).sort();
	} else {
		const single = groups.pSingle ?? groups.aSingle ?? groups.sSingle;
		if (single) subpanels = [single.toLowerCase()];
	}

	const baseKey = `${kind}:${numToken}`;
	let primaryKey: string;
	let parentKey: string | undefined;
	const keys: string[] = [];

	if (subpanels.length === 0) {
		primaryKey = baseKey;
		parentKey = undefined;
		keys.push(baseKey);
	} else if (subpanels.length === 1) {
		primaryKey = `${baseKey}${subpanels[0]}`;
		parentKey = baseKey;
		keys.push(primaryKey);
	} else if (isRange) {
		primaryKey = `${baseKey}${subpanels[0]}-${subpanels[subpanels.length - 1]}`;
		parentKey = baseKey;
		keys.push(primaryKey);
		for (const panel of subpanels) {
			keys.push(`${baseKey}${panel}`);
		}
	} else {
		primaryKey = `${baseKey}${subpanels.join(",")}`;
		parentKey = baseKey;
		keys.push(primaryKey);
		for (const panel of subpanels) {
			keys.push(`${baseKey}${panel}`);
		}
	}

	return {
		raw: raw.trim(),
		kind,
		category,
		number,
		...(subNumber !== undefined && Number.isFinite(subNumber) ? { subNumber } : {}),
		numberToken: numToken,
		subpanels,
		canonicalLabel: formatCanonicalLabel(kind, numToken, subpanels, isRange),
		primaryKey,
		...(parentKey ? { parentKey } : {}),
		keys,
	};
}

/** Extract all canonical figure/table references occurring in free text. */
export function extractFigureReferences(text: string): ParsedFigureReference[] {
	if (!text || !text.trim()) return [];
	const out: ParsedFigureReference[] = [];
	const re = new RegExp(FIGURE_REF_RE.source, FIGURE_REF_RE.flags);
	let match: RegExpExecArray | null;
	while ((match = re.exec(text)) !== null) {
		// Prevent matching mid-identifier like "myFig. 1" for ASCII prefixes.
		const start = match.index;
		const firstChar = match[0]![0] ?? "";
		if (start > 0 && ASCII_WORD_CHAR_RE.test(firstChar) && ASCII_WORD_CHAR_RE.test(text[start - 1]!)) {
			continue;
		}
		const parsed = buildParsedReference(match[0], (match.groups ?? {}) as Record<string, string | undefined>);
		if (parsed) out.push(parsed);
	}
	return out;
}

/** Parse the first canonical figure/table reference from a label or short text. */
export function parseFigureReference(raw: string): ParsedFigureReference | null {
	const refs = extractFigureReferences(raw);
	return refs[0] ?? null;
}

/** Normalize a raw label string into its canonical primary key (or null if unparseable). */
export function normalizeCanonicalFigureKey(raw: string): string | null {
	return parseFigureReference(raw)?.primaryKey ?? null;
}

const KIND_SORT_RANK: Record<PaperFigureKind, number> = {
	fig: 10,
	table: 20,
	edfig: 30,
	edtable: 40,
	sfig: 50,
	stable: 60,
};

interface SortableFigureLike {
	path: string;
	category?: PaperFigureCategory;
	label?: string;
	primaryKey?: string;
}

function figureSortTuple(item: SortableFigureLike): {
	rank: number;
	number: number;
	subNumber: number;
	hasSubpanel: number;
	startPanel: number;
	endPanel: number;
	path: string;
} {
	const normPath = normalizeFigureRelativePath(item.path);
	if (item.category === "decorative") {
		return { rank: 90, number: 0, subNumber: 0, hasSubpanel: 0, startPanel: 0, endPanel: 0, path: normPath };
	}
	if (item.category === "unnumbered") {
		return { rank: 70, number: 0, subNumber: 0, hasSubpanel: 0, startPanel: 0, endPanel: 0, path: normPath };
	}
	const parsed = item.label ? parseFigureReference(item.label) : null;
	if (!parsed) {
		return { rank: 80, number: 0, subNumber: 0, hasSubpanel: 0, startPanel: 0, endPanel: 0, path: normPath };
	}
	const hasSubpanel = parsed.subpanels.length > 0 ? 1 : 0;
	const startPanel = parsed.subpanels.length > 0 ? parsed.subpanels[0]!.charCodeAt(0) : 0;
	const endPanel =
		parsed.subpanels.length > 0 ? parsed.subpanels[parsed.subpanels.length - 1]!.charCodeAt(0) : 0;
	return {
		rank: KIND_SORT_RANK[parsed.kind],
		number: parsed.number,
		subNumber: parsed.subNumber ?? 0,
		hasSubpanel,
		startPanel,
		endPanel,
		path: normPath,
	};
}

/**
 * Natural logical comparator for figures:
 * category/kind (Fig -> Table -> Extended Data -> Supplementary -> unnumbered -> unknown -> decorative)
 * -> primary number -> sub-number -> whole figure before subpanels -> start panel -> end panel -> path.
 */
export function comparePaperFigures(a: SortableFigureLike, b: SortableFigureLike): number {
	const ta = figureSortTuple(a);
	const tb = figureSortTuple(b);
	return (
		ta.rank - tb.rank ||
		ta.number - tb.number ||
		ta.subNumber - tb.subNumber ||
		ta.hasSubpanel - tb.hasSubpanel ||
		ta.startPanel - tb.startPanel ||
		ta.endPanel - tb.endPanel ||
		ta.path.localeCompare(tb.path)
	);
}

/**
 * Evaluate explicit figure/table claims in a caption against a verified/known
 * figure entry (supports multi-panel range inclusion and parent-only soft warning).
 */
export function matchFigureClaim(
	captionText: string,
	entry: Pick<PaperFigureEntry, "label" | "primaryKey" | "parentKey" | "keys" | "category" | "status">,
): FigureClaimMatchResult {
	const claimedRefs = extractFigureReferences(captionText);
	if (claimedRefs.length === 0) {
		return { kind: "no_claim", claimedRefs: [] };
	}

	const entryKeys = new Set(entry.keys);
	const matchedKeys: string[] = [];
	for (const ref of claimedRefs) {
		for (const key of ref.keys) {
			if (entryKeys.has(key)) matchedKeys.push(key);
		}
	}
	if (matchedKeys.length > 0) {
		return { kind: "match", claimedRefs, matchedKeys: Array.from(new Set(matchedKeys)) };
	}

	// Single/range subpanel image cited only by its parent figure number (e.g. Fig. 1 for Fig. 1a).
	if (entry.parentKey) {
		for (const ref of claimedRefs) {
			if (ref.subpanels.length === 0 && ref.primaryKey === entry.parentKey) {
				return {
					kind: "parent_only",
					claimedRefs,
					matchedParentKey: entry.parentKey,
					...(entry.label ? { actualLabel: entry.label } : {}),
				};
			}
		}
	}

	const primary = claimedRefs[0]!;
	return {
		kind: "conflict",
		claimedRefs,
		primaryClaimedKey: primary.primaryKey,
		primaryClaimedLabel: primary.raw,
	};
}

/**
 * Fuse raw document-extracted figures with a persisted `PaperFigureIndex`:
 * - Applies calibrated / manual metadata (label, keys, summary, category, status, source)
 * - Sorts non-decorative items within each page in natural logical order
 * - Separates `decorative` items into `ignoredFigures`
 * - Degrades uncalibrated items honestly (`status: "unverified"`, `source: "heuristic"`,
 *   no fabricated canonical label, while preserving heuristic `caption`).
 */
export function fusePaperFiguresWithIndex(
	rawGroups: readonly RawPaperFigurePageGroup[],
	index: PaperFigureIndex | null | undefined,
	assetUrlForPath: (relativePath: string) => string,
): {
	figures: PaperDocumentFigurePageGroup[];
	ignoredFigures: PaperDocumentFigureItem[];
} {
	const figures: PaperDocumentFigurePageGroup[] = [];
	const ignoredFigures: PaperDocumentFigureItem[] = [];

	const sortedGroups = [...rawGroups].sort((a, b) => a.page - b.page);

	for (const group of sortedGroups) {
		const mainItems: PaperDocumentFigureItem[] = [];

		for (const raw of group.items) {
			const normPath = normalizeFigureRelativePath(raw.path);
			const id = stableFigureId(normPath);
			const indexed = index?.entries[normPath];
			const assetUrl = assetUrlForPath(normPath);

			if (indexed) {
				const parsed = indexed.label ? parseFigureReference(indexed.label) : null;
				const primaryKey = indexed.primaryKey ?? parsed?.primaryKey;
				const parentKey = indexed.parentKey ?? parsed?.parentKey;
				const keys =
					indexed.keys && indexed.keys.length > 0
						? indexed.keys
						: parsed?.keys ?? [];
				const summary = indexed.summary?.trim() ?? "";
				const item: PaperDocumentFigureItem = {
					id,
					page: group.page,
					path: normPath,
					assetUrl,
					caption: summary || raw.caption,
					summary,
					...(indexed.label ? { label: indexed.label } : {}),
					...(primaryKey ? { primaryKey } : {}),
					...(parentKey ? { parentKey } : {}),
					keys,
					category: indexed.category,
					status: indexed.status,
					source: indexed.source,
					...(raw.paragraphId ? { paragraphId: raw.paragraphId } : {}),
					...(raw.regions ? { regions: raw.regions } : {}),
					...(indexed.model ? { model: indexed.model } : {}),
					...(indexed.updatedAt ? { updatedAt: indexed.updatedAt } : {}),
				};
				if (indexed.category === "decorative") {
					ignoredFigures.push(item);
				} else {
					mainItems.push(item);
				}
			} else {
				// Honest uncalibrated fallback: preserve heuristic caption for context,
				// never fabricate a verified/canonical figure label from Markdown order.
				mainItems.push({
					id,
					page: group.page,
					path: normPath,
					assetUrl,
					caption: raw.caption,
					summary: "",
					keys: [],
					category: "figure",
					status: "unverified",
					source: "heuristic",
					...(raw.paragraphId ? { paragraphId: raw.paragraphId } : {}),
					...(raw.regions ? { regions: raw.regions } : {}),
				});
			}
		}

		if (mainItems.length > 0) {
			mainItems.sort(comparePaperFigures);
			figures.push({ page: group.page, items: mainItems });
		}
	}

	ignoredFigures.sort((a, b) => a.page - b.page || a.path.localeCompare(b.path));
	return { figures, ignoredFigures };
}

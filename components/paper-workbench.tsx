"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeftIcon, LocateFixedIcon, PanelLeftOpenIcon } from "lucide-react";
import type { LhViewMessage, PaperSessionState, TutorCitation } from "@/src/core";
import { messageAnchorId } from "@/src/core";
import {
	PaperWorkbenchContext,
	extractParagraphTurnMapFromUiMessages,
	extractShowImageTurnsFromUiMessages,
	extractTranslationsFromUiMessages,
	type PaperDocumentFigure,
	type PaperDocumentPayload,
	type PaperParagraphTurnAnchor,
	type PaperStageFigure,
} from "@/components/paper-workbench-context";
import { PaperFigureStage } from "@/components/paper-figure-stage";
import { extractFigureCanonicalKeys } from "@/components/paper-inline-anchors";
import { PaperPdfReader, type PdfDocumentLoader, type PdfJumpRequest } from "@/components/paper-pdf-reader";
import { PaperReaderToolbar, type PaperReaderViewMode } from "@/components/paper-reader-toolbar";
import {
	StructuredBilingualReader,
	type BilingualDisplayMode,
	type TranslationErrorEntry,
} from "@/components/paper-structured-reader";
import { cn } from "@/lib/utils";

const SPLIT_STORAGE_KEY = "lh-paper-workbench-split";
const COLLAPSED_STORAGE_KEY = "lh-paper-workbench-collapsed";
const STAGE_HEIGHT_STORAGE_KEY = "lh-paper-figure-stage-height";
const DEFAULT_SPLIT_PERCENT = 52;
const MIN_SPLIT_PERCENT = 28;
const MAX_SPLIT_PERCENT = 72;
const DEFAULT_STAGE_HEIGHT_PERCENT = 42;
const MIN_STAGE_HEIGHT_PERCENT = 22;
const MAX_STAGE_HEIGHT_PERCENT = 75;
const NARROW_BREAKPOINT = 960;

function readStoredStageHeight(): number {
	try {
		const raw = window.localStorage.getItem(STAGE_HEIGHT_STORAGE_KEY);
		if (!raw) return DEFAULT_STAGE_HEIGHT_PERCENT;
		const parsed = Number.parseFloat(raw);
		if (!Number.isFinite(parsed)) return DEFAULT_STAGE_HEIGHT_PERCENT;
		return Math.min(MAX_STAGE_HEIGHT_PERCENT, Math.max(MIN_STAGE_HEIGHT_PERCENT, parsed));
	} catch {
		return DEFAULT_STAGE_HEIGHT_PERCENT;
	}
}

function readStoredSplit(): number {
	try {
		const raw = window.localStorage.getItem(SPLIT_STORAGE_KEY);
		if (!raw) return DEFAULT_SPLIT_PERCENT;
		const parsed = Number.parseFloat(raw);
		if (!Number.isFinite(parsed)) return DEFAULT_SPLIT_PERCENT;
		return Math.min(MAX_SPLIT_PERCENT, Math.max(MIN_SPLIT_PERCENT, parsed));
	} catch {
		return DEFAULT_SPLIT_PERCENT;
	}
}

function readStoredCollapsed(): boolean {
	try {
		return window.localStorage.getItem(COLLAPSED_STORAGE_KEY) === "true";
	} catch {
		return false;
	}
}

function scheduleScroll(fn: () => void): () => void {
	if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
		const id = window.requestAnimationFrame(fn);
		return () => window.cancelAnimationFrame(id);
	}
	const id = setTimeout(fn, 0);
	return () => clearTimeout(id);
}

interface PaperWorkbenchProps {
	chatId: string;
	paperState: PaperSessionState;
	messages: ReadonlyArray<LhViewMessage>;
	children: ReactNode;
	rightOverlay?: ReactNode;
	pdfLoader?: PdfDocumentLoader;
	rightScrollElement?: HTMLElement | null;
	onRegisterLeftPane?: (element: HTMLElement | null) => void;
	onRegisterCitationLocator?: (locator: ((citation: TutorCitation) => boolean) | null) => void;
}

export function PaperWorkbench({
	chatId,
	paperState,
	messages,
	children,
	rightOverlay,
	pdfLoader,
	rightScrollElement,
	onRegisterLeftPane,
	onRegisterCitationLocator,
}: PaperWorkbenchProps) {
	const rootRef = useRef<HTMLDivElement | null>(null);
	const leftPaneRef = useRef<HTMLDivElement | null>(null);
	const leftScrollRef = useRef<HTMLDivElement | null>(null);
	const rightPaneRef = useRef<HTMLDivElement | null>(null);
	const savedRightScrollTopRef = useRef<number | null>(null);
	const mountedRef = useRef(true);
	const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const programmaticTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const isProgrammaticScrollRef = useRef(false);
	const cancelScrollRef = useRef<(() => void) | null>(null);
	const lastTurnKeyRef = useRef<string | null>(null);
	const lastExcerptTurnKeyRef = useRef<string | null>(null);

	const [doc, setDoc] = useState<PaperDocumentPayload | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [fetchNonce, setFetchNonce] = useState(0);

	const [splitPercent, setSplitPercent] = useState<number>(() =>
		typeof window !== "undefined" ? readStoredSplit() : DEFAULT_SPLIT_PERCENT,
	);
	const [leftCollapsed, setLeftCollapsed] = useState<boolean>(() =>
		typeof window !== "undefined" ? readStoredCollapsed() : false,
	);
	const [isNarrow, setIsNarrow] = useState<boolean>(() =>
		typeof window !== "undefined" ? window.innerWidth > 0 && window.innerWidth < NARROW_BREAKPOINT : false,
	);
	const [narrowTab, setNarrowTab] = useState<"paper" | "chat">("chat");
	const [showNarrowReturn, setShowNarrowReturn] = useState(false);

	const [activeParagraphRange, setActiveParagraphRange] = useState<{ start: number; end: number } | null>(null);
	const [currentReadingRange, setCurrentReadingRange] = useState<{ start: number; end: number } | null>(null);
	const [followState, setFollowState] = useState<"following" | "detached">("following");
	const [pulsingRange, setPulsingRange] = useState<{ start: number; end: number } | null>(null);
	const [onDemandTranslations, setOnDemandTranslations] = useState<Record<string, string>>({});
	const [translatingIds, setTranslatingIds] = useState<ReadonlySet<string>>(() => new Set());
	const [translationErrors, setTranslationErrors] = useState<Record<string, TranslationErrorEntry>>({});
	const inFlightIdsRef = useRef<Set<string>>(new Set());

	const [stageQueue, setStageQueue] = useState<PaperStageFigure[]>([]);
	const [activeFigureId, setActiveFigureId] = useState<string | null>(null);
	const [stageCollapsed, setStageCollapsed] = useState(false);
	const [stageFullPane, setStageFullPane] = useState(false);
	const [stageLocked, setStageLocked] = useState(false);
	const [queuedNotice, setQueuedNotice] = useState<string | null>(null);
	const [stageHeightPercent, setStageHeightPercent] = useState<number>(() =>
		typeof window !== "undefined" ? readStoredStageHeight() : DEFAULT_STAGE_HEIGHT_PERCENT,
	);
	const [readerViewMode, setReaderViewMode] = useState<PaperReaderViewMode>("structured");
	const [bilingualDisplayMode, setBilingualDisplayMode] = useState<BilingualDisplayMode>("bilingual");
	const [pdfJumpRequest, setPdfJumpRequest] = useState<PdfJumpRequest | null>(null);
	const pdfJumpNonceRef = useRef(0);

	const artifactKey = paperState.artifacts?.markdownPath ?? "";

	useEffect(() => {
		setOnDemandTranslations({});
		setTranslatingIds(new Set());
		setTranslationErrors({});
		inFlightIdsRef.current.clear();
		setReaderViewMode("structured");
		setPdfJumpRequest(null);
		setFollowState("following");
		setCurrentReadingRange(null);
		setShowNarrowReturn(false);
		lastExcerptTurnKeyRef.current = null;
	}, [chatId]);

	useEffect(() => {
		if (doc && !doc.hasPdf && readerViewMode === "pdf") {
			setReaderViewMode("structured");
		}
	}, [doc, readerViewMode]);

	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		setError(null);
		fetch(`/api/chats/${encodeURIComponent(chatId)}/paper/document`)
			.then(async (res) => {
				if (!res.ok) {
					const data = (await res.json().catch(() => null)) as { error?: string } | null;
					throw new Error(data?.error || `加载论文失败 (${res.status})`);
				}
				return (await res.json()) as PaperDocumentPayload;
			})
			.then((payload) => {
				if (cancelled) return;
				setDoc(payload);
				setLoading(false);
			})
			.catch((err) => {
				if (cancelled) return;
				setError(err instanceof Error ? err.message : String(err));
				setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [chatId, artifactKey, fetchNonce]);

	useEffect(() => {
		const el = rootRef.current;
		if (!el) return;
		const updateWidth = (width: number) => {
			if (width > 0) {
				setIsNarrow(width < NARROW_BREAKPOINT);
			} else if (typeof window !== "undefined" && window.innerWidth > 0) {
				setIsNarrow(window.innerWidth < NARROW_BREAKPOINT);
			}
		};
		updateWidth(el.clientWidth);

		if (typeof ResizeObserver !== "undefined") {
			const observer = new ResizeObserver((entries) => {
				const entry = entries[0];
				if (entry) updateWidth(entry.contentRect.width);
			});
			observer.observe(el);
			return () => observer.disconnect();
		}
		return undefined;
	}, []);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			if (pulseTimerRef.current) {
				clearTimeout(pulseTimerRef.current);
				pulseTimerRef.current = null;
			}
			if (programmaticTimerRef.current) {
				clearTimeout(programmaticTimerRef.current);
				programmaticTimerRef.current = null;
			}
			cancelScrollRef.current?.();
			cancelScrollRef.current = null;
		};
	}, []);

	const liveExcerpt = useMemo(() => extractTranslationsFromUiMessages(messages), [messages]);
	const showImageTurns = useMemo(() => extractShowImageTurnsFromUiMessages(messages), [messages]);
	const paragraphTurnMap = useMemo(() => extractParagraphTurnMapFromUiMessages(messages), [messages]);

	useEffect(() => {
		const { latestTurnKey, latestTurnFigures } = showImageTurns;
		if (!latestTurnKey || latestTurnFigures.length === 0) return;
		if (lastTurnKeyRef.current === latestTurnKey) return;
		lastTurnKeyRef.current = latestTurnKey;

		if (stageLocked) {
			setStageQueue((prev) => {
				const existingIds = new Set(prev.map((f) => f.id));
				const additions = latestTurnFigures.filter((f) => !existingIds.has(f.id));
				if (additions.length === 0) return prev;
				setQueuedNotice(`已锁图：已将 ${additions.length} 张新图加入切换条`);
				return [...prev, ...additions];
			});
			return;
		}

		setStageQueue(latestTurnFigures);
		setActiveFigureId(latestTurnFigures[0]!.id);
		setStageCollapsed(false);
		setQueuedNotice(null);
	}, [showImageTurns, stageLocked]);

	const mergedTranslations = useMemo(
		() => ({
			...(doc?.translations ?? {}),
			...onDemandTranslations,
			...liveExcerpt.translations,
		}),
		[doc?.translations, onDemandTranslations, liveExcerpt.translations],
	);

	const requestTranslation = useCallback(
		async (targetKey: string, paragraphIds: string[]) => {
			if (paragraphIds.length === 0) return;
			if (paragraphIds.some((id) => inFlightIdsRef.current.has(id))) return;

			for (const id of paragraphIds) inFlightIdsRef.current.add(id);
			setTranslatingIds(new Set(inFlightIdsRef.current));
			setTranslationErrors((prev) => {
				if (!(targetKey in prev)) return prev;
				const next = { ...prev };
				delete next[targetKey];
				return next;
			});

			try {
				const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/paper/translate`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(
						paragraphIds.length === 1
							? { paragraphId: paragraphIds[0] }
							: { paragraphIds },
					),
				});
				const payload = (await res.json().catch(() => null)) as {
					translations?: Record<string, string>;
					error?: string;
				} | null;

				if (!res.ok || !payload?.translations) {
					const message = payload?.error || `翻译失败 (${res.status})`;
					if (mountedRef.current) {
						setTranslationErrors((prev) => ({
							...prev,
							[targetKey]: { message, retryIds: paragraphIds },
						}));
					}
					return;
				}

				if (mountedRef.current) {
					setOnDemandTranslations((prev) => ({
						...prev,
						...payload.translations,
					}));
				}
			} catch (err) {
				if (mountedRef.current) {
					setTranslationErrors((prev) => ({
						...prev,
						[targetKey]: {
							message: err instanceof Error ? err.message : "翻译请求失败",
							retryIds: paragraphIds,
						},
					}));
				}
			} finally {
				for (const id of paragraphIds) inFlightIdsRef.current.delete(id);
				if (mountedRef.current) {
					setTranslatingIds(new Set(inFlightIdsRef.current));
				}
			}
		},
		[chatId],
	);

	const effectiveBilingual = useMemo(() => {
		if (liveExcerpt.anyBilingual) return true;
		if (doc) return doc.bilingual;
		if (liveExcerpt.allNonBilingual) return false;
		return true;
	}, [doc, liveExcerpt.anyBilingual, liveExcerpt.allNonBilingual]);

	const handleToggleCollapse = useCallback((next: boolean) => {
		setLeftCollapsed(next);
		try {
			window.localStorage.setItem(COLLAPSED_STORAGE_KEY, next ? "true" : "false");
		} catch {
			// Ignore storage failures
		}
	}, []);

	const handleResizePointerDown = useCallback(
		(e: React.PointerEvent<HTMLDivElement>) => {
			const container = rootRef.current;
			if (!container) return;
			e.preventDefault();
			const rect = container.getBoundingClientRect();
			if (!rect || rect.width <= 0) return;

			let latest = splitPercent;
			const onMove = (ev: PointerEvent) => {
				const pct = ((ev.clientX - rect.left) / rect.width) * 100;
				latest = Math.round(Math.min(MAX_SPLIT_PERCENT, Math.max(MIN_SPLIT_PERCENT, pct)) * 10) / 10;
				setSplitPercent(latest);
			};
			const onUp = () => {
				window.removeEventListener("pointermove", onMove);
				window.removeEventListener("pointerup", onUp);
				try {
					window.localStorage.setItem(SPLIT_STORAGE_KEY, String(latest));
				} catch {
					// Ignore storage failures
				}
			};
			window.addEventListener("pointermove", onMove);
			window.addEventListener("pointerup", onUp);
		},
		[splitPercent],
	);

	const figurePageLookup = useMemo(() => {
		const byPath = new Map<string, number>();
		const byBase = new Map<string, number>();
		for (const group of doc?.figures ?? []) {
			for (const item of group.items) {
				const norm = item.path.replace(/\\/g, "/");
				byPath.set(norm, item.page);
				const base = norm.split("/").pop();
				if (base && !byBase.has(base)) byBase.set(base, item.page);
			}
		}
		return { byPath, byBase };
	}, [doc?.figures]);

	const resolveFigurePage = useCallback(
		(fig: PaperStageFigure): number | undefined => {
			if (typeof fig.page === "number" && fig.page > 0) return fig.page;
			const norm = fig.path.replace(/\\/g, "/");
			if (figurePageLookup.byPath.has(norm)) return figurePageLookup.byPath.get(norm);
			const base = norm.split("/").pop();
			return base ? figurePageLookup.byBase.get(base) : undefined;
		},
		[figurePageLookup],
	);

	const enrichedStageQueue = useMemo(
		() =>
			stageQueue.map((fig) => {
				const page = resolveFigurePage(fig);
				return page && page !== fig.page ? { ...fig, page } : fig;
			}),
		[resolveFigurePage, stageQueue],
	);

	const jumpToNarrowPaperFromChat = useCallback(() => {
		if (!isNarrow) return;
		if (narrowTab === "chat") {
			const scroller = rightScrollElement ?? rightPaneRef.current;
			savedRightScrollTopRef.current = scroller ? scroller.scrollTop : null;
			setShowNarrowReturn(true);
		}
		setNarrowTab("paper");
	}, [isNarrow, narrowTab, rightScrollElement]);

	const locateExplanationTurn = useCallback(
		(anchor: PaperParagraphTurnAnchor) => {
			if (isNarrow) {
				setNarrowTab("chat");
				setShowNarrowReturn(false);
			}
			scheduleScroll(() => {
				const container = rightScrollElement ?? rightPaneRef.current;
				if (!container) return;
				const selectors = [
					anchor.sourceMessageId ? `#${messageAnchorId(anchor.sourceMessageId)}` : null,
					anchor.sourceMessageId ? `[data-source-message-id="${anchor.sourceMessageId}"]` : null,
					`[data-message-id="${anchor.messageId}"]`,
					`[data-testid="paper-excerpt-locator"][data-paragraph-start="${anchor.paragraphStart}"][data-paragraph-end="${anchor.paragraphEnd}"]`,
				].filter((s): s is string => Boolean(s));

				let target: HTMLElement | null = null;
				for (const sel of selectors) {
					target = container.querySelector(sel) as HTMLElement | null;
					if (target) break;
				}
				if (!target) return;
				if (typeof target.scrollIntoView === "function") {
					target.scrollIntoView({ behavior: "smooth", block: "center" });
				}
				target.classList.add("lh-source-highlight");
				setTimeout(() => {
					target?.classList.remove("lh-source-highlight");
				}, 1600);
			});
		},
		[isNarrow, rightScrollElement],
	);

	const handleNarrowReturnToChat = useCallback(() => {
		setNarrowTab("chat");
		setShowNarrowReturn(false);
		const savedTop = savedRightScrollTopRef.current;
		if (savedTop !== null) {
			scheduleScroll(() => {
				const scroller = rightScrollElement ?? rightPaneRef.current;
				if (scroller) scroller.scrollTop = savedTop;
			});
		}
	}, [rightScrollElement]);

	const jumpToPdfPage = useCallback(
		(page: number) => {
			if (!doc?.hasPdf) return;
			const clamped = Math.max(1, Math.min(doc.pageCount || page, Math.trunc(page)));
			setReaderViewMode("pdf");
			setStageFullPane(false);
			if (leftCollapsed) {
				handleToggleCollapse(false);
			}
			jumpToNarrowPaperFromChat();
			pdfJumpNonceRef.current += 1;
			setPdfJumpRequest({ page: clamped, nonce: pdfJumpNonceRef.current });
		},
		[doc?.hasPdf, doc?.pageCount, handleToggleCollapse, jumpToNarrowPaperFromChat, leftCollapsed],
	);

	const scrollLeftToParagraph = useCallback((start: number) => {
		cancelScrollRef.current?.();
		cancelScrollRef.current = scheduleScroll(() => {
			const scroller = leftScrollRef.current;
			if (!scroller) return;
			const target = scroller.querySelector(`[data-paper-paragraph-id="p${start}"]`) as HTMLElement | null;
			if (target && typeof target.scrollIntoView === "function") {
				isProgrammaticScrollRef.current = true;
				target.scrollIntoView({ behavior: "smooth", block: "center" });
				const hasLayout =
					typeof target.getBoundingClientRect === "function" && target.getBoundingClientRect().height > 0;
				if (programmaticTimerRef.current) clearTimeout(programmaticTimerRef.current);
				if (hasLayout) {
					programmaticTimerRef.current = setTimeout(() => {
						isProgrammaticScrollRef.current = false;
					}, 260);
				} else {
					isProgrammaticScrollRef.current = false;
				}
			}
		});
	}, []);

	useEffect(() => {
		const { latestExcerptTurnKey, latestExcerptRange } = liveExcerpt;
		if (!latestExcerptTurnKey || !latestExcerptRange) return;
		setCurrentReadingRange(latestExcerptRange);
		if (lastExcerptTurnKeyRef.current === null) {
			lastExcerptTurnKeyRef.current = latestExcerptTurnKey;
			setActiveParagraphRange((prev) => prev ?? latestExcerptRange);
			return;
		}
		if (lastExcerptTurnKeyRef.current === latestExcerptTurnKey) return;
		lastExcerptTurnKeyRef.current = latestExcerptTurnKey;

		if (followState === "following") {
			setActiveParagraphRange(latestExcerptRange);
			if (doc && readerViewMode === "structured") {
				scrollLeftToParagraph(latestExcerptRange.start);
			}
		}
	}, [doc, followState, liveExcerpt.latestExcerptRange, liveExcerpt.latestExcerptTurnKey, readerViewMode, scrollLeftToParagraph]);

	const locateParagraphRange = useCallback(
		(start: number, end: number) => {
			setFollowState("following");
			setActiveParagraphRange({ start, end });
			setPulsingRange({ start, end });
			if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
			pulseTimerRef.current = setTimeout(() => {
				if (mountedRef.current) setPulsingRange(null);
			}, 1600);

			if (leftCollapsed) {
				handleToggleCollapse(false);
			}
			jumpToNarrowPaperFromChat();

			if (readerViewMode === "pdf" && doc?.hasPdf) {
				const para = doc.paragraphs.find((p) => p.index === start);
				const targetPage = para?.page ?? 1;
				pdfJumpNonceRef.current += 1;
				setPdfJumpRequest({ page: targetPage, nonce: pdfJumpNonceRef.current });
				return;
			}

			scrollLeftToParagraph(start);
		},
		[doc?.hasPdf, doc?.paragraphs, handleToggleCollapse, jumpToNarrowPaperFromChat, leftCollapsed, readerViewMode, scrollLeftToParagraph],
	);

	const locatePaperCitation = useCallback(
		(citation: TutorCitation): boolean => {
			if (citation.sourceType !== "paper") return false;
			if (citation.paragraphIndex && citation.paragraphIndex > 0) {
				locateParagraphRange(citation.paragraphIndex, citation.paragraphIndex);
				return true;
			}
			if (citation.page && citation.page > 0) {
				if (doc?.hasPdf && readerViewMode === "pdf") {
					jumpToPdfPage(citation.page);
					return true;
				}
				const para = doc?.paragraphs.find((p) => p.page === citation.page);
				if (para) {
					locateParagraphRange(para.index, para.index);
					return true;
				}
				if (doc?.hasPdf) {
					jumpToPdfPage(citation.page);
					return true;
				}
			}
			return false;
		},
		[doc?.hasPdf, doc?.paragraphs, jumpToPdfPage, locateParagraphRange, readerViewMode],
	);

	useEffect(() => {
		onRegisterCitationLocator?.(locatePaperCitation);
		return () => onRegisterCitationLocator?.(null);
	}, [locatePaperCitation, onRegisterCitationLocator]);

	useEffect(() => {
		onRegisterLeftPane?.(leftCollapsed && !isNarrow ? null : leftPaneRef.current);
		return () => onRegisterLeftPane?.(null);
	}, [isNarrow, leftCollapsed, narrowTab, onRegisterLeftPane]);

	useEffect(() => {
		if (isNarrow && rightOverlay) {
			setNarrowTab("chat");
		}
	}, [isNarrow, rightOverlay]);

	const handleStageResizePointerDown = useCallback(
		(e: React.PointerEvent<HTMLDivElement>) => {
			const container = leftPaneRef.current;
			if (!container) return;
			e.preventDefault();
			const rect = container.getBoundingClientRect();
			if (!rect || rect.height <= 0) return;

			let latest = stageHeightPercent;
			const onMove = (ev: PointerEvent) => {
				const pct = ((ev.clientY - rect.top) / rect.height) * 100;
				latest =
					Math.round(Math.min(MAX_STAGE_HEIGHT_PERCENT, Math.max(MIN_STAGE_HEIGHT_PERCENT, pct)) * 10) / 10;
				setStageHeightPercent(latest);
			};
			const onUp = () => {
				window.removeEventListener("pointermove", onMove);
				window.removeEventListener("pointerup", onUp);
				try {
					window.localStorage.setItem(STAGE_HEIGHT_STORAGE_KEY, String(latest));
				} catch {
					// Ignore storage failures
				}
			};
			window.addEventListener("pointermove", onMove);
			window.addEventListener("pointerup", onUp);
		},
		[stageHeightPercent],
	);

	const pinFigure = useCallback(
		(figure: PaperStageFigure) => {
			setStageQueue((prev) => {
				if (prev.some((f) => f.id === figure.id)) return prev;
				return [...prev, figure];
			});
			setActiveFigureId(figure.id);
			setStageCollapsed(false);
			setQueuedNotice(null);
			if (leftCollapsed) {
				handleToggleCollapse(false);
			}
			jumpToNarrowPaperFromChat();
		},
		[handleToggleCollapse, jumpToNarrowPaperFromChat, leftCollapsed],
	);

	const handlePinCatalogFigure = useCallback(
		(fig: PaperDocumentFigure) => {
			pinFigure({
				id: `catalog:${fig.id}`,
				path: fig.path,
				caption: fig.caption,
				label: fig.label,
				page: fig.page,
				assetUrl: fig.assetUrl,
			});
		},
		[pinFigure],
	);

	const shownFigureIndex = useMemo(() => {
		const map = new Map<string, PaperStageFigure>();
		for (const fig of showImageTurns.allFigures) {
			const page = resolveFigurePage(fig);
			const enriched = page && page !== fig.page ? { ...fig, page } : fig;
			for (const key of extractFigureCanonicalKeys(enriched)) {
				if (!map.has(key)) map.set(key, enriched);
			}
		}
		return map;
	}, [resolveFigurePage, showImageTurns.allFigures]);

	const shownFigureKeys = useMemo(() => Array.from(shownFigureIndex.keys()), [shownFigureIndex]);

	const docFigureIndex = useMemo(() => {
		const map = new Map<string, PaperStageFigure>();
		for (const group of doc?.figures ?? []) {
			for (const item of group.items) {
				const stageFig: PaperStageFigure = {
					id: `catalog:${item.id}`,
					path: item.path,
					caption: item.caption,
					label: item.label,
					page: item.page,
					assetUrl: item.assetUrl,
				};
				for (const key of extractFigureCanonicalKeys(stageFig)) {
					if (!map.has(key)) map.set(key, stageFig);
				}
			}
		}
		return map;
	}, [doc?.figures]);

	const findFigureByKey = useCallback(
		(key: string): PaperStageFigure | null => {
			return shownFigureIndex.get(key) ?? docFigureIndex.get(key) ?? null;
		},
		[docFigureIndex, shownFigureIndex],
	);

	const getParagraphPreview = useCallback(
		(index: number) => {
			const para = doc?.paragraphs.find((p) => p.index === index);
			if (!para) return null;
			const plain = para.text
				.replace(/^#{1,6}\s+/, "")
				.replace(/\s+/g, " ")
				.trim();
			const sentenceMatch = /^(.+?[。！？.!?])(?:\s|$)/.exec(plain);
			const rawSentence = sentenceMatch ? sentenceMatch[1]! : plain;
			const firstSentence = rawSentence.length > 90 ? `${rawSentence.slice(0, 87)}…` : rawSentence;
			return { firstSentence, page: para.page };
		},
		[doc?.paragraphs],
	);

	const ctxValue = useMemo(
		() => ({
			isPaperWorkbench: true as const,
			activeParagraphRange,
			pulsingRange,
			locateParagraphRange,
			activeFigureId: stageCollapsed ? null : activeFigureId,
			pinFigure,
			shownFigureKeys,
			getParagraphPreview,
			findFigureByKey,
		}),
		[
			activeFigureId,
			activeParagraphRange,
			findFigureByKey,
			getParagraphPreview,
			locateParagraphRange,
			pinFigure,
			pulsingRange,
			shownFigureKeys,
			stageCollapsed,
		],
	);

	const followTargetRange = currentReadingRange ?? activeParagraphRange;
	const effectiveViewMode: PaperReaderViewMode = doc?.hasPdf && readerViewMode === "pdf" ? "pdf" : "structured";

	useEffect(() => {
		if (effectiveViewMode !== "structured" || !doc) return;
		const scroller = leftScrollRef.current;
		if (!scroller) return;

		const clearProgrammatic = () => {
			isProgrammaticScrollRef.current = false;
			if (programmaticTimerRef.current) {
				clearTimeout(programmaticTimerRef.current);
				programmaticTimerRef.current = null;
			}
		};

		const onScroll = () => {
			if (isProgrammaticScrollRef.current) return;
			const targetRange = currentReadingRange ?? activeParagraphRange;
			if (!targetRange) return;
			const targetEl = scroller.querySelector(`[data-paper-paragraph-id="p${targetRange.start}"]`) as HTMLElement | null;
			if (targetEl && typeof targetEl.getBoundingClientRect === "function" && typeof scroller.getBoundingClientRect === "function") {
				const sRect = scroller.getBoundingClientRect();
				const tRect = targetEl.getBoundingClientRect();
				if (sRect.height > 0 && tRect.height > 0) {
					const inView = tRect.bottom >= sRect.top + 8 && tRect.top <= sRect.bottom - 8;
					if (inView) return;
				}
			}
			setFollowState("detached");
		};

		scroller.addEventListener("wheel", clearProgrammatic, { passive: true });
		scroller.addEventListener("touchmove", clearProgrammatic, { passive: true });
		scroller.addEventListener("scroll", onScroll, { passive: true });
		return () => {
			scroller.removeEventListener("wheel", clearProgrammatic);
			scroller.removeEventListener("touchmove", clearProgrammatic);
			scroller.removeEventListener("scroll", onScroll);
		};
	}, [activeParagraphRange, currentReadingRange, doc, effectiveViewMode]);

	const hasStageFigures = enrichedStageQueue.length > 0;
	const showStage = hasStageFigures && !stageCollapsed;
	const pdfAssetUrl = `/api/chats/${encodeURIComponent(chatId)}/paper/asset?kind=pdf`;

	const readerNode = (
		<div className="relative flex min-h-0 flex-1 flex-col bg-background">
			<PaperReaderToolbar
				document={doc}
				viewMode={effectiveViewMode}
				onChangeViewMode={setReaderViewMode}
				displayMode={bilingualDisplayMode}
				onChangeDisplayMode={setBilingualDisplayMode}
				bilingual={effectiveBilingual}
				onCollapseLeft={isNarrow ? undefined : () => handleToggleCollapse(true)}
				stageCollapsed={stageCollapsed}
				hasStageFigures={hasStageFigures}
				onReopenStage={() => setStageCollapsed(false)}
				onPinCatalogFigure={handlePinCatalogFigure}
				onViewPdfPage={jumpToPdfPage}
			/>
			{effectiveViewMode === "pdf" ? (
				<PaperPdfReader
					pdfUrl={pdfAssetUrl}
					jumpRequest={pdfJumpRequest}
					pdfLoader={pdfLoader}
				/>
			) : (
				<StructuredBilingualReader
					document={doc}
					loading={loading}
					error={error}
					onRetry={() => setFetchNonce((n) => n + 1)}
					translations={mergedTranslations}
					bilingual={effectiveBilingual}
					displayMode={bilingualDisplayMode}
					activeRange={activeParagraphRange}
					pulsingRange={pulsingRange}
					scrollContainerRef={leftScrollRef}
					translatingIds={translatingIds}
					translationErrors={translationErrors}
					onTranslateParagraph={(paragraphId) => void requestTranslation(paragraphId, [paragraphId])}
					onTranslateSection={(sectionId, paragraphIds) => void requestTranslation(sectionId, paragraphIds)}
					onRetryTranslation={(targetKey, paragraphIds) => void requestTranslation(targetKey, paragraphIds)}
					explainedTurns={paragraphTurnMap}
					onLocateExplanation={locateExplanationTurn}
				/>
			)}
			{followState === "detached" && followTargetRange && (
				<button
					type="button"
					data-testid="paper-follow-return"
					onClick={() => locateParagraphRange(followTargetRange.start, followTargetRange.end)}
					className="absolute right-4 bottom-4 z-20 inline-flex items-center gap-1.5 rounded-full border border-border/80 bg-background/95 px-3 py-1.5 text-xs font-medium text-foreground shadow-md backdrop-blur-xs transition-colors hover:border-primary/45 hover:bg-muted"
				>
					<LocateFixedIcon className="size-3.5 text-primary" />
					<span>回到当前精读位置</span>
				</button>
			)}
		</div>
	);

	const leftPaneNode = (
		<>
			{showStage && (
				<PaperFigureStage
					queue={enrichedStageQueue}
					activeFigureId={activeFigureId}
					onSelectFigure={(id) => {
						setActiveFigureId(id);
						setQueuedNotice(null);
					}}
					locked={stageLocked}
					onToggleLock={() => setStageLocked((v) => !v)}
					fullPane={stageFullPane}
					onToggleFullPane={() => setStageFullPane((v) => !v)}
					onCollapse={() => {
						setStageFullPane(false);
						setStageCollapsed(true);
					}}
					queuedNotice={queuedNotice}
					onDismissNotice={() => setQueuedNotice(null)}
					heightPercent={stageHeightPercent}
					hasPdf={Boolean(doc?.hasPdf)}
					onViewPdfPage={jumpToPdfPage}
				/>
			)}
			{showStage && !stageFullPane && (
				<div
					data-testid="paper-figure-stage-resizer"
					role="separator"
					aria-orientation="horizontal"
					aria-label="调整图表对照台与正文高度"
					aria-valuemin={MIN_STAGE_HEIGHT_PERCENT}
					aria-valuemax={MAX_STAGE_HEIGHT_PERCENT}
					aria-valuenow={Math.round(stageHeightPercent)}
					onPointerDown={handleStageResizePointerDown}
					className="h-1 shrink-0 cursor-row-resize bg-transparent transition-colors hover:bg-primary/25 active:bg-primary/40"
				/>
			)}
			{(!showStage || !stageFullPane) && readerNode}
		</>
	);

	return (
		<PaperWorkbenchContext.Provider value={ctxValue}>
			<div
				ref={rootRef}
				data-testid="paper-workbench"
				data-layout={isNarrow ? "narrow" : "split"}
				className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
			>
				{isNarrow ? (
					<>
						<div
							data-testid="paper-narrow-tabs"
							role="tablist"
							aria-label="精读工作台视图"
							className="flex shrink-0 items-center justify-center border-b border-border/60 bg-background px-4 py-1.5"
						>
							<div className="inline-flex rounded-lg border border-border/70 bg-muted/40 p-0.5 text-xs">
								<button
									type="button"
									role="tab"
									data-tab="paper"
									aria-selected={narrowTab === "paper"}
									onClick={() => setNarrowTab("paper")}
									className={cn(
										"rounded-md px-4 py-1 font-medium transition-colors",
										narrowTab === "paper"
											? "bg-background text-foreground shadow-xs"
											: "text-muted-foreground hover:text-foreground",
									)}
								>
									论文
								</button>
								<button
									type="button"
									role="tab"
									data-tab="chat"
									aria-selected={narrowTab === "chat"}
									onClick={() => {
										setNarrowTab("chat");
										setShowNarrowReturn(false);
									}}
									className={cn(
										"rounded-md px-4 py-1 font-medium transition-colors",
										narrowTab === "chat"
											? "bg-background text-foreground shadow-xs"
											: "text-muted-foreground hover:text-foreground",
									)}
								>
									精读
								</button>
							</div>
						</div>

						<div
							ref={leftPaneRef}
							data-testid="paper-workbench-left"
							className={cn("relative min-h-0 flex-1 flex-col", narrowTab === "paper" ? "flex" : "hidden")}
						>
							{leftPaneNode}
							{narrowTab === "paper" && showNarrowReturn && (
								<button
									type="button"
									data-testid="paper-narrow-return"
									onClick={handleNarrowReturnToChat}
									className="absolute bottom-4 left-4 z-30 inline-flex items-center gap-1.5 rounded-full border border-primary/40 bg-background/95 px-3 py-1.5 text-xs font-medium text-primary shadow-md backdrop-blur-xs transition-colors hover:bg-primary/10"
								>
									<ArrowLeftIcon className="size-3.5" />
									<span>返回精读</span>
								</button>
							)}
						</div>

						<div
							ref={rightPaneRef}
							data-testid="paper-workbench-right"
							className={cn("relative min-h-0 min-w-0 flex-1 flex-col", narrowTab === "chat" ? "flex" : "hidden")}
						>
							{children}
							{rightOverlay}
						</div>
					</>
				) : (
					<div className="flex min-h-0 flex-1 flex-row overflow-hidden">
						{!leftCollapsed && (
							<>
								<section
									ref={leftPaneRef}
									data-testid="paper-workbench-left"
									aria-label="论文阅读区"
									style={{ width: `${splitPercent}%` }}
									className="flex min-h-0 shrink-0 flex-col border-r border-border/60"
								>
									{leftPaneNode}
								</section>
								<div
									data-testid="paper-workbench-resizer"
									role="separator"
									aria-orientation="vertical"
									aria-label="调整论文阅读区与精读对话区宽度"
									aria-valuemin={MIN_SPLIT_PERCENT}
									aria-valuemax={MAX_SPLIT_PERCENT}
									aria-valuenow={Math.round(splitPercent)}
									onPointerDown={handleResizePointerDown}
									className="w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-primary/25 active:bg-primary/40"
								/>
							</>
						)}

						<section
							ref={rightPaneRef}
							data-testid="paper-workbench-right"
							aria-label="精读对话区"
							className="relative flex min-h-0 min-w-0 flex-1 flex-col"
						>
							{leftCollapsed && (
								<button
									type="button"
									data-testid="paper-workbench-expand-left"
									onClick={() => handleToggleCollapse(false)}
									title="展开论文阅读区"
									aria-label="展开论文阅读区"
									className="absolute top-2.5 left-2.5 z-20 inline-flex items-center gap-1 rounded-md border border-border/70 bg-background/90 px-2 py-1 text-xs font-medium text-muted-foreground shadow-xs backdrop-blur-xs transition-colors hover:bg-muted hover:text-foreground"
								>
									<PanelLeftOpenIcon className="size-3.5" />
									<span>论文</span>
								</button>
							)}
							{children}
							{rightOverlay}
						</section>
					</div>
				)}
			</div>
		</PaperWorkbenchContext.Provider>
	);
}
"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeftIcon, LocateFixedIcon, PanelLeftOpenIcon, PanelRightCloseIcon, PanelRightOpenIcon } from "lucide-react";
import type { LhViewMessage, PaperSessionState, TutorCitation } from "@/src/core";
import {
	collectPaperWorkbenchArtifacts,
	comparePaperFigures,
	messageAnchorId,
	PAPER_OVERVIEW_SECTION_ID,
	PAPER_SYNTHESIS_SECTION_ID,
	resolveActivePaperSectionId,
} from "@/src/core";
import {
	PaperWorkbenchContext,
	extractParagraphTurnMapFromUiMessages,
	extractShowImageTurnsFromUiMessages,
	extractTranslationsFromUiMessages,
	type PaperDocumentFigure,
	type PaperDocumentPayload,
	type PaperParagraphTurnAnchor,
	type PaperStageFigure,
	type PaperWorkbenchParagraph,
} from "@/components/paper-workbench-context";
import { PaperFigureStage } from "@/components/paper-figure-stage";
import type { PaperFigurePatchPayload } from "@/components/paper-figure-edit-form";
import { extractFigureCanonicalKeys } from "@/components/paper-inline-anchors";
import { reverseMatchParagraphFromTextLayer, type ReverseParagraphCandidate } from "@/components/paper-pdf-text-matcher";
import { PaperPdfReader, type PdfDocumentLoader, type PdfJumpRequest } from "@/components/paper-pdf-reader";
import { PaperReaderToolbar, type PaperReaderViewMode } from "@/components/paper-reader-toolbar";
import {
	StructuredBilingualReader,
	type BilingualDisplayMode,
	type BilingualLayoutMode,
	type TranslationErrorEntry,
} from "@/components/paper-structured-reader";
import { cn } from "@/lib/utils";

const SPLIT_STORAGE_KEY = "lh-paper-workbench-split";
const COLLAPSED_STORAGE_KEY = "lh-paper-workbench-collapsed";
const BILINGUAL_LAYOUT_STORAGE_KEY = "lh-paper-bilingual-layout";
const DUAL_SPLIT_STORAGE_KEY = "lh-paper-dual-split";
const DUAL_SCROLL_SYNC_STORAGE_KEY = "lh-paper-dual-scroll-sync";
const DEFAULT_SPLIT_PERCENT = 52;
const MIN_SPLIT_PERCENT = 28;
const MAX_SPLIT_PERCENT = 80;
const DEFAULT_DUAL_SPLIT_PERCENT = 50;
const MIN_DUAL_SPLIT_PERCENT = 25;
const MAX_DUAL_SPLIT_PERCENT = 75;
const NARROW_BREAKPOINT = 960;

function readStoredClampedNumber(key: string, fallback: number, min: number, max: number): number {
	try {
		const raw = window.localStorage.getItem(key);
		if (!raw) return fallback;
		const parsed = Number.parseFloat(raw);
		if (!Number.isFinite(parsed)) return fallback;
		return Math.min(max, Math.max(min, parsed));
	} catch {
		return fallback;
	}
}

function startPointerResize(
	e: React.PointerEvent<HTMLDivElement>,
	opts: {
		container: HTMLElement | null;
		axis: "x" | "y";
		initialValue: number;
		min: number;
		max: number;
		storageKey: string;
		onUpdate: (next: number) => void;
	},
): void {
	if (!opts.container) return;
	e.preventDefault();
	const rect = opts.container.getBoundingClientRect();
	const size = opts.axis === "x" ? rect?.width : rect?.height;
	if (!rect || !size || size <= 0) return;

	let latest = opts.initialValue;
	const onMove = (ev: PointerEvent) => {
		const offset = opts.axis === "x" ? ev.clientX - rect.left : ev.clientY - rect.top;
		const pct = (offset / size) * 100;
		latest = Math.round(Math.min(opts.max, Math.max(opts.min, pct)) * 10) / 10;
		opts.onUpdate(latest);
	};
	const onUp = () => {
		window.removeEventListener("pointermove", onMove);
		window.removeEventListener("pointerup", onUp);
		try {
			window.localStorage.setItem(opts.storageKey, String(latest));
		} catch {
			// Ignore storage failures
		}
	};
	window.addEventListener("pointermove", onMove);
	window.addEventListener("pointerup", onUp);
}

function readStoredCollapsed(): boolean {
	try {
		return window.localStorage.getItem(COLLAPSED_STORAGE_KEY) === "true";
	} catch {
		return false;
	}
}

function readStoredBilingualLayout(): BilingualLayoutMode {
	try {
		return window.localStorage.getItem(BILINGUAL_LAYOUT_STORAGE_KEY) === "stacked" ? "stacked" : "side-by-side";
	} catch {
		return "side-by-side";
	}
}

function readStoredDualScrollSync(): boolean {
	try {
		const raw = window.localStorage.getItem(DUAL_SCROLL_SYNC_STORAGE_KEY);
		if (raw === "false") return false;
		if (raw === "true") return true;
	} catch {
		/* ignore */
	}
	return true;
}

function computeParagraphOrderInPage(
	paragraphs: ReadonlyArray<PaperWorkbenchParagraph>,
	target: PaperWorkbenchParagraph,
): { positionInPage: number; totalInPage: number } {
	const samePage = paragraphs.filter((p) => p.page === target.page);
	const pos = samePage.findIndex((p) => p.id === target.id);
	return {
		positionInPage: pos >= 0 ? pos : 0,
		totalInPage: Math.max(1, samePage.length),
	};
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
	calibrationPollIntervalMs?: number;
	onSelectSection?: (sectionId: string) => void;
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
	calibrationPollIntervalMs = 1500,
	onSelectSection,
	onRegisterLeftPane,
	onRegisterCitationLocator,
}: PaperWorkbenchProps) {
	const rootRef = useRef<HTMLDivElement | null>(null);
	const leftPaneRef = useRef<HTMLDivElement | null>(null);
	const dualContainerRef = useRef<HTMLDivElement | null>(null);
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
	const pendingLocateAnchorRef = useRef<PaperParagraphTurnAnchor | null>(null);
	const prevActiveSectionIdRef = useRef<string | undefined>(undefined);

	const [doc, setDoc] = useState<PaperDocumentPayload | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [fetchNonce, setFetchNonce] = useState(0);
	const [layoutUpgrading, setLayoutUpgrading] = useState(false);
	const [layoutUpgradeProgress, setLayoutUpgradeProgress] = useState("");
	const [layoutUpgradeError, setLayoutUpgradeError] = useState<string | null>(null);
	const layoutUpgradeControllerRef = useRef<AbortController | null>(null);
	const paperBinding = JSON.stringify([chatId, paperState.source, paperState.artifacts?.cacheKey, paperState.artifacts?.markdownPath]);
	const currentPaperBindingRef = useRef(paperBinding);
	currentPaperBindingRef.current = paperBinding;

	const [splitPercent, setSplitPercent] = useState<number>(DEFAULT_SPLIT_PERCENT);
	const [leftCollapsed, setLeftCollapsed] = useState<boolean>(false);
	const [rightCollapsed, setRightCollapsed] = useState<boolean>(false);
	const [isNarrow, setIsNarrow] = useState<boolean>(false);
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
	const [stageVisibility, setStageVisibility] = useState<"never-opened" | "open" | "user-collapsed">("never-opened");
	const [hasUnreadNewFigure, setHasUnreadNewFigure] = useState(false);
	const [stageMaximized, setStageMaximized] = useState(false);
	const [stageLocked, setStageLocked] = useState(false);
	const [queuedNotice, setQueuedNotice] = useState<string | null>(null);
	const [dualSplitPercent, setDualSplitPercent] = useState<number>(DEFAULT_DUAL_SPLIT_PERCENT);
	const stageCollapsed = stageVisibility !== "open";
	const [readerViewMode, setReaderViewMode] = useState<PaperReaderViewMode>("structured");
	const [lastSingleViewMode, setLastSingleViewMode] = useState<"structured" | "pdf">("structured");
	const [bilingualDisplayMode, setBilingualDisplayMode] = useState<BilingualDisplayMode>("bilingual");
	const [bilingualLayout, setBilingualLayout] = useState<BilingualLayoutMode>("side-by-side");
	const [pdfJumpRequest, setPdfJumpRequest] = useState<PdfJumpRequest | null>(null);
	const pdfJumpNonceRef = useRef(0);
	const [dualScrollSync, setDualScrollSync] = useState<boolean>(true);
	const pdfScrollRef = useRef<HTMLDivElement | null>(null);
	const [pdfSyncTarget, setPdfSyncTarget] = useState<PdfJumpRequest | null>(null);
	const pdfSyncNonceRef = useRef(0);
	const activeSyncSourceRef = useRef<"structured" | "pdf" | null>(null);
	const syncCooldownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const lastSyncedPdfTargetRef = useRef<string | null>(null);
	const lastSyncedStructuredTargetRef = useRef<number | null>(null);
	const [recalibrating, setRecalibrating] = useState(false);
	const [calibrationError, setCalibrationError] = useState<string | null>(null);

	const artifactKey = paperState.artifacts?.markdownPath ?? "";

	useEffect(() => {
		setOnDemandTranslations({});
		setTranslatingIds(new Set());
		setTranslationErrors({});
		inFlightIdsRef.current.clear();
		setReaderViewMode("structured");
		setLastSingleViewMode("structured");
		setPdfJumpRequest(null);
		setFollowState("following");
		setCurrentReadingRange(null);
		setShowNarrowReturn(false);
		setRightCollapsed(false);
		lastExcerptTurnKeyRef.current = null;
		prevActiveSectionIdRef.current = undefined;
		setStageQueue([]);
		setActiveFigureId(null);
		setStageVisibility("never-opened");
		setHasUnreadNewFigure(false);
		setStageMaximized(false);
		setStageLocked(false);
		setQueuedNotice(null);
		lastTurnKeyRef.current = null;
	}, [chatId]);

	useEffect(() => {
		if (doc && !doc.hasPdf && readerViewMode !== "structured") {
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

	const refreshDocument = useCallback(async (signal?: AbortSignal) => {
		const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/paper/document`, { signal });
		if (!res.ok) {
			const data = await res.json().catch(() => null);
			throw new Error(data?.error || `刷新论文失败 (${res.status})`);
		}
		const payload = (await res.json()) as PaperDocumentPayload;
		if (mountedRef.current && currentPaperBindingRef.current === paperBinding && !signal?.aborted) {
			setDoc(payload);
		}
		return payload;
	}, [chatId, paperBinding]);

	useEffect(() => {
		setLayoutUpgrading(false);
		setLayoutUpgradeError(null);
		return () => layoutUpgradeControllerRef.current?.abort();
	}, [paperBinding]);

	const upgradeLayout = useCallback(async () => {
		if (layoutUpgrading) return;
		const controller = new AbortController();
		layoutUpgradeControllerRef.current = controller;
		setLayoutUpgrading(true);
		setLayoutUpgradeError(null);
		setLayoutUpgradeProgress("正在补齐版面区块索引…");
		try {
			let method = "POST";
			while (!controller.signal.aborted) {
				const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/paper/layout`, { method, signal: controller.signal });
				const payload = await res.json();
				if (!res.ok || payload.status === "error") throw new Error(payload.error || `升级失败 (${res.status})`);
				if (controller.signal.aborted || currentPaperBindingRef.current !== paperBinding) return;
				if (payload.status === "ready") {
					const refreshed = await refreshDocument(controller.signal);
					if (!refreshed.hasLayoutIndex) throw new Error("索引尚未就绪，请重试升级");
					return;
				}
				if (payload.status !== "running") throw new Error("升级任务未就绪，请重试");
				const progress = payload.progress;
				setLayoutUpgradeProgress(progress?.label ? `${progress.label}${typeof progress.percent === "number" ? ` (${progress.percent}%)` : ""}` : "正在重新解析归档原件…");
				await new Promise<void>((resolve) => {
					const onAbort = () => { clearTimeout(timer); resolve(); };
					const timer = setTimeout(() => { controller.signal.removeEventListener("abort", onAbort); resolve(); }, 1000);
					controller.signal.addEventListener("abort", onAbort, { once: true });
				});
				method = "GET";
			}
		} catch (error) {
			if (!controller.signal.aborted && currentPaperBindingRef.current === paperBinding) setLayoutUpgradeError(error instanceof Error ? error.message : String(error));
		} finally {
			if (!controller.signal.aborted && currentPaperBindingRef.current === paperBinding) setLayoutUpgrading(false);
		}
	}, [chatId, layoutUpgrading, paperBinding, refreshDocument]);

	useEffect(() => {
		if (doc?.figureCalibration?.status !== "running") return;
		let cancelled = false;
		const timer = setTimeout(() => {
			if (cancelled) return;
			void refreshDocument().catch(() => {
				// Silent background poll: preserve current view on transient errors
			});
		}, Math.max(20, calibrationPollIntervalMs));
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [calibrationPollIntervalMs, doc?.figureCalibration, refreshDocument]);

	useEffect(() => {
		setSplitPercent(
			readStoredClampedNumber(SPLIT_STORAGE_KEY, DEFAULT_SPLIT_PERCENT, MIN_SPLIT_PERCENT, MAX_SPLIT_PERCENT),
		);
		setDualSplitPercent(
			readStoredClampedNumber(
				DUAL_SPLIT_STORAGE_KEY,
				DEFAULT_DUAL_SPLIT_PERCENT,
				MIN_DUAL_SPLIT_PERCENT,
				MAX_DUAL_SPLIT_PERCENT,
			),
		);
		setLeftCollapsed(readStoredCollapsed());
		setBilingualLayout(readStoredBilingualLayout());
		setDualScrollSync(readStoredDualScrollSync());
	}, []);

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

	const sectionThreadsEnabled = paperState.sectionMode === "threads";
	const activeSectionId = sectionThreadsEnabled ? resolveActivePaperSectionId(paperState) : undefined;
	const sectionedArtifacts = useMemo(
		() => (sectionThreadsEnabled && paperState.sections ? collectPaperWorkbenchArtifacts(paperState, []) : null),
		[paperState, sectionThreadsEnabled],
	);
	const liveExcerpt = useMemo(() => extractTranslationsFromUiMessages(messages), [messages]);
	const showImageTurns = useMemo(() => extractShowImageTurnsFromUiMessages(messages), [messages]);
	const liveParagraphTurnMap = useMemo(
		() => extractParagraphTurnMapFromUiMessages(messages, activeSectionId),
		[activeSectionId, messages],
	);
	const paragraphTurnMap = useMemo(
		() => ({
			...(doc?.paragraphTurnMap ?? {}),
			...(sectionedArtifacts?.paragraphTurnMap ?? {}),
			...liveParagraphTurnMap,
		}),
		[doc?.paragraphTurnMap, liveParagraphTurnMap, sectionedArtifacts?.paragraphTurnMap],
	);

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
				if (stageVisibility === "user-collapsed") {
					setHasUnreadNewFigure(true);
				} else if (stageVisibility === "never-opened") {
					setStageVisibility("open");
					setHasUnreadNewFigure(false);
				}
				return [...prev, ...additions];
			});
			return;
		}

		setStageQueue(latestTurnFigures);
		setActiveFigureId(latestTurnFigures[0]!.id);
		setQueuedNotice(null);
		if (stageVisibility === "user-collapsed") {
			setHasUnreadNewFigure(true);
		} else {
			setStageVisibility("open");
			setHasUnreadNewFigure(false);
		}
	}, [showImageTurns, stageLocked, stageVisibility]);

	const mergedTranslations = useMemo(
		() => ({
			...(doc?.translations ?? {}),
			...(sectionedArtifacts?.excerptStats.translations ?? {}),
			...onDemandTranslations,
			...liveExcerpt.translations,
		}),
		[doc?.translations, liveExcerpt.translations, onDemandTranslations, sectionedArtifacts?.excerptStats.translations],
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
		if (next) {
			setRightCollapsed(false);
		}
		try {
			window.localStorage.setItem(COLLAPSED_STORAGE_KEY, next ? "true" : "false");
		} catch {
			// Ignore storage failures
		}
	}, []);

	const handleToggleRightCollapse = useCallback(
		(next: boolean) => {
			setRightCollapsed(next);
			if (next && leftCollapsed) {
				handleToggleCollapse(false);
			}
		},
		[handleToggleCollapse, leftCollapsed],
	);

	const handleChangeViewMode = useCallback((mode: PaperReaderViewMode) => {
		setReaderViewMode(mode);
		if (mode === "structured" || mode === "pdf") {
			setLastSingleViewMode(mode);
		}
	}, []);

	const handleToggleDualScrollSync = useCallback(() => {
		setDualScrollSync((prev) => {
			const next = !prev;
			try {
				window.localStorage.setItem(DUAL_SCROLL_SYNC_STORAGE_KEY, String(next));
			} catch {
				/* ignore */
			}
			return next;
		});
	}, []);

	const handleDualResizePointerDown = useCallback(
		(e: React.PointerEvent<HTMLDivElement>) => {
			startPointerResize(e, {
				container: dualContainerRef.current,
				axis: "x",
				initialValue: dualSplitPercent,
				min: MIN_DUAL_SPLIT_PERCENT,
				max: MAX_DUAL_SPLIT_PERCENT,
				storageKey: DUAL_SPLIT_STORAGE_KEY,
				onUpdate: setDualSplitPercent,
			});
		},
		[dualSplitPercent],
	);

	const handleChangeBilingualLayout = useCallback((next: BilingualLayoutMode) => {
		setBilingualLayout(next);
		try {
			window.localStorage.setItem(BILINGUAL_LAYOUT_STORAGE_KEY, next);
		} catch {
			// Ignore storage failures
		}
	}, []);

	const handleResizePointerDown = useCallback(
		(e: React.PointerEvent<HTMLDivElement>) => {
			startPointerResize(e, {
				container: rootRef.current,
				axis: "x",
				initialValue: splitPercent,
				min: MIN_SPLIT_PERCENT,
				max: MAX_SPLIT_PERCENT,
				storageKey: SPLIT_STORAGE_KEY,
				onUpdate: setSplitPercent,
			});
		},
		[splitPercent],
	);

	const handleRecalibrate = useCallback(
		async (page?: number) => {
			if (recalibrating) return;
			setRecalibrating(true);
			setCalibrationError(null);
			try {
				const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/paper/figures/calibrate`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(page !== undefined ? { page } : {}),
				});
				const payload = (await res.json().catch(() => null)) as { error?: string } | null;
				if (!res.ok) {
					if (mountedRef.current) {
						setCalibrationError(payload?.error || `校准请求失败 (${res.status})`);
					}
					return;
				}
				await refreshDocument();
			} catch (err) {
				if (mountedRef.current) {
					setCalibrationError(err instanceof Error ? err.message : "校准请求失败");
				}
			} finally {
				if (mountedRef.current) {
					setRecalibrating(false);
				}
			}
		},
		[chatId, recalibrating, refreshDocument],
	);

	const handleEditFigure = useCallback(
		async (patch: PaperFigurePatchPayload) => {
			const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/paper/figures`, {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(patch),
			});
			const payload = (await res.json().catch(() => null)) as { error?: string } | null;
			if (!res.ok) {
				throw new Error(payload?.error || `保存失败 (${res.status})`);
			}
			await refreshDocument();
		},
		[chatId, refreshDocument],
	);

	const figureDocLookup = useMemo(() => {
		const byPath = new Map<string, PaperDocumentFigure>();
		const byBase = new Map<string, PaperDocumentFigure>();
		for (const group of doc?.figures ?? []) {
			for (const item of group.items) {
				const norm = item.path.replace(/\\/g, "/");
				byPath.set(norm, item);
				const base = norm.split("/").pop();
				if (base && !byBase.has(base)) byBase.set(base, item);
			}
		}
		for (const item of doc?.ignoredFigures ?? []) {
			const norm = item.path.replace(/\\/g, "/");
			if (!byPath.has(norm)) byPath.set(norm, item);
			const base = norm.split("/").pop();
			if (base && !byBase.has(base)) byBase.set(base, item);
		}
		return { byPath, byBase };
	}, [doc?.figures, doc?.ignoredFigures]);

	const resolveDocFigure = useCallback(
		(fig: PaperStageFigure): PaperDocumentFigure | undefined => {
			const norm = fig.path.replace(/\\/g, "/");
			if (figureDocLookup.byPath.has(norm)) return figureDocLookup.byPath.get(norm);
			const base = norm.split("/").pop();
			return base ? figureDocLookup.byBase.get(base) : undefined;
		},
		[figureDocLookup],
	);

	const resolveFigurePage = useCallback(
		(fig: PaperStageFigure): number | undefined => {
			if (typeof fig.page === "number" && fig.page > 0) return fig.page;
			return resolveDocFigure(fig)?.page;
		},
		[resolveDocFigure],
	);

	const resolveFigureRegions = useCallback((fig: PaperStageFigure) => {
		const item = resolveDocFigure(fig);
		if (!item) return undefined;
		const figurePath = fig.path.replace(/\\/g, "/");
		const documentPath = item.path.replace(/\\/g, "/");
		// Basename lookup can enrich labels, but only a matching path grants geometry.
		return figurePath === documentPath || figurePath.endsWith(`/${documentPath}`) ? item.regions : undefined;
	}, [resolveDocFigure]);

	const enrichedStageQueue = useMemo(
		() =>
			stageQueue.map((fig) => {
				const docItem = resolveDocFigure(fig);
				if (!docItem) return fig;
				return {
					...fig,
					page: fig.page && fig.page > 0 ? fig.page : docItem.page,
					label: docItem.label ?? fig.label,
					summary: docItem.summary ?? fig.summary,
					caption: docItem.summary || docItem.caption || fig.caption,
					status: docItem.status ?? fig.status,
					source: docItem.source ?? fig.source,
					category: docItem.category ?? fig.category,
					primaryKey: docItem.primaryKey ?? fig.primaryKey,
					parentKey: docItem.parentKey ?? fig.parentKey,
					keys: docItem.keys ?? fig.keys,
				};
			}),
		[resolveDocFigure, stageQueue],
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

	const scrollAndHighlightTurn = useCallback(
		(anchor: PaperParagraphTurnAnchor) => {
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
		[rightScrollElement],
	);

	const locateExplanationTurn = useCallback(
		(anchor: PaperParagraphTurnAnchor) => {
			if (isNarrow) {
				setNarrowTab("chat");
				setShowNarrowReturn(false);
			}
			if (rightCollapsed) {
				setRightCollapsed(false);
			}
			if (anchor.sectionId && anchor.sectionId !== activeSectionId && onSelectSection) {
				pendingLocateAnchorRef.current = anchor;
				onSelectSection(anchor.sectionId);
				return;
			}
			pendingLocateAnchorRef.current = null;
			scrollAndHighlightTurn(anchor);
		},
		[activeSectionId, isNarrow, onSelectSection, rightCollapsed, scrollAndHighlightTurn],
	);

	useEffect(() => {
		const pendingAnchor = pendingLocateAnchorRef.current;
		if (!pendingAnchor) return;
		if (pendingAnchor.sectionId && pendingAnchor.sectionId !== activeSectionId) return;
		pendingLocateAnchorRef.current = null;
		scrollAndHighlightTurn(pendingAnchor);
	}, [activeSectionId, messages, scrollAndHighlightTurn]);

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
		(page: number, figure?: PaperStageFigure) => {
			if (!doc?.hasPdf) return;
			const clamped = Math.max(1, Math.min(doc.pageCount || page, Math.trunc(page)));
			setReaderViewMode("pdf");
			setLastSingleViewMode("pdf");
			setStageMaximized(false);
			if (leftCollapsed) {
				handleToggleCollapse(false);
			}
			jumpToNarrowPaperFromChat();
			pdfJumpNonceRef.current += 1;
			setPdfJumpRequest({ page: clamped, nonce: pdfJumpNonceRef.current, regions: figure ? resolveFigureRegions(figure) : undefined });
		},
		[doc?.hasPdf, doc?.pageCount, handleToggleCollapse, jumpToNarrowPaperFromChat, leftCollapsed, resolveFigureRegions],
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

	const followTargetRange = currentReadingRange ?? activeParagraphRange;
	const effectiveViewMode: PaperReaderViewMode = !doc?.hasPdf
		? "structured"
		: readerViewMode === "dual" && isNarrow
			? lastSingleViewMode
			: readerViewMode;

	const triggerPdfParagraphJump = useCallback(
		(para: PaperWorkbenchParagraph | undefined, fallbackPage = 1) => {
			if (!doc?.hasPdf) return;
			pdfJumpNonceRef.current += 1;
			if (!para) {
				setPdfJumpRequest({ page: fallbackPage, nonce: pdfJumpNonceRef.current });
				return;
			}
			setPdfJumpRequest({
				page: para.page,
				nonce: pdfJumpNonceRef.current,
				paragraphId: para.id,
				paragraphIndex: para.index,
				paragraphText: para.text,
				regions: para.regions,
				paragraphOrderInPage: computeParagraphOrderInPage(doc.paragraphs, para),
			});
		},
		[doc?.hasPdf, doc?.paragraphs],
	);

	// Restrained right -> left sync on section switch:
	// - Body/appendix section switches align left pane when followState === "following".
	// - Manual scroll lock (followState === "detached") is respected.
	// - Overview and synthesis leave left scroll untouched.
	useEffect(() => {
		if (!sectionThreadsEnabled || !activeSectionId) return;
		if (prevActiveSectionIdRef.current === undefined) {
			prevActiveSectionIdRef.current = activeSectionId;
			return;
		}
		if (prevActiveSectionIdRef.current === activeSectionId) return;
		prevActiveSectionIdRef.current = activeSectionId;
		lastExcerptTurnKeyRef.current = liveExcerpt.latestExcerptTurnKey;

		if (activeSectionId === PAPER_OVERVIEW_SECTION_ID || activeSectionId === PAPER_SYNTHESIS_SECTION_ID) {
			return;
		}
		if (!doc) return;

		const outlineMeta = paperState.outline?.sections.find((s) => s.id === activeSectionId);
		const threadMeta = paperState.sections?.[activeSectionId];
		const targetTitle = (outlineMeta?.title ?? threadMeta?.title ?? "").trim().toLowerCase();
		const pageStart = outlineMeta?.pageStart ?? threadMeta?.pageStart;

		const matchedDocSection =
			doc.sections.find((s) => s.id === activeSectionId) ??
			(targetTitle ? doc.sections.find((s) => s.title.trim().toLowerCase() === targetTitle) : undefined);

		let targetParagraph =
			matchedDocSection !== undefined
				? doc.paragraphs.find((p) => p.index === matchedDocSection.paragraphStart)
				: undefined;
		if (!targetParagraph && pageStart !== undefined) {
			targetParagraph = doc.paragraphs.find((p) => p.page >= pageStart);
		}
		if (!targetParagraph) {
			let minStart: number | null = null;
			for (const anchor of Object.values(paragraphTurnMap)) {
				if (anchor.sectionId === activeSectionId) {
					minStart = minStart === null ? anchor.paragraphStart : Math.min(minStart, anchor.paragraphStart);
				}
			}
			if (minStart !== null) {
				targetParagraph = doc.paragraphs.find((p) => p.index === minStart);
			}
		}

		if (targetParagraph) {
			setCurrentReadingRange({ start: targetParagraph.index, end: targetParagraph.index });
		}
		if (followState !== "following") return;

		if (targetParagraph) {
			setActiveParagraphRange({ start: targetParagraph.index, end: targetParagraph.index });
			if (effectiveViewMode === "pdf" && doc.hasPdf) {
				triggerPdfParagraphJump(targetParagraph, targetParagraph.page);
			} else if (effectiveViewMode === "dual" && doc.hasPdf) {
				scrollLeftToParagraph(targetParagraph.index);
				triggerPdfParagraphJump(targetParagraph, targetParagraph.page);
			} else {
				scrollLeftToParagraph(targetParagraph.index);
			}
		} else if (pageStart !== undefined && doc.hasPdf && (effectiveViewMode === "pdf" || effectiveViewMode === "dual")) {
			triggerPdfParagraphJump(undefined, pageStart);
		}
	}, [
		activeSectionId,
		doc,
		effectiveViewMode,
		followState,
		liveExcerpt.latestExcerptTurnKey,
		paperState.outline?.sections,
		paperState.sections,
		paragraphTurnMap,
		scrollLeftToParagraph,
		sectionThreadsEnabled,
		triggerPdfParagraphJump,
	]);

	const pulseParagraph = useCallback((index: number) => {
		setFollowState("following");
		setActiveParagraphRange({ start: index, end: index });
		setPulsingRange({ start: index, end: index });
		if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
		pulseTimerRef.current = setTimeout(() => {
			if (mountedRef.current) setPulsingRange(null);
		}, 1600);
	}, []);

	const handleLocatePdfParagraph = useCallback(
		(paragraph: PaperWorkbenchParagraph) => {
			if (!doc?.hasPdf) return;
			pulseParagraph(paragraph.index);

			if (effectiveViewMode === "structured") {
				if (isNarrow) {
					setReaderViewMode("pdf");
					setLastSingleViewMode("pdf");
				} else {
					setReaderViewMode("dual");
					scrollLeftToParagraph(paragraph.index);
				}
			}

			triggerPdfParagraphJump(paragraph);
		},
		[doc?.hasPdf, effectiveViewMode, isNarrow, pulseParagraph, scrollLeftToParagraph, triggerPdfParagraphJump],
	);

	const handleReverseLocateFromPdf = useCallback(
		(paragraph: ReverseParagraphCandidate) => {
			pulseParagraph(paragraph.index);

			if (effectiveViewMode === "pdf") {
				setReaderViewMode("structured");
				setLastSingleViewMode("structured");
			}
			scrollLeftToParagraph(paragraph.index);
		},
		[effectiveViewMode, pulseParagraph, scrollLeftToParagraph],
	);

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

			const para = doc?.paragraphs.find((p) => p.index === start);
			if (effectiveViewMode === "pdf" && doc?.hasPdf) {
				triggerPdfParagraphJump(para, para?.page ?? 1);
				return;
			}

			if (effectiveViewMode === "dual" && doc?.hasPdf) {
				scrollLeftToParagraph(start);
				triggerPdfParagraphJump(para, para?.page ?? 1);
				return;
			}

			scrollLeftToParagraph(start);
		},
		[
			doc?.hasPdf,
			doc?.paragraphs,
			effectiveViewMode,
			handleToggleCollapse,
			jumpToNarrowPaperFromChat,
			leftCollapsed,
			scrollLeftToParagraph,
			triggerPdfParagraphJump,
		],
	);

	const locatePaperCitation = useCallback(
		(citation: TutorCitation): boolean => {
			if (citation.sourceType !== "paper") return false;
			if (citation.paragraphIndex && citation.paragraphIndex > 0) {
				locateParagraphRange(citation.paragraphIndex, citation.paragraphIndex);
				return true;
			}
			if (citation.page && citation.page > 0) {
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
		[doc?.hasPdf, doc?.paragraphs, jumpToPdfPage, locateParagraphRange],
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

	const pinFigure = useCallback(
		(figure: PaperStageFigure) => {
			setStageQueue((prev) => {
				if (prev.some((f) => f.id === figure.id)) return prev;
				return [...prev, figure];
			});
			setActiveFigureId(figure.id);
			setStageVisibility("open");
			setHasUnreadNewFigure(false);
			setQueuedNotice(null);
		},
		[],
	);

	const pinFigureGroup = useCallback(
		(figures: ReadonlyArray<PaperStageFigure>) => {
			if (figures.length === 0) return;
			const groupIds = new Set(figures.map((f) => f.id));
			setStageQueue((prev) => {
				const remaining = prev.filter((f) => !groupIds.has(f.id));
				return [...remaining, ...figures];
			});
			setActiveFigureId(figures[0]!.id);
			setStageVisibility("open");
			setHasUnreadNewFigure(false);
			setQueuedNotice(null);
		},
		[],
	);

	const handlePinCatalogFigure = useCallback(
		(fig: PaperDocumentFigure) => {
			pinFigure({
				id: `catalog:${fig.id}`,
				path: fig.path,
				caption: fig.summary || fig.caption,
				summary: fig.summary,
				label: fig.label,
				primaryKey: fig.primaryKey,
				parentKey: fig.parentKey,
				keys: fig.keys,
				category: fig.category,
				status: fig.status,
				source: fig.source,
				page: fig.page,
				assetUrl: fig.assetUrl,
			});
		},
		[pinFigure],
	);

	const shownFigureIndex = useMemo(() => {
		const map = new Map<string, PaperStageFigure>();
		const combined = [
			...(doc?.shownFigures ?? []),
			...(sectionedArtifacts?.shownFigures ?? []),
			...showImageTurns.orderedShowImages,
		];
		for (const fig of combined) {
			const page = resolveFigurePage(fig);
			const enriched = page && page !== fig.page ? { ...fig, page } : fig;
			for (const key of extractFigureCanonicalKeys(enriched)) {
				// Latest show_image in session overwrites earlier entries
				map.set(key, enriched);
			}
		}
		return map;
	}, [doc?.shownFigures, resolveFigurePage, sectionedArtifacts?.shownFigures, showImageTurns.orderedShowImages]);

	const shownFigureKeys = useMemo(() => Array.from(shownFigureIndex.keys()), [shownFigureIndex]);

	const { verifiedDocFigureIndex, unverifiedDocFigureIndex, parentSubpanelsIndex } = useMemo(() => {
		const verified = new Map<string, PaperStageFigure>();
		const unverified = new Map<string, PaperStageFigure>();
		const subpanelsRaw = new Map<string, Array<{ docItem: PaperDocumentFigure; stageFig: PaperStageFigure }>>();

		for (const group of doc?.figures ?? []) {
			for (const item of group.items) {
				if (item.category === "decorative") continue;
				const stageFig: PaperStageFigure = {
					id: `catalog:${item.id}`,
					path: item.path,
					caption: item.summary || item.caption,
					summary: item.summary,
					label: item.label,
					primaryKey: item.primaryKey,
					parentKey: item.parentKey,
					keys: item.keys,
					category: item.category,
					status: item.status,
					source: item.source,
					page: item.page,
					assetUrl: item.assetUrl,
				};
				const isVerified = item.source === "manual" || item.status === "verified";
				const targetMap = isVerified ? verified : unverified;
				const isSubpanel = Boolean(item.parentKey && item.primaryKey !== item.parentKey);
				const candidateKeys = new Set<string>([
					...(item.keys ?? []),
					...extractFigureCanonicalKeys(stageFig),
				]);

				for (const key of candidateKeys) {
					if (isSubpanel && key === item.parentKey) continue;
					if (!targetMap.has(key)) targetMap.set(key, stageFig);
				}

				if (isSubpanel && item.parentKey) {
					const list = subpanelsRaw.get(item.parentKey) ?? [];
					list.push({ docItem: item, stageFig });
					subpanelsRaw.set(item.parentKey, list);
				}
			}
		}

		const parentSubpanels = new Map<string, PaperStageFigure[]>();
		for (const [parentKey, entries] of subpanelsRaw.entries()) {
			entries.sort((a, b) => comparePaperFigures(a.docItem, b.docItem));
			parentSubpanels.set(
				parentKey,
				entries.map((e) => e.stageFig),
			);
		}

		return {
			verifiedDocFigureIndex: verified,
			unverifiedDocFigureIndex: unverified,
			parentSubpanelsIndex: parentSubpanels,
		};
	}, [doc?.figures]);

	const findFigureByKey = useCallback(
		(key: string): PaperStageFigure | null => {
			return (
				verifiedDocFigureIndex.get(key) ??
				shownFigureIndex.get(key) ??
				unverifiedDocFigureIndex.get(key) ??
				parentSubpanelsIndex.get(key)?.[0] ??
				null
			);
		},
		[parentSubpanelsIndex, shownFigureIndex, unverifiedDocFigureIndex, verifiedDocFigureIndex],
	);

	const openFigureByKey = useCallback(
		(key: string) => {
			const locateFigure = (figure: PaperStageFigure) => {
				if (effectiveViewMode !== "dual" && effectiveViewMode !== "pdf") return;
				const item = resolveDocFigure(figure);
				const regions = resolveFigureRegions(figure);
				const page = regions?.[0]?.page ?? figure.page ?? item?.page;
				if (!page) return;
				pdfJumpNonceRef.current += 1;
				setPdfJumpRequest({ page, nonce: pdfJumpNonceRef.current, regions });
			};
			const verified = verifiedDocFigureIndex.get(key);
			if (verified) {
				pinFigure(verified);
				locateFigure(verified);
				return;
			}
			const subpanels = parentSubpanelsIndex.get(key);
			if (subpanels && subpanels.length > 1) {
				pinFigureGroup(subpanels);
				locateFigure(subpanels[0]!);
				return;
			}
			const fallback = findFigureByKey(key);
			if (fallback) {
				pinFigure(fallback);
				locateFigure(fallback);
			}
		},
		[effectiveViewMode, findFigureByKey, parentSubpanelsIndex, pinFigure, pinFigureGroup, resolveDocFigure, resolveFigureRegions, verifiedDocFigureIndex],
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
			openFigureByKey,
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
			openFigureByKey,
			pinFigure,
			pulsingRange,
			shownFigureKeys,
			stageCollapsed,
		],
	);

	useEffect(() => {
		if ((effectiveViewMode !== "structured" && effectiveViewMode !== "dual") || !doc) return;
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
			if (targetRange) {
				const targetEl = scroller.querySelector(`[data-paper-paragraph-id="p${targetRange.start}"]`) as HTMLElement | null;
				if (targetEl && typeof targetEl.getBoundingClientRect === "function" && typeof scroller.getBoundingClientRect === "function") {
					const sRect = scroller.getBoundingClientRect();
					const tRect = targetEl.getBoundingClientRect();
					if (sRect.height > 0 && tRect.height > 0) {
						const inView = tRect.bottom >= sRect.top + 8 && tRect.top <= sRect.bottom - 8;
						if (inView) return;
					}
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

	useEffect(() => {
		if (effectiveViewMode !== "dual" || !dualScrollSync || !doc) return;
		const structuredScroller = leftScrollRef.current;
		const pdfScroller = pdfScrollRef.current;
		if (!structuredScroller || !pdfScroller) return;

		lastSyncedPdfTargetRef.current = null;
		lastSyncedStructuredTargetRef.current = null;
		activeSyncSourceRef.current = null;

		const engageSyncLock = (source: "structured" | "pdf") => {
			activeSyncSourceRef.current = source;
			if (syncCooldownTimerRef.current) clearTimeout(syncCooldownTimerRef.current);
			syncCooldownTimerRef.current = setTimeout(() => {
				activeSyncSourceRef.current = null;
			}, 350);
		};

		const releaseLockFromStructured = () => {
			if (activeSyncSourceRef.current === "pdf") {
				activeSyncSourceRef.current = null;
			}
		};

		const releaseLockFromPdf = () => {
			if (activeSyncSourceRef.current === "structured") {
				activeSyncSourceRef.current = null;
			}
		};

		const onStructuredScroll = () => {
			if (activeSyncSourceRef.current === "pdf" || isProgrammaticScrollRef.current) return;
			const containerRect = structuredScroller.getBoundingClientRect();
			if (!containerRect || containerRect.height <= 0) return;

			const paraEls = Array.from(
				structuredScroller.querySelectorAll("[data-paper-paragraph-id]"),
			) as HTMLElement[];
			let topParaId: string | null = null;
			for (const el of paraEls) {
				const rect = el.getBoundingClientRect();
				if (rect.height <= 0) continue;
				if (rect.bottom > containerRect.top + 8) {
					topParaId = el.getAttribute("data-paper-paragraph-id");
					break;
				}
			}
			if (!topParaId) return;
			const para = doc.paragraphs.find((p) => p.id === topParaId);
			if (!para) return;
			if (lastSyncedPdfTargetRef.current === para.id) return;

			lastSyncedPdfTargetRef.current = para.id;
			lastSyncedStructuredTargetRef.current = para.index;
			engageSyncLock("structured");
			pdfSyncNonceRef.current += 1;
			setPdfSyncTarget({
				page: para.page,
				nonce: pdfSyncNonceRef.current,
				paragraphId: para.id,
				paragraphIndex: para.index,
				paragraphText: para.text,
				regions: para.regions,
				paragraphOrderInPage: computeParagraphOrderInPage(doc.paragraphs, para),
			});
		};

		const onPdfScroll = () => {
			if (activeSyncSourceRef.current === "structured") return;
			const containerRect = pdfScroller.getBoundingClientRect();
			if (!containerRect || containerRect.height <= 0) return;

			const pageEls = Array.from(
				pdfScroller.querySelectorAll('[data-testid="paper-pdf-page"]'),
			) as HTMLElement[];
			let visiblePage: number | null = null;
			for (const pageEl of pageEls) {
				const rect = pageEl.getBoundingClientRect();
				if (rect.height <= 0) continue;
				if (rect.bottom > containerRect.top + 16) {
					const num = Number.parseInt(pageEl.getAttribute("data-page-number") ?? "", 10);
					if (Number.isFinite(num) && num > 0) {
						visiblePage = num;
						break;
					}
				}
			}
			if (!visiblePage) return;

			const pageParagraphs = doc.paragraphs.filter((p) => p.page === visiblePage);
			let targetPara = pageParagraphs[0];

			const textLayer = pdfScroller.querySelector(
				`[data-testid="paper-pdf-text-layer"][data-page-number="${visiblePage}"]`,
			) as HTMLElement | null;
			if (textLayer && pageParagraphs.length > 0) {
				const spans = Array.from(textLayer.querySelectorAll("span")) as HTMLElement[];
				let topSpanIdx = -1;
				for (let i = 0; i < spans.length; i++) {
					const rect = spans[i]!.getBoundingClientRect();
					if (rect.height <= 0) continue;
					if (rect.bottom > containerRect.top + 8) {
						topSpanIdx = i;
						break;
					}
				}
				if (topSpanIdx >= 0) {
					const hit = reverseMatchParagraphFromTextLayer(
						topSpanIdx,
						spans.map((s) => s.textContent ?? ""),
						pageParagraphs,
					);
					if (hit) targetPara = hit.paragraph;
				}
			}

			if (!targetPara) return;
			if (lastSyncedStructuredTargetRef.current === targetPara.index) return;

			lastSyncedStructuredTargetRef.current = targetPara.index;
			lastSyncedPdfTargetRef.current = targetPara.id;
			engageSyncLock("pdf");

			const targetEl = structuredScroller.querySelector(
				`[data-paper-paragraph-id="${targetPara.id}"]`,
			) as HTMLElement | null;
			if (targetEl && typeof targetEl.scrollIntoView === "function") {
				isProgrammaticScrollRef.current = true;
				targetEl.scrollIntoView({ behavior: "smooth", block: "start" });
				if (programmaticTimerRef.current) clearTimeout(programmaticTimerRef.current);
				programmaticTimerRef.current = setTimeout(() => {
					isProgrammaticScrollRef.current = false;
				}, 350);
			}
		};

		structuredScroller.addEventListener("wheel", releaseLockFromStructured, { passive: true });
		structuredScroller.addEventListener("touchmove", releaseLockFromStructured, { passive: true });
		structuredScroller.addEventListener("pointerdown", releaseLockFromStructured, { passive: true });
		structuredScroller.addEventListener("scroll", onStructuredScroll, { passive: true });

		pdfScroller.addEventListener("wheel", releaseLockFromPdf, { passive: true });
		pdfScroller.addEventListener("touchmove", releaseLockFromPdf, { passive: true });
		pdfScroller.addEventListener("pointerdown", releaseLockFromPdf, { passive: true });
		pdfScroller.addEventListener("scroll", onPdfScroll, { passive: true });

		return () => {
			if (syncCooldownTimerRef.current) {
				clearTimeout(syncCooldownTimerRef.current);
				syncCooldownTimerRef.current = null;
			}
			activeSyncSourceRef.current = null;
			structuredScroller.removeEventListener("wheel", releaseLockFromStructured);
			structuredScroller.removeEventListener("touchmove", releaseLockFromStructured);
			structuredScroller.removeEventListener("pointerdown", releaseLockFromStructured);
			structuredScroller.removeEventListener("scroll", onStructuredScroll);

			pdfScroller.removeEventListener("wheel", releaseLockFromPdf);
			pdfScroller.removeEventListener("touchmove", releaseLockFromPdf);
			pdfScroller.removeEventListener("pointerdown", releaseLockFromPdf);
			pdfScroller.removeEventListener("scroll", onPdfScroll);
		};
	}, [doc, dualScrollSync, effectiveViewMode]);

	const hasStageFigures = enrichedStageQueue.length > 0;
	const showStage = hasStageFigures && !stageCollapsed;
	const pdfAssetUrl = `/api/chats/${encodeURIComponent(chatId)}/paper/asset?kind=pdf`;

	const renderStructuredReader = (forceStacked: boolean) => (
		<StructuredBilingualReader
			document={doc}
			loading={loading}
			error={error}
			onRetry={() => setFetchNonce((n) => n + 1)}
			translations={mergedTranslations}
			bilingual={effectiveBilingual}
			displayMode={bilingualDisplayMode}
			bilingualLayout={bilingualLayout}
			forceStacked={forceStacked}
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
			activeFigureId={stageCollapsed ? null : activeFigureId}
			onPinFigure={handlePinCatalogFigure}
			onLocatePdfParagraph={doc?.hasPdf ? handleLocatePdfParagraph : undefined}
			bodyClickLocatesPdf={effectiveViewMode === "dual"}
		/>
	);

	const readerNode = (
		<div className="relative flex min-h-0 flex-1 flex-col bg-background">
			<PaperReaderToolbar
				document={doc}
				viewMode={effectiveViewMode}
				onChangeViewMode={handleChangeViewMode}
				isNarrow={isNarrow}
				displayMode={bilingualDisplayMode}
				onChangeDisplayMode={setBilingualDisplayMode}
				bilingual={effectiveBilingual}
				bilingualLayout={bilingualLayout}
				onChangeBilingualLayout={handleChangeBilingualLayout}
				dualScrollSync={dualScrollSync}
				onToggleDualScrollSync={handleToggleDualScrollSync}
				onCollapseLeft={isNarrow ? undefined : () => handleToggleCollapse(true)}
				stageCollapsed={stageCollapsed}
				hasStageFigures={hasStageFigures}
				hasUnreadNewFigure={hasUnreadNewFigure}
				onReopenStage={() => {
					setStageVisibility("open");
					setHasUnreadNewFigure(false);
				}}
				onPinCatalogFigure={handlePinCatalogFigure}
				onViewPdfPage={jumpToPdfPage}
				onRecalibrateAll={() => void handleRecalibrate()}
				onRecalibratePage={(page) => void handleRecalibrate(page)}
				recalibrating={recalibrating}
				calibrationError={calibrationError}
				onEditFigure={handleEditFigure}
			/>
			{doc && !doc.hasLayoutIndex && doc.canUpgradeLayoutIndex && (
				<div data-testid="paper-layout-upgrade-notice" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" role="status">
					<span>{layoutUpgrading ? layoutUpgradeProgress : "此档案尚无版面区块索引，当前使用文字或页级定位。"}</span>
					<button type="button" data-testid="paper-layout-upgrade" disabled={layoutUpgrading} onClick={() => void upgradeLayout()} className="rounded border border-border px-2 py-1 font-medium text-primary hover:bg-primary/10 disabled:opacity-50">
						{layoutUpgrading ? "正在升级…" : "升级精准分区定位"}
					</button>
					{layoutUpgradeError && <span role="alert" className="text-destructive">{layoutUpgradeError}</span>}
				</div>
			)}
			{effectiveViewMode === "pdf" ? (
				<PaperPdfReader
					pdfUrl={pdfAssetUrl}
					jumpRequest={pdfJumpRequest}
					pdfLoader={pdfLoader}
					paragraphs={doc?.paragraphs}
					reverseLocateMode="pill"
					onReverseLocateParagraph={handleReverseLocateFromPdf}
				/>
			) : effectiveViewMode === "dual" ? (
				<div ref={dualContainerRef} data-testid="paper-dual-view" className="flex min-h-0 flex-1 overflow-hidden">
					<div style={{ width: `${dualSplitPercent}%` }} className="flex min-h-0 shrink-0 flex-col">
						<PaperPdfReader
							pdfUrl={pdfAssetUrl}
							jumpRequest={pdfJumpRequest}
							syncScrollTarget={pdfSyncTarget}
							pdfLoader={pdfLoader}
							paragraphs={doc?.paragraphs}
							reverseLocateMode="direct"
							onReverseLocateParagraph={handleReverseLocateFromPdf}
							scrollContainerRef={pdfScrollRef}
						/>
					</div>
					<div
						data-testid="paper-dual-resizer"
						role="separator"
						aria-orientation="vertical"
						aria-label="调整原版 PDF 与精排正文宽度"
						aria-valuemin={MIN_DUAL_SPLIT_PERCENT}
						aria-valuemax={MAX_DUAL_SPLIT_PERCENT}
						aria-valuenow={Math.round(dualSplitPercent)}
						onPointerDown={handleDualResizePointerDown}
						className="w-1 shrink-0 cursor-col-resize bg-border/40 transition-colors hover:bg-primary/40 active:bg-primary/60"
					/>
					<div className="flex min-h-0 min-w-0 flex-1 flex-col">
						{renderStructuredReader(true)}
					</div>
				</div>
			) : (
				renderStructuredReader(false)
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

	const leftPaneNode = readerNode;

	const floatingStageNode = showStage ? (
		<PaperFigureStage
			queue={enrichedStageQueue}
			activeFigureId={activeFigureId}
			onSelectFigure={(id) => {
				setActiveFigureId(id);
				setQueuedNotice(null);
			}}
			locked={stageLocked}
			onToggleLock={() => setStageLocked((v) => !v)}
			maximized={stageMaximized}
			onToggleMaximize={() => setStageMaximized((v) => !v)}
			onCollapse={() => {
				setStageMaximized(false);
				setStageVisibility("user-collapsed");
			}}
			queuedNotice={queuedNotice}
			onDismissNotice={() => setQueuedNotice(null)}
			boundsRef={rootRef}
			hasPdf={Boolean(doc?.hasPdf)}
			onViewPdfPage={(page, figure) => {
				setStageMaximized(false);
				setStageVisibility("user-collapsed");
				jumpToPdfPage(page, figure);
			}}
			onEditFigure={handleEditFigure}
		/>
	) : null;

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
									style={{ width: rightCollapsed ? "100%" : `${splitPercent}%` }}
									className={cn(
										"relative flex min-h-0 shrink-0 flex-col",
										!rightCollapsed && "border-r border-border/60",
									)}
								>
									{leftPaneNode}
									{rightCollapsed && (
										<button
											type="button"
											data-testid="paper-workbench-expand-right"
											onClick={() => handleToggleRightCollapse(false)}
											title="展开精读对话区"
											aria-label="展开精读对话区"
											className="absolute top-12 right-3 z-20 inline-flex items-center gap-1 rounded-md border border-border/70 bg-background/95 px-2.5 py-1 text-xs font-medium text-foreground shadow-sm backdrop-blur-xs transition-colors hover:bg-muted"
										>
											<PanelRightOpenIcon className="size-3.5" />
											<span>展开精读</span>
										</button>
									)}
								</section>
								{!rightCollapsed && (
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
								)}
							</>
						)}

						<section
							ref={rightPaneRef}
							data-testid="paper-workbench-right"
							aria-label="精读对话区"
							className={cn("relative min-h-0 min-w-0 flex-1 flex-col", rightCollapsed ? "hidden" : "flex")}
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
							{!rightCollapsed && (
								<button
									type="button"
									data-testid="paper-workbench-collapse-right"
									onClick={() => handleToggleRightCollapse(true)}
									title="收起精读对话区"
									aria-label="收起精读对话区"
									className="absolute top-2.5 right-2.5 z-20 inline-flex size-7 items-center justify-center rounded-md border border-border/70 bg-background/90 text-muted-foreground shadow-xs backdrop-blur-xs transition-colors hover:bg-muted hover:text-foreground"
								>
									<PanelRightCloseIcon className="size-4" />
								</button>
							)}
							{children}
							{rightOverlay}
						</section>
					</div>
				)}
				{floatingStageNode}
			</div>
		</PaperWorkbenchContext.Provider>
	);
}

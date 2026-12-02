"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PanelLeftOpenIcon } from "lucide-react";
import type { LhViewMessage, PaperSessionState, TutorCitation } from "@/src/core";
import {
	PaperWorkbenchContext,
	extractShowImageTurnsFromUiMessages,
	extractTranslationsFromUiMessages,
	type PaperDocumentFigure,
	type PaperDocumentPayload,
	type PaperStageFigure,
} from "@/components/paper-workbench-context";
import { PaperFigureStage } from "@/components/paper-figure-stage";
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
	onRegisterLeftPane,
	onRegisterCitationLocator,
}: PaperWorkbenchProps) {
	const rootRef = useRef<HTMLDivElement | null>(null);
	const leftPaneRef = useRef<HTMLDivElement | null>(null);
	const leftScrollRef = useRef<HTMLDivElement | null>(null);
	const mountedRef = useRef(true);
	const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const cancelScrollRef = useRef<(() => void) | null>(null);
	const lastTurnKeyRef = useRef<string | null>(null);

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

	const [activeParagraphRange, setActiveParagraphRange] = useState<{ start: number; end: number } | null>(null);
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
			cancelScrollRef.current?.();
			cancelScrollRef.current = null;
		};
	}, []);

	const liveExcerpt = useMemo(() => extractTranslationsFromUiMessages(messages), [messages]);
	const showImageTurns = useMemo(() => extractShowImageTurnsFromUiMessages(messages), [messages]);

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

	const jumpToPdfPage = useCallback(
		(page: number) => {
			if (!doc?.hasPdf) return;
			const clamped = Math.max(1, Math.min(doc.pageCount || page, Math.trunc(page)));
			setReaderViewMode("pdf");
			setStageFullPane(false);
			if (leftCollapsed) {
				handleToggleCollapse(false);
			}
			if (isNarrow) {
				setNarrowTab("paper");
			}
			pdfJumpNonceRef.current += 1;
			setPdfJumpRequest({ page: clamped, nonce: pdfJumpNonceRef.current });
		},
		[doc?.hasPdf, doc?.pageCount, handleToggleCollapse, isNarrow, leftCollapsed],
	);

	const locateParagraphRange = useCallback(
		(start: number, end: number) => {
			setActiveParagraphRange({ start, end });
			setPulsingRange({ start, end });
			if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
			pulseTimerRef.current = setTimeout(() => {
				if (mountedRef.current) setPulsingRange(null);
			}, 1600);

			if (leftCollapsed) {
				handleToggleCollapse(false);
			}
			if (isNarrow) {
				setNarrowTab("paper");
			}

			if (readerViewMode === "pdf" && doc?.hasPdf) {
				const para = doc.paragraphs.find((p) => p.index === start);
				const targetPage = para?.page ?? 1;
				pdfJumpNonceRef.current += 1;
				setPdfJumpRequest({ page: targetPage, nonce: pdfJumpNonceRef.current });
				return;
			}

			cancelScrollRef.current?.();
			cancelScrollRef.current = scheduleScroll(() => {
				const scroller = leftScrollRef.current;
				if (!scroller) return;
				const target = scroller.querySelector(`[data-paper-paragraph-id="p${start}"]`) as HTMLElement | null;
				if (target && typeof target.scrollIntoView === "function") {
					target.scrollIntoView({ behavior: "smooth", block: "center" });
				}
			});
		},
		[doc?.hasPdf, doc?.paragraphs, handleToggleCollapse, isNarrow, leftCollapsed, readerViewMode],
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
			if (isNarrow) {
				setNarrowTab("paper");
			}
		},
		[handleToggleCollapse, isNarrow, leftCollapsed],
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

	const ctxValue = useMemo(
		() => ({
			isPaperWorkbench: true as const,
			activeParagraphRange,
			pulsingRange,
			locateParagraphRange,
			activeFigureId: stageCollapsed ? null : activeFigureId,
			pinFigure,
		}),
		[activeFigureId, activeParagraphRange, locateParagraphRange, pinFigure, pulsingRange, stageCollapsed],
	);

	const hasStageFigures = enrichedStageQueue.length > 0;
	const showStage = hasStageFigures && !stageCollapsed;
	const effectiveViewMode: PaperReaderViewMode = doc?.hasPdf && readerViewMode === "pdf" ? "pdf" : "structured";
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
				/>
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
									onClick={() => setNarrowTab("chat")}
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
							className={cn("min-h-0 flex-1 flex-col", narrowTab === "paper" ? "flex" : "hidden")}
						>
							{leftPaneNode}
						</div>

						<div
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
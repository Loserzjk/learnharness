"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import {
	ChevronLeftIcon,
	ChevronRightIcon,
	HandIcon,
	LocateFixedIcon,
	MaximizeIcon,
	ZoomInIcon,
	ZoomOutIcon,
} from "lucide-react";
import {
	matchParagraphInTextLayer,
	reverseMatchParagraphFromTextLayer,
	type ParagraphOrderInPage,
	type ReverseParagraphCandidate,
} from "@/components/paper-pdf-text-matcher";
import type { PaperRegion } from "@/src/core";
import { cn } from "@/lib/utils";

export interface PdfPageSize {
	width: number;
	height: number;
}

export interface PdfPageRenderOptions {
	canvas: HTMLCanvasElement;
	textLayer: HTMLDivElement;
	scale: number;
	signal?: AbortSignal;
}

export interface PdfDocumentHandle {
	pageCount: number;
	getPageSize: (pageNumber: number) => Promise<PdfPageSize> | PdfPageSize;
	renderPage: (
		pageNumber: number,
		options: PdfPageRenderOptions,
	) => Promise<(() => void) | void> | (() => void) | void;
	destroy?: () => Promise<void> | void;
}

export type PdfDocumentLoader = (url: string) => Promise<PdfDocumentHandle> | PdfDocumentHandle;

export interface PdfJumpRequest {
	regions?: PaperRegion[];
	page: number;
	nonce: number;
	paragraphId?: string;
	paragraphIndex?: number;
	paragraphText?: string;
	paragraphOrderInPage?: ParagraphOrderInPage;
}

const MIN_SCALE = 0.5;
const MAX_SCALE = 3.0;
const SCALE_STEP = 0.2;
const DEFAULT_PAGE_WIDTH = 612;
const DEFAULT_PAGE_HEIGHT = 792;
const AUTO_ZOOM_STORAGE_KEY = "lh-paper-pdf-auto-zoom";

function clampScale(value: number): number {
	return Math.round(Math.min(MAX_SCALE, Math.max(MIN_SCALE, value)) * 100) / 100;
}

// Fit the primary region while retaining readable context and avoiding tiny redraws.
function regionScale(
	region: PaperRegion,
	size: PdfPageSize,
	width: number,
	height: number,
	current: number,
): number {
	const boxWidth = (region.bbox[2] - region.bbox[0]) * size.width;
	const boxHeight = (region.bbox[3] - region.bbox[1]) * size.height;
	if (boxWidth <= 0 || boxHeight <= 0 || width <= 48 || height <= 48) return current;
	const widthScale = (width - 48) * 0.85 / boxWidth;
	const heightScale = (height - 48) / boxHeight;
	const target = Math.round(Math.min(2.8, Math.max(1, Math.min(widthScale, heightScale))) * 100) / 100;
	return Math.abs(target - current) / current < 0.15 ? current : target;
}

function clampPage(page: number, total: number): number {
	if (total <= 0) return 1;
	return Math.min(total, Math.max(1, Math.trunc(page)));
}

function hasNonEmptyTextSelection(): boolean {
	const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
	return Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0);
}

function scheduleScroll(fn: () => void): () => void {
	if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
		const id = window.requestAnimationFrame(fn);
		return () => window.cancelAnimationFrame(id);
	}
	const id = setTimeout(fn, 0);
	return () => clearTimeout(id);
}

/**
 * Default browser-side `pdfjs-dist` loader.
 * Kept behind `PdfDocumentLoader` so automated tests can inject a synchronous fake renderer.
 */
export async function loadPdfDocumentWithPdfjs(url: string): Promise<PdfDocumentHandle> {
	const pdfjs = await import("pdfjs-dist");
	if (typeof window !== "undefined" && !pdfjs.GlobalWorkerOptions.workerSrc) {
		pdfjs.GlobalWorkerOptions.workerSrc = new URL(
			"pdfjs-dist/build/pdf.worker.min.mjs",
			import.meta.url,
		).toString();
	}

	const loadingTask = pdfjs.getDocument({ url });
	const pdfDoc = await loadingTask.promise;
	const pageCache = new Map<number, import("pdfjs-dist").PDFPageProxy>();
	const activeCanvasRenders = new WeakMap<HTMLCanvasElement, { cancel: () => void; done: Promise<void> }>();

	const getPage = async (pageNumber: number) => {
		const cached = pageCache.get(pageNumber);
		if (cached) return cached;
		const page = await pdfDoc.getPage(pageNumber);
		pageCache.set(pageNumber, page);
		return page;
	};

	return {
		pageCount: pdfDoc.numPages,
		async getPageSize(pageNumber: number) {
			const page = await getPage(pageNumber);
			const vp = page.getViewport({ scale: 1 });
			return { width: vp.width, height: vp.height };
		},
		async renderPage(pageNumber, { canvas, textLayer, scale, signal }) {
			if (signal?.aborted) return;

			const prev = activeCanvasRenders.get(canvas);
			if (prev) {
				prev.cancel();
				await prev.done;
				if (signal?.aborted) return;
			}

			let renderTask: { promise: Promise<void>; cancel: () => void } | null = null;
			let tl: { render: () => Promise<void>; cancel: () => void } | null = null;
			let aborted = false;

			const cancelActive = () => {
				if (aborted) return;
				aborted = true;
				try {
					renderTask?.cancel();
				} catch {
					/* ignore */
				}
				try {
					tl?.cancel();
				} catch {
					/* ignore */
				}
			};

			const onAbort = () => cancelActive();
			signal?.addEventListener("abort", onAbort, { once: true });

			const done = (async () => {
				try {
					const page = await getPage(pageNumber);
					if (aborted || signal?.aborted) return;

					const viewport = page.getViewport({ scale });
					textLayer.style.setProperty("--user-unit", String(page.userUnit));
					textLayer.style.setProperty("--total-scale-factor", String(scale * page.userUnit));
					const outputScale = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;

					canvas.width = Math.floor(viewport.width * outputScale);
					canvas.height = Math.floor(viewport.height * outputScale);
					canvas.style.width = `${Math.floor(viewport.width)}px`;
					canvas.style.height = `${Math.floor(viewport.height)}px`;

					const ctx = canvas.getContext("2d");
					if (!ctx) return;

					renderTask = page.render({
						canvasContext: ctx,
						canvas,
						transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined,
						viewport,
					});
					// Attach rejection handler immediately so cancelling during getTextContent never leaks an unhandledRejection.
					const renderPromise = renderTask.promise.catch(() => {});

					textLayer.replaceChildren();
					textLayer.style.width = `${Math.floor(viewport.width)}px`;
					textLayer.style.height = `${Math.floor(viewport.height)}px`;

					const textContent = await page.getTextContent();
					if (aborted || signal?.aborted) {
						await renderPromise;
						return;
					}

					tl = new pdfjs.TextLayer({
						textContentSource: textContent,
						container: textLayer,
						viewport,
					});
					const textPromise = tl.render().catch(() => {});

					await Promise.all([renderPromise, textPromise]);
				} finally {
					signal?.removeEventListener("abort", onAbort);
					if (activeCanvasRenders.get(canvas)?.cancel === cancelActive) {
						activeCanvasRenders.delete(canvas);
					}
				}
			})();

			activeCanvasRenders.set(canvas, { cancel: cancelActive, done });
			await done;

			return cancelActive;
		},
		async destroy() {
			await loadingTask.destroy();
		},
	};
}

function PdfPageItem({
	handle,
	pageNumber,
	scale,
	renderEnabled,
	isLocated,
	regions,
	regionPulse,
	onTextLayerRendered,
	onPageBlankClick,
	onTextLayerClick,
	onTextLayerDoubleClick,
	onCoordinateLocate,
}: {
	handle: PdfDocumentHandle;
	pageNumber: number;
	scale: number;
	renderEnabled: boolean;
	isLocated: boolean;
	regions: PaperRegion[];
	regionPulse: boolean;
	onTextLayerRendered?: (pageNumber: number) => void;
	onPageBlankClick?: (pageNumber: number) => void;
	onTextLayerClick?: (pageNumber: number, clickedSpanIndex: number, spans: HTMLElement[]) => void;
	onTextLayerDoubleClick?: (pageNumber: number, clickedSpanIndex: number, spans: HTMLElement[]) => void;
	onCoordinateLocate?: (page: number, x: number, y: number, doubleClick: boolean) => boolean;
}) {
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const textLayerRef = useRef<HTMLDivElement | null>(null);
	const renderQueueRef = useRef<Promise<void>>(Promise.resolve());
	const [size, setSize] = useState<PdfPageSize>({
		width: DEFAULT_PAGE_WIDTH,
		height: DEFAULT_PAGE_HEIGHT,
	});

	useEffect(() => {
		let cancelled = false;
		const resolveSize = async () => {
			try {
				const measured = await handle.getPageSize(pageNumber);
				if (!cancelled && measured.width > 0 && measured.height > 0) {
					setSize(measured);
				}
			} catch {
				/* keep fallback page dimensions */
			}
		};
		void resolveSize();
		return () => {
			cancelled = true;
		};
	}, [handle, pageNumber]);

	useEffect(() => {
		if (!renderEnabled) return;
		const canvas = canvasRef.current;
		const textLayer = textLayerRef.current;
		if (!canvas || !textLayer) return;

		const controller = new AbortController();
		let cleanup: (() => void) | undefined;

		renderQueueRef.current = renderQueueRef.current
			.catch(() => {})
			.then(async () => {
				if (controller.signal.aborted) return;
				const maybeCleanup = await handle.renderPage(pageNumber, {
					canvas,
					textLayer,
					scale,
					signal: controller.signal,
				});
				if (controller.signal.aborted) {
					if (typeof maybeCleanup === "function") maybeCleanup();
					return;
				}
				if (typeof maybeCleanup === "function") {
					cleanup = maybeCleanup;
				}
				onTextLayerRendered?.(pageNumber);
			})
			.catch(() => {});

		return () => {
			controller.abort();
			cleanup?.();
			canvas.width = 0;
			canvas.height = 0;
			textLayer.replaceChildren();
		};
	}, [handle, onTextLayerRendered, pageNumber, renderEnabled, scale]);

	const scaledWidth = Math.floor(size.width * scale);
	const scaledHeight = Math.floor(size.height * scale);

	const resolveClickedSpan = (e: React.MouseEvent<HTMLDivElement>) => {
		if (hasNonEmptyTextSelection()) return null;
		const layer = textLayerRef.current;
		if (!layer) return null;
		const target = e.target as HTMLElement | null;
		const clickedSpan = target?.closest("span");
		if (!clickedSpan || !layer.contains(clickedSpan)) return null;
		const spans = Array.from(layer.querySelectorAll("span")) as HTMLElement[];
		const idx = spans.indexOf(clickedSpan as HTMLElement);
		if (idx === -1) return null;
		return { idx, spans };
	};

	return (
		<section
			data-testid="paper-pdf-page"
			data-page-number={pageNumber}
			data-page-located={isLocated ? "true" : undefined}
			aria-label={`第 ${pageNumber} 页`}
			onClick={(e) => {
				if (hasNonEmptyTextSelection()) return;
				const target = e.target as HTMLElement | null;
				if (target?.closest('[data-testid="paper-pdf-surface"], button, input, a')) return;
				onPageBlankClick?.(pageNumber);
			}}
			className={cn(
				"mx-auto flex w-fit flex-col items-center rounded-lg border bg-card/40 p-2.5 shadow-xs transition-all duration-300",
				isLocated ? "border-primary/60 bg-primary/[0.04] ring-2 ring-primary/30" : "border-border/60",
			)}
		>
			<header
				data-testid="paper-pdf-page-header"
				data-page-number={pageNumber}
				data-located={isLocated ? "true" : undefined}
				className={cn(
					"mb-2 flex w-full items-center justify-between rounded px-2 py-1 text-xs transition-colors",
					isLocated ? "bg-primary/12 font-medium text-primary" : "text-muted-foreground",
				)}
			>
				<span>第 {pageNumber} 页</span>
				{isLocated && (
					<span
						data-testid="paper-pdf-located-badge"
						className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary"
					>
						已定位
					</span>
				)}
			</header>

			<div
				data-testid="paper-pdf-surface"
				onClick={(e) => {
					if (hasNonEmptyTextSelection()) return;
					const rect = e.currentTarget.getBoundingClientRect();
					if (rect.width && rect.height && onCoordinateLocate?.(pageNumber, (e.clientX - rect.left) / rect.width, (e.clientY - rect.top) / rect.height, false)) return;
					const hit = resolveClickedSpan(e);
					if (hit) onTextLayerClick?.(pageNumber, hit.idx, hit.spans);
					else onPageBlankClick?.(pageNumber);
				}}
				onDoubleClick={(e) => {
					if (hasNonEmptyTextSelection()) return;
					const rect = e.currentTarget.getBoundingClientRect();
					if (rect.width && rect.height && onCoordinateLocate?.(pageNumber, (e.clientX - rect.left) / rect.width, (e.clientY - rect.top) / rect.height, true)) return;
					const hit = resolveClickedSpan(e);
					if (hit) onTextLayerDoubleClick?.(pageNumber, hit.idx, hit.spans);
				}}
				className="relative overflow-hidden rounded-xs bg-white shadow-xs"
				style={{ width: `${scaledWidth}px`, height: `${scaledHeight}px` }}
			>
				{renderEnabled && <canvas ref={canvasRef} data-testid="paper-pdf-canvas" className="block" />}
				<div className="pointer-events-none absolute inset-0" aria-hidden="true">
					{regions.map((region, index) => (
						<div
							key={`${region.blockIndex}-${index}`}
							data-testid="paper-pdf-region"
							data-region-pulse={regionPulse ? "true" : undefined}
							className={cn("lh-pdf-region", regionPulse && "lh-pdf-region-pulse")}
							style={{
								left: `${region.bbox[0] * 100}%`,
								top: `${region.bbox[1] * 100}%`,
								width: `${(region.bbox[2] - region.bbox[0]) * 100}%`,
								height: `${(region.bbox[3] - region.bbox[1]) * 100}%`,
							}}
						/>
					))}
				</div>
				{renderEnabled && (
					<>
						<div
							ref={textLayerRef}
							data-testid="paper-pdf-text-layer"
							data-page-number={pageNumber}
							className="textLayer lh-pdf-text-layer lh-source-passage select-text"
							style={{
								"--scale-factor": String(scale),
								"--user-unit": "1",
								"--total-scale-factor": String(scale),
								"--scale-round-x": "1px",
								"--scale-round-y": "1px",
							} as CSSProperties}
						/>
					</>
				)}
			</div>
		</section>
	);
}

interface PaperPdfReaderProps {
	pdfUrl: string;
	jumpRequest?: PdfJumpRequest | null;
	pdfLoader?: PdfDocumentLoader;
	paragraphs?: ReadonlyArray<ReverseParagraphCandidate & { regions?: PaperRegion[] }>;
	reverseLocateMode?: "direct" | "pill";
	onReverseLocateParagraph?: (paragraph: ReverseParagraphCandidate) => void;
}

function findMatchedSpansOnPage(
	container: HTMLElement,
	pageNumber: number,
	paragraphText: string,
	paragraphOrderInPage?: ParagraphOrderInPage,
): { spans: HTMLElement[]; match: ReturnType<typeof matchParagraphInTextLayer> | null } | null {
	const textLayer = container.querySelector(
		`[data-testid="paper-pdf-text-layer"][data-page-number="${pageNumber}"]`,
	) as HTMLElement | null;
	if (!textLayer) return null;

	const spans = Array.from(textLayer.querySelectorAll("span")) as HTMLElement[];
	if (spans.length === 0) return { spans, match: null };

	const match = matchParagraphInTextLayer(
		paragraphText,
		spans.map((s) => s.textContent ?? ""),
		paragraphOrderInPage,
	);
	return { spans, match };
}

export function PaperPdfReader({
	pdfUrl,
	jumpRequest,
	pdfLoader = loadPdfDocumentWithPdfjs,
	paragraphs,
	reverseLocateMode = "pill",
	onReverseLocateParagraph,
}: PaperPdfReaderProps) {
	const scrollerRef = useRef<HTMLDivElement | null>(null);
	const [handle, setHandle] = useState<PdfDocumentHandle | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [reloadNonce, setReloadNonce] = useState(0);
	const [panMode, setPanMode] = useState(false);
	const [panning, setPanning] = useState(false);
	const panRef = useRef<{ pointerId: number; x: number; y: number; left: number; top: number } | null>(null);

	const [scale, setScale] = useState(1);
	const [autoZoom, setAutoZoom] = useState(() => {
		try {
			return localStorage.getItem(AUTO_ZOOM_STORAGE_KEY) !== "false";
		} catch {
			return true;
		}
	});
	const autoZoomRef = useRef(autoZoom);
	const [regionScrollTarget, setRegionScrollTarget] = useState<PdfJumpRequest | null>(null);
	const regionJumpRevisionRef = useRef(0);
	const [fitWidthMode, setFitWidthMode] = useState(true);
	const [currentPage, setCurrentPage] = useState(1);
	const [visiblePages, setVisiblePages] = useState<ReadonlySet<number>>(() => new Set([1]));
	const [pageInput, setPageInput] = useState("1");
	const [locatedPage, setLocatedPage] = useState<number | null>(null);
	const [activeParagraphTarget, setActiveParagraphTarget] = useState<PdfJumpRequest | null>(null);
	const [activeRegions, setActiveRegions] = useState<PaperRegion[]>([]);
	const [regionPulse, setRegionPulse] = useState(false);
	const [textLayerRevision, setTextLayerRevision] = useState(0);
	const [fallbackNotice, setFallbackNotice] = useState<{ page: number; message: string } | null>(null);
	const [pendingReverseTarget, setPendingReverseTarget] = useState<ReverseParagraphCandidate | null>(null);
	const lastPulsedNonceRef = useRef<number | null>(null);
	const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const fitWidthRevisionRef = useRef(0);
	const navigationRevisionRef = useRef(0);
	const paragraphNavigationRevisionRef = useRef(0);

	const cancelRegionScroll = useCallback(() => {
		regionJumpRevisionRef.current++;
		setRegionScrollTarget(null);
	}, []);
	const cancelAutomaticLocate = useCallback(() => {
		navigationRevisionRef.current++;
		cancelRegionScroll();
	}, [cancelRegionScroll]);
	useEffect(() => {
		const container = scrollerRef.current;
		if (!container) return;
		const interrupt = (event: Event) => {
			if (event.type === "keydown") {
				if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", " "].includes((event as KeyboardEvent).key)) return;
				if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable=true]")) return;
			}
			cancelAutomaticLocate();
		};
		const events = ["wheel", "touchmove", "pointerdown", "keydown"];
		for (const event of events) container.addEventListener(event, interrupt, { passive: true });
		return () => { for (const event of events) container.removeEventListener(event, interrupt); };
	}, [cancelAutomaticLocate]);
	const stopPan = useCallback(() => {
		const pointerId = panRef.current?.pointerId;
		panRef.current = null;
		setPanning(false);
		const container = scrollerRef.current;
		if (pointerId !== undefined && container?.hasPointerCapture?.(pointerId)) container.releasePointerCapture(pointerId);
	}, []);

	const applyManualZoom = useCallback((delta: number) => {
		cancelAutomaticLocate();
		fitWidthRevisionRef.current++;
		setFitWidthMode(false);
		setScale((value) => clampScale(value + delta));
	}, [cancelAutomaticLocate]);

	const clearParagraphHighlights = useCallback(() => {
		const container = scrollerRef.current;
		if (!container) return;
		const highlighted = container.querySelectorAll(
			'[data-testid="paper-pdf-text-layer"] span[data-paper-pdf-highlight="true"]',
		);
		for (const el of highlighted) {
			el.removeAttribute("data-paper-pdf-highlight");
			el.removeAttribute("data-paper-pdf-highlight-pulse");
			el.classList.remove("lh-pdf-paragraph-highlight", "lh-pdf-paragraph-pulse");
		}
	}, []);

	const applySpanHighlightRange = useCallback(
		(spans: HTMLElement[], startSpanIndex: number, endSpanIndex: number, shouldPulse: boolean) => {
			clearParagraphHighlights();
			for (let i = startSpanIndex; i <= endSpanIndex; i++) {
				const span = spans[i];
				if (!span) continue;
				span.setAttribute("data-paper-pdf-highlight", "true");
				span.classList.add("lh-pdf-paragraph-highlight");
				if (shouldPulse) {
					span.setAttribute("data-paper-pdf-highlight-pulse", "true");
					span.classList.add("lh-pdf-paragraph-pulse");
				}
			}
			if (shouldPulse) {
				if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
				pulseTimerRef.current = setTimeout(() => {
					for (const span of spans) {
						span.removeAttribute("data-paper-pdf-highlight-pulse");
						span.classList.remove("lh-pdf-paragraph-pulse");
					}
				}, 1600);
			}
		},
		[clearParagraphHighlights],
	);

	useEffect(() => {
		return () => {
			if (pulseTimerRef.current) {
				clearTimeout(pulseTimerRef.current);
				pulseTimerRef.current = null;
			}
		};
	}, []);

	useEffect(() => {
		let cancelled = false;
		let activeHandle: PdfDocumentHandle | null = null;
		setLoading(true);
		setError(null);
		setHandle(null);
		setVisiblePages(new Set([1]));

		const load = async () => {
			try {
				const loaded = await pdfLoader(pdfUrl);
				if (cancelled) {
					await loaded.destroy?.();
					return;
				}
				activeHandle = loaded;
				setHandle(loaded);
				setLoading(false);
				setCurrentPage((prev) => clampPage(prev, loaded.pageCount));
			} catch (err) {
				if (cancelled) return;
				setError(err instanceof Error ? err.message : "加载原版 PDF 失败");
				setLoading(false);
			}
		};
		void load();

		return () => {
			cancelled = true;
			if (activeHandle?.destroy) {
				void activeHandle.destroy();
			}
		};
	}, [pdfLoader, pdfUrl, reloadNonce]);

	useEffect(() => {
		const container = scrollerRef.current;
		if (!handle || !container || typeof IntersectionObserver === "undefined") return;
		// Observe the permanent page shells, never the windowed canvases. Measuring
		// every page at scale 1 keeps mixed page sizes and jump offsets stable.
		const visible = new Set<number>();
		const observer = new IntersectionObserver((entries) => {
			for (const entry of entries) {
				const page = Number(entry.target.getAttribute("data-page-number"));
				if (entry.isIntersecting) visible.add(page);
				else visible.delete(page);
			}
			if (visible.size > 0) setVisiblePages(new Set(visible));
		}, { root: container });
		for (const page of container.querySelectorAll('[data-testid="paper-pdf-page"]')) {
			observer.observe(page);
		}
		return () => observer.disconnect();
	}, [handle]);

	const computeFitWidthScale = useCallback(async () => {
		if (!handle) return;
		const revision = ++fitWidthRevisionRef.current;
		const clientWidth = scrollerRef.current?.clientWidth;
		if (typeof clientWidth !== "number" || !Number.isFinite(clientWidth)) return;
		const availableWidth = clientWidth - 48;
		if (availableWidth <= 0) return;
		try {
			const pageSize = await handle.getPageSize(1);
			if (pageSize.width > 0 && revision === fitWidthRevisionRef.current) {
				setScale(clampScale(availableWidth / pageSize.width));
			}
		} catch {
			/* ignore fit-width measurement failure */
		}
	}, [handle]);

	useEffect(() => {
		if (!fitWidthMode || !handle) return;
		void computeFitWidthScale();
		const container = scrollerRef.current;
		const observer = container && typeof ResizeObserver !== "undefined"
			? new ResizeObserver(() => { void computeFitWidthScale(); })
			: null;
		if (container) observer?.observe(container);
		return () => {
			fitWidthRevisionRef.current++;
			observer?.disconnect();
		};
	}, [computeFitWidthScale, fitWidthMode, handle]);

	useEffect(() => {
		const container = scrollerRef.current;
		if (!container || !handle) return;
		const onWheel = (event: WheelEvent) => {
			if (!(event.ctrlKey || event.metaKey) || event.deltaY === 0) return;
			event.preventDefault();
			applyManualZoom(event.deltaY < 0 ? SCALE_STEP : -SCALE_STEP);
		};
		container.addEventListener("wheel", onWheel, { passive: false });
		return () => container.removeEventListener("wheel", onWheel);
	}, [applyManualZoom, handle]);

	const scrollToPage = useCallback(
		(targetPage: number, highlight: boolean) => {
			const total = handle?.pageCount ?? 1;
			const clamped = clampPage(targetPage, total);
			setCurrentPage(clamped);
			setVisiblePages(new Set([clamped]));
			setPageInput(String(clamped));
			if (highlight) {
				setLocatedPage(clamped);
			}

			const revision = navigationRevisionRef.current;
			return scheduleScroll(() => {
				if (revision !== navigationRevisionRef.current) return;
				const container = scrollerRef.current;
				if (!container) return;
				const el = container.querySelector(
					`[data-testid="paper-pdf-page"][data-page-number="${clamped}"]`,
				) as HTMLElement | null;
				if (el && typeof el.scrollIntoView === "function") {
					el.scrollIntoView({ behavior: "smooth", block: "start" });
				}
			});
		},
		[handle?.pageCount],
	);

	useEffect(() => {
		if (reverseLocateMode === "direct") {
			setPendingReverseTarget(null);
		}
	}, [reverseLocateMode]);

	useEffect(() => {
		if (!jumpRequest || !handle) return;
		const revision = ++regionJumpRevisionRef.current;
		setPendingReverseTarget(null);
		setActiveRegions(jumpRequest.regions ?? []);
		if (jumpRequest.regions?.length) {
			setActiveParagraphTarget(null);
			setFallbackNotice(null);
			clearParagraphHighlights();
			setRegionPulse(true);
			if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
			pulseTimerRef.current = setTimeout(() => setRegionPulse(false), 1600);
			const primary = jumpRequest.regions[0]!;
			setCurrentPage(primary.page);
			setPageInput(String(primary.page));
			setLocatedPage(primary.page);
			setVisiblePages(new Set([primary.page]));
			const prepare = async () => {
				try {
					const size = await handle.getPageSize(primary.page);
					if (revision !== regionJumpRevisionRef.current) return;
					const container = scrollerRef.current;
					if (autoZoomRef.current && container) {
						fitWidthRevisionRef.current++;
						setFitWidthMode(false);
						setScale((current) => regionScale(primary, size, container.clientWidth, container.clientHeight, current));
					}
					setRegionScrollTarget(jumpRequest);
				} catch {
					if (revision === regionJumpRevisionRef.current) scrollToPage(primary.page, true);
				}
			};
			void prepare();
			return () => { regionJumpRevisionRef.current++; };
		}
		setRegionScrollTarget(null);
		if (jumpRequest.paragraphText) {
			paragraphNavigationRevisionRef.current = navigationRevisionRef.current;
			setActiveParagraphTarget(jumpRequest);
			setFallbackNotice(null);
			return scrollToPage(jumpRequest.page, true);
		}
		setActiveParagraphTarget(null);
		setFallbackNotice(null);
		clearParagraphHighlights();
		return scrollToPage(jumpRequest.page, true);
	}, [clearParagraphHighlights, handle, jumpRequest, scrollToPage]);

	useEffect(() => {
		const primary = regionScrollTarget?.regions?.[0];
		if (!primary) return;
		return scheduleScroll(() => {
			const container = scrollerRef.current;
			const surface = container?.querySelector(`[data-testid="paper-pdf-page"][data-page-number="${primary.page}"] [data-testid="paper-pdf-surface"]`) as HTMLElement | null;
			if (!container || !surface) return;
			const rect = surface.getBoundingClientRect();
			const viewport = container.getBoundingClientRect();
			const [x0, y0, x1, y1] = primary.bbox;
			const boxHeight = (y1 - y0) * rect.height;
			const centerY = Math.max(container.clientHeight / 3, boxHeight / 2 + 24);
			container.scrollTo?.({
				left: Math.max(0, container.scrollLeft + rect.left - viewport.left + (x0 + x1) / 2 * rect.width - container.clientWidth / 2),
				top: Math.max(0, container.scrollTop + rect.top - viewport.top + (y0 + y1) / 2 * rect.height - centerY),
				behavior: "smooth",
			});
		});
	}, [regionScrollTarget, scale]);

	const handleTextLayerRendered = useCallback((_pageNumber: number) => {
		setTextLayerRevision((n) => n + 1);
	}, []);
	const handleCoordinateLocate = useCallback((page: number, x: number, y: number, doubleClick: boolean) => {
		const hits = (paragraphs ?? []).flatMap((paragraph) => (paragraph.regions ?? [])
			.filter((region) => region.page === page && x >= region.bbox[0] && x <= region.bbox[2] && y >= region.bbox[1] && y <= region.bbox[3])
			.map((region) => ({ paragraph, region, area: (region.bbox[2] - region.bbox[0]) * (region.bbox[3] - region.bbox[1]) })));
		hits.sort((a, b) => a.area - b.area || a.paragraph.index - b.paragraph.index || a.region.blockIndex - b.region.blockIndex);
		const hit = hits[0];
		if (!hit) return false;
		regionJumpRevisionRef.current++;
		setRegionScrollTarget(null);
		setActiveParagraphTarget(null);
		clearParagraphHighlights();
		setFallbackNotice(null);
		setLocatedPage(page);
		setActiveRegions(hit.paragraph.regions ?? []);
		setRegionPulse(false);
		if (reverseLocateMode === "direct" || doubleClick) {
			setPendingReverseTarget(null);
			onReverseLocateParagraph?.(hit.paragraph);
		} else setPendingReverseTarget(hit.paragraph);
		return true;
	}, [clearParagraphHighlights, onReverseLocateParagraph, paragraphs, reverseLocateMode]);

	const handlePageBlankClick = useCallback(() => {
		regionJumpRevisionRef.current++;
		setRegionScrollTarget(null);
		setActiveRegions([]);
		setRegionPulse(false);
		setActiveParagraphTarget(null);
		setFallbackNotice(null);
		setPendingReverseTarget(null);
		clearParagraphHighlights();
	}, [clearParagraphHighlights]);

	const resolveTextLayerHit = useCallback(
		(pageNumber: number, clickedSpanIndex: number, spans: HTMLElement[]) => {
			if (!paragraphs || paragraphs.length === 0) return null;
			const pageParagraphs = paragraphs.filter((p) => p.page === pageNumber);
			if (pageParagraphs.length === 0) return null;
			const hit = reverseMatchParagraphFromTextLayer(
				clickedSpanIndex,
				spans.map((s) => s.textContent ?? ""),
				pageParagraphs,
			);
			if (!hit) return null;

			setFallbackNotice(null);
			setLocatedPage(pageNumber);
			applySpanHighlightRange(spans, hit.startSpanIndex, hit.endSpanIndex, false);
			const stableNonce = lastPulsedNonceRef.current ?? 0;
			lastPulsedNonceRef.current = stableNonce;
			paragraphNavigationRevisionRef.current = navigationRevisionRef.current;
			setActiveParagraphTarget({
				page: pageNumber,
				nonce: stableNonce,
				paragraphId: hit.paragraph.id,
				paragraphIndex: hit.paragraph.index,
				paragraphText: hit.paragraph.text,
			});
			return hit.paragraph;
		},
		[applySpanHighlightRange, paragraphs],
	);

	const handleTextLayerClick = useCallback(
		(pageNumber: number, clickedSpanIndex: number, spans: HTMLElement[]) => {
			if (hasNonEmptyTextSelection()) return;
			const para = resolveTextLayerHit(pageNumber, clickedSpanIndex, spans);
			if (!para) return;

			if (reverseLocateMode === "direct") {
				setPendingReverseTarget(null);
				onReverseLocateParagraph?.(para);
			} else {
				setPendingReverseTarget(para);
			}
		},
		[onReverseLocateParagraph, resolveTextLayerHit, reverseLocateMode],
	);

	const handleTextLayerDoubleClick = useCallback(
		(pageNumber: number, clickedSpanIndex: number, spans: HTMLElement[]) => {
			if (hasNonEmptyTextSelection()) return;
			const para = resolveTextLayerHit(pageNumber, clickedSpanIndex, spans);
			if (!para) return;
			setPendingReverseTarget(null);
			onReverseLocateParagraph?.(para);
		},
		[onReverseLocateParagraph, resolveTextLayerHit],
	);

	useEffect(() => {
		if (!handle || !activeParagraphTarget || !activeParagraphTarget.paragraphText) return;
		const container = scrollerRef.current;
		if (!container) return;

		const total = handle.pageCount || 1;
		const targetPage = clampPage(activeParagraphTarget.page, total);
		const found = findMatchedSpansOnPage(
			container,
			targetPage,
			activeParagraphTarget.paragraphText,
			activeParagraphTarget.paragraphOrderInPage,
		);
		if (!found) return;

		clearParagraphHighlights();

		if (!found.match?.matched) {
			setFallbackNotice({ page: targetPage, message: `已定位至第 ${targetPage} 页` });
			return;
		}

		setFallbackNotice(null);
		setLocatedPage(targetPage);
		const shouldPulse = lastPulsedNonceRef.current !== activeParagraphTarget.nonce;

		applySpanHighlightRange(found.spans, found.match.startSpanIndex, found.match.endSpanIndex, shouldPulse);

		if (shouldPulse) {
			lastPulsedNonceRef.current = activeParagraphTarget.nonce;

			const firstSpan = found.spans[found.match.startSpanIndex];
			const revision = paragraphNavigationRevisionRef.current;
			return scheduleScroll(() => {
				if (revision !== navigationRevisionRef.current) return;
				if (firstSpan && typeof firstSpan.scrollIntoView === "function") {
					firstSpan.scrollIntoView({ behavior: "smooth", block: "center" });
				} else {
					const pageEl = container.querySelector(
						`[data-testid="paper-pdf-page"][data-page-number="${targetPage}"]`,
					) as HTMLElement | null;
					if (pageEl && typeof pageEl.scrollIntoView === "function") {
						pageEl.scrollIntoView({ behavior: "smooth", block: "start" });
					}
				}
			});
		}
	}, [activeParagraphTarget, clearParagraphHighlights, handle, scrollToPage, textLayerRevision]);

	const handleCommitPageInput = (rawValue = pageInput) => {
		const parsed = Number.parseInt(rawValue.trim(), 10);
		if (!Number.isFinite(parsed)) {
			setPageInput(String(currentPage));
			return;
		}
		cancelAutomaticLocate();
		scrollToPage(parsed, true);
	};

	const totalPages = handle?.pageCount ?? 0;
	const zoomPct = Math.round(scale * 100);

	return (
		<div className="relative flex min-h-0 flex-1 flex-col bg-muted/15">
			<div
				data-testid="paper-pdf-controls"
				onPointerDown={cancelAutomaticLocate}
				className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/50 bg-background/90 px-4 py-1.5 text-xs"
			>
				<div className="flex items-center gap-1.5">
					<button
						type="button"
						data-testid="paper-pdf-prev-page"
						disabled={!handle || currentPage <= 1}
						onClick={() => { cancelAutomaticLocate(); scrollToPage(currentPage - 1, true); }}
						title="上一页"
						aria-label="上一页"
						className="inline-flex size-6 items-center justify-center rounded border border-border/60 bg-background text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
					>
						<ChevronLeftIcon className="size-3.5" />
					</button>

					<form
						onSubmit={(e) => {
							e.preventDefault();
							handleCommitPageInput();
						}}
						className="flex items-center gap-1"
					>
						<input
							type="text"
							inputMode="numeric"
							data-testid="paper-pdf-page-input"
							aria-label="页码"
							value={pageInput}
							onChange={(e) => setPageInput(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter") {
									e.preventDefault();
									handleCommitPageInput(e.currentTarget.value);
								}
							}}
							onBlur={(e) => handleCommitPageInput(e.currentTarget.value)}
							disabled={!handle}
							className="h-6 w-11 rounded border border-border/70 bg-background px-1.5 text-center text-xs tabular-nums text-foreground outline-none focus:border-primary"
						/>
						<span data-testid="paper-pdf-page-total" className="text-[11px] tabular-nums text-muted-foreground">
							/ {totalPages || "—"}
						</span>
					</form>

					<button
						type="button"
						data-testid="paper-pdf-next-page"
						disabled={!handle || currentPage >= totalPages}
						onClick={() => { cancelAutomaticLocate(); scrollToPage(currentPage + 1, true); }}
						title="下一页"
						aria-label="下一页"
						className="inline-flex size-6 items-center justify-center rounded border border-border/60 bg-background text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
					>
						<ChevronRightIcon className="size-3.5" />
					</button>
				</div>

				<div className="flex items-center gap-1">
					<button
						type="button"
						data-testid="paper-pdf-pan"
						aria-pressed={panMode}
						aria-label="拖动 PDF"
						title="切换拖动模式"
						onClick={() => { stopPan(); setPanMode(value => !value); }}
						className={cn("inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium", panMode ? "bg-primary/10 text-primary" : "text-muted-foreground hover:bg-muted")}
					>
						<HandIcon className="size-3" />拖动
					</button>
					<button
						type="button"
						data-testid="paper-pdf-auto-zoom"
						aria-pressed={autoZoom}
						onClick={() => {
							const next = !autoZoom;
							autoZoomRef.current = next;
							setAutoZoom(next);
							try {
								localStorage.setItem(AUTO_ZOOM_STORAGE_KEY, String(next));
							} catch {
								/* storage unavailable */
							}
						}}
						className={cn(
							"rounded px-2 py-0.5 text-[11px] font-medium",
							autoZoom ? "bg-primary/10 text-primary" : "text-muted-foreground hover:bg-muted",
						)}
					>
						自动放大
					</button>
					<button
						type="button"
						data-testid="paper-pdf-zoom-out"
						disabled={!handle || scale <= MIN_SCALE}
						onClick={() => applyManualZoom(-SCALE_STEP)}
						title="缩小"
						aria-label="缩小 PDF"
						className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
					>
						<ZoomOutIcon className="size-3.5" />
					</button>

					<span
						data-testid="paper-pdf-zoom-label"
						className="min-w-[4ch] text-center text-[11px] tabular-nums text-muted-foreground"
					>
						{zoomPct}%
					</span>

					<button
						type="button"
						data-testid="paper-pdf-zoom-in"
						disabled={!handle || scale >= MAX_SCALE}
						onClick={() => applyManualZoom(SCALE_STEP)}
						title="放大"
						aria-label="放大 PDF"
						className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
					>
						<ZoomInIcon className="size-3.5" />
					</button>

					<button
						type="button"
						data-testid="paper-pdf-fit-width"
						aria-pressed={fitWidthMode}
						disabled={!handle}
						onClick={() => {
							cancelRegionScroll();
							setFitWidthMode(true);
							void computeFitWidthScale();
						}}
						title={fitWidthMode ? "适合宽度" : "恢复适合页宽"}
						className={cn(
							"inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
							fitWidthMode
								? "bg-primary/10 text-primary"
								: "text-muted-foreground hover:bg-muted hover:text-foreground",
						)}
					>
						<MaximizeIcon className="size-3" />
						<span>{fitWidthMode ? "适合宽度" : "恢复适合页宽"}</span>
					</button>
				</div>
			</div>

			{fallbackNotice && (
				<div
					data-testid="paper-pdf-page-fallback-notice"
					className="flex shrink-0 items-center justify-between border-b border-border/50 bg-primary/8 px-4 py-1 text-[11px] text-primary"
				>
					<span>{fallbackNotice.message}（该段落为公式、图表或无法匹配文本层，已定位至页首）</span>
					<button
						type="button"
						onClick={() => setFallbackNotice(null)}
						className="ml-2 rounded px-1.5 py-0.5 text-[10px] hover:bg-primary/15"
					>
						知道了
					</button>
				</div>
			)}

			<div
				ref={scrollerRef}
				data-testid="paper-pdf-reader"
				tabIndex={0}
				className={cn("min-h-0 flex-1 space-y-4 overflow-auto px-4 py-4", panMode && "select-none", panMode && (panning ? "cursor-grabbing" : "cursor-grab"))}
				style={panMode ? { touchAction: "none" } : undefined}
				onPointerDown={event => {
					if (!panMode || event.button !== 0) return;
					event.preventDefault();
					cancelRegionScroll();
					setActiveParagraphTarget(null);
					const container = event.currentTarget;
					panRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: container.scrollLeft, top: container.scrollTop };
					container.setPointerCapture(event.pointerId);
					setPanning(true);
				}}
				onPointerMove={event => {
					const pan = panRef.current;
					if (!pan || pan.pointerId !== event.pointerId) return;
					event.preventDefault();
					event.currentTarget.scrollLeft = pan.left + pan.x - event.clientX;
					event.currentTarget.scrollTop = pan.top + pan.y - event.clientY;
				}}
				onPointerUp={stopPan}
				onPointerCancel={stopPan}
				onLostPointerCapture={stopPan}
				onClickCapture={event => { if (panMode) { event.preventDefault(); event.stopPropagation(); } }}
				onDoubleClickCapture={event => { if (panMode) { event.preventDefault(); event.stopPropagation(); } }}
			>
				{loading && (
					<div className="py-12 text-center text-sm text-muted-foreground">正在加载原版 PDF…</div>
				)}

				{error && !loading && (
					<div
						data-testid="paper-pdf-error"
						className="mx-auto max-w-md rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive"
					>
						<p>{error}</p>
						<button
							type="button"
							onClick={() => setReloadNonce((n) => n + 1)}
							className="mt-2 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted"
						>
							重试
						</button>
					</div>
				)}

				{handle &&
					Array.from({ length: handle.pageCount }, (_, i) => i + 1).map((pageNumber) => (
						<PdfPageItem
							key={pageNumber}
							handle={handle}
							pageNumber={pageNumber}
							scale={scale}
							renderEnabled={[...visiblePages].some((visible) => Math.abs(visible - pageNumber) <= 2)}
							isLocated={locatedPage === pageNumber}
							regions={activeRegions.filter((region) => region.page === pageNumber)}
							regionPulse={regionPulse}
							onTextLayerRendered={handleTextLayerRendered}
							onPageBlankClick={panMode ? undefined : handlePageBlankClick}
							onCoordinateLocate={panMode ? undefined : handleCoordinateLocate}
							onTextLayerClick={panMode ? undefined : handleTextLayerClick}
							onTextLayerDoubleClick={panMode ? undefined : handleTextLayerDoubleClick}
						/>
					))}
			</div>
			{reverseLocateMode === "pill" && pendingReverseTarget && (
				<div className="pointer-events-none absolute right-4 bottom-4 z-20 flex items-center gap-1.5">
					<button
						type="button"
						data-testid="paper-pdf-reverse-locate-pill"
						onClick={() => {
							const target = pendingReverseTarget;
							setPendingReverseTarget(null);
							onReverseLocateParagraph?.(target);
						}}
						className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-border/80 bg-background/95 px-3 py-1.5 text-xs font-medium text-foreground shadow-md backdrop-blur-xs transition-colors hover:border-primary/45 hover:bg-muted"
					>
						<LocateFixedIcon className="size-3.5 text-primary" />
						<span>定位到精排 ¶{pendingReverseTarget.index}</span>
					</button>
				</div>
			)}
		</div>
	);
}

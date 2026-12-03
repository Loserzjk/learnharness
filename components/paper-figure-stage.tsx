"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	ChevronUpIcon,
	FileTextIcon,
	LockIcon,
	Maximize2Icon,
	Minimize2Icon,
	PencilIcon,
	RotateCcwIcon,
	UnlockIcon,
	ZoomInIcon,
	ZoomOutIcon,
} from "lucide-react";
import { useImageSnapshot } from "@/components/artifacts/use-image-snapshot";
import { fitGraphView, fitZoomFor, zoomedGraphView, type Viewport } from "@/components/pan-zoom";
import { PaperFigureEditForm, type PaperFigurePatchPayload } from "@/components/paper-figure-edit-form";
import { getFigureStatusBadge, type PaperStageFigure } from "@/components/paper-workbench-context";
import { cn } from "@/lib/utils";

const DEFAULT_BOX = { w: 480, h: 320 };
const DEFAULT_VIEWPORT = { w: 520, h: 280 };

function StageThumbnail({ figure }: { figure: PaperStageFigure }) {
	const { image } = useImageSnapshot(figure.snapshotId ?? "");
	const src = image ? `data:${image.mimeType};base64,${image.data}` : figure.assetUrl;
	if (!src) {
		return <div className="h-8 w-10 shrink-0 rounded bg-muted" />;
	}
	return (
		/* eslint-disable-next-line @next/next/no-img-element */
		<img
			src={src}
			alt={figure.label || figure.caption}
			className="h-8 w-10 shrink-0 rounded object-cover"
			draggable={false}
		/>
	);
}

function StageCanvasImage({
	figure,
	onDimensions,
}: {
	figure: PaperStageFigure;
	onDimensions: (w: number, h: number) => void;
}) {
	const { image, failed } = useImageSnapshot(figure.snapshotId ?? "");
	const src = image ? `data:${image.mimeType};base64,${image.data}` : figure.assetUrl;

	useEffect(() => {
		if (image?.width && image?.height) {
			onDimensions(image.width, image.height);
		} else if (figure.width && figure.height) {
			onDimensions(figure.width, figure.height);
		}
	}, [figure.height, figure.width, image?.height, image?.width, onDimensions]);

	if (!src) {
		return (
			<div className="flex h-full w-full items-center justify-center text-xs text-muted-foreground">
				{failed ? "图表加载失败" : "正在加载图表…"}
			</div>
		);
	}

	return (
		/* eslint-disable-next-line @next/next/no-img-element */
		<img
			src={src}
			alt={figure.caption}
			onLoad={(e) => {
				const img = e.currentTarget;
				if (img.naturalWidth > 0 && img.naturalHeight > 0) {
					onDimensions(img.naturalWidth, img.naturalHeight);
				}
			}}
			className="block max-w-none select-none"
			style={{
				width: image?.width ?? figure.width ?? undefined,
				height: image?.height ?? figure.height ?? undefined,
			}}
			draggable={false}
		/>
	);
}

interface PaperFigureStageProps {
	queue: ReadonlyArray<PaperStageFigure>;
	activeFigureId: string | null;
	onSelectFigure: (id: string) => void;
	locked: boolean;
	onToggleLock: () => void;
	fullPane: boolean;
	onToggleFullPane: () => void;
	onCollapse: () => void;
	queuedNotice: string | null;
	onDismissNotice: () => void;
	heightPercent: number;
	hasPdf?: boolean;
	onViewPdfPage?: (page: number) => void;
	onEditFigure?: (patch: PaperFigurePatchPayload) => Promise<void>;
}

export function PaperFigureStage({
	queue,
	activeFigureId,
	onSelectFigure,
	locked,
	onToggleLock,
	fullPane,
	onToggleFullPane,
	onCollapse,
	queuedNotice,
	onDismissNotice,
	heightPercent,
	hasPdf,
	onViewPdfPage,
	onEditFigure,
}: PaperFigureStageProps) {
	const [editingStageFigure, setEditingStageFigure] = useState(false);
	const viewportRef = useRef<HTMLDivElement | null>(null);
	const activeFigure = useMemo(
		() => queue.find((f) => f.id === activeFigureId) ?? queue[0] ?? null,
		[activeFigureId, queue],
	);

	const [box, setBox] = useState<{ w: number; h: number }>(() => ({
		w: activeFigure?.width || DEFAULT_BOX.w,
		h: activeFigure?.height || DEFAULT_BOX.h,
	}));
	const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>(DEFAULT_VIEWPORT);

	const floorZoom = useMemo(() => fitZoomFor(box, viewportSize), [box, viewportSize]);
	const [view, setView] = useState<Viewport>(() => fitGraphView(box, viewportSize, floorZoom));

	const resetView = useCallback(
		(nextBox = box, nextVp = viewportSize) => {
			const nextFloor = fitZoomFor(nextBox, nextVp);
			setView(fitGraphView(nextBox, nextVp, nextFloor));
		},
		[box, viewportSize],
	);

	useEffect(() => {
		const nextBox = {
			w: activeFigure?.width || DEFAULT_BOX.w,
			h: activeFigure?.height || DEFAULT_BOX.h,
		};
		setBox(nextBox);
		resetView(nextBox, viewportSize);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [activeFigure?.id]);

	useEffect(() => {
		const el = viewportRef.current;
		if (!el) return;
		const measure = () => {
			const w = el.clientWidth || DEFAULT_VIEWPORT.w;
			const h = el.clientHeight || DEFAULT_VIEWPORT.h;
			setViewportSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
		};
		measure();
		if (typeof ResizeObserver !== "undefined") {
			const obs = new ResizeObserver(measure);
			obs.observe(el);
			return () => obs.disconnect();
		}
		return undefined;
	}, [fullPane, heightPercent]);

	const handleDimensions = useCallback((w: number, h: number) => {
		setBox((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
	}, []);

	const zoomBy = useCallback(
		(factor: number, focus?: { x: number; y: number }) => {
			const center = focus ?? { x: viewportSize.w / 2, y: viewportSize.h / 2 };
			setView((prev) => zoomedGraphView(prev, factor, floorZoom, center, box, viewportSize));
		},
		[box, floorZoom, viewportSize],
	);

	const handleWheel = useCallback(
		(e: React.WheelEvent<HTMLDivElement>) => {
			e.preventDefault();
			const rect = viewportRef.current?.getBoundingClientRect();
			const focus = rect
				? { x: e.clientX - rect.left, y: e.clientY - rect.top }
				: { x: viewportSize.w / 2, y: viewportSize.h / 2 };
			const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
			zoomBy(factor, focus);
		},
		[viewportSize.h, viewportSize.w, zoomBy],
	);

	const handlePointerDown = useCallback(
		(e: React.PointerEvent<HTMLDivElement>) => {
			if (e.button !== 0) return;
			e.preventDefault();
			const startX = e.clientX;
			const startY = e.clientY;
			const baseX = view.x;
			const baseY = view.y;
			const onMove = (ev: PointerEvent) => {
				setView((prev) => ({
					...prev,
					x: baseX + (ev.clientX - startX),
					y: baseY + (ev.clientY - startY),
				}));
			};
			const onUp = () => {
				window.removeEventListener("pointermove", onMove);
				window.removeEventListener("pointerup", onUp);
			};
			window.addEventListener("pointermove", onMove);
			window.addEventListener("pointerup", onUp);
		},
		[view.x, view.y],
	);

	if (!activeFigure) return null;

	const zoomPct = Math.round(view.zoom * 100);
	const statusBadge =
		activeFigure.status || activeFigure.source ? getFigureStatusBadge(activeFigure) : null;

	return (
		<section
			data-testid="paper-figure-stage"
			data-full-pane={fullPane ? "true" : "false"}
			aria-label="图表对照台"
			style={fullPane ? undefined : { height: `${heightPercent}%` }}
			className={cn(
				"flex min-h-0 flex-col border-b border-border/60 bg-muted/20",
				fullPane ? "flex-1" : "shrink-0",
			)}
		>
			<div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/50 bg-background/90 px-3 py-1.5">
				<div className="flex min-w-0 items-center gap-2">
					<span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
						图表对照台
					</span>
					<span className="truncate text-xs font-medium text-foreground">
						{activeFigure.label || activeFigure.caption}
					</span>
					{statusBadge && (
						<span
							data-testid="paper-figure-stage-status"
							className={cn(
								"shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium leading-none",
								statusBadge.className,
							)}
						>
							{statusBadge.text}
						</span>
					)}
				</div>

				<div className="flex shrink-0 items-center gap-1">
					<button
						type="button"
						data-testid="paper-figure-zoom-out"
						onClick={() => zoomBy(1 / 1.2)}
						title="缩小"
						aria-label="缩小图表"
						className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
					>
						<ZoomOutIcon className="size-3.5" />
					</button>
					<span
						data-testid="paper-figure-zoom-label"
						className="min-w-[3ch] text-center text-[11px] tabular-nums text-muted-foreground"
					>
						{zoomPct}%
					</span>
					<button
						type="button"
						data-testid="paper-figure-zoom-in"
						onClick={() => zoomBy(1.2)}
						title="放大"
						aria-label="放大图表"
						className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
					>
						<ZoomInIcon className="size-3.5" />
					</button>
					<button
						type="button"
						data-testid="paper-figure-zoom-reset"
						onClick={() => resetView()}
						title="重置适配视图"
						aria-label="重置适配视图"
						className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
					>
						<RotateCcwIcon className="size-3.5" />
					</button>

					<span className="mx-0.5 h-3.5 w-px bg-border/60" />

					{onEditFigure && activeFigure.path && (
						<button
							type="button"
							data-testid="paper-figure-stage-edit-button"
							aria-expanded={editingStageFigure}
							onClick={() => setEditingStageFigure((prev) => !prev)}
							title="手动编辑图表编号与摘要"
							className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
						>
							<PencilIcon className="size-3" />
							<span>编辑编号</span>
						</button>
					)}

					{hasPdf && activeFigure.page && onViewPdfPage && (
						<button
							type="button"
							data-testid="paper-figure-view-pdf-page"
							data-page={activeFigure.page}
							onClick={() => onViewPdfPage(activeFigure.page!)}
							title={`查看原版 PDF 第 ${activeFigure.page} 页`}
							className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10"
						>
							<FileTextIcon className="size-3" />
							<span>查看原版 PDF 第 {activeFigure.page} 页</span>
						</button>
					)}

					<button
						type="button"
						data-testid="paper-figure-lock-toggle"
						aria-pressed={locked}
						onClick={onToggleLock}
						title={locked ? "取消锁图（恢复自动切换新图）" : "锁定当前图表（新回合不抢切）"}
						className={cn(
							"inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors",
							locked
								? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
								: "text-muted-foreground hover:bg-muted hover:text-foreground",
						)}
					>
						{locked ? <LockIcon className="size-3" /> : <UnlockIcon className="size-3" />}
						<span>{locked ? "已锁图" : "锁图"}</span>
					</button>

					<button
						type="button"
						data-testid="paper-figure-expand-toggle"
						aria-pressed={fullPane}
						onClick={onToggleFullPane}
						title={fullPane ? "还原分屏" : "占满论文阅读区"}
						aria-label={fullPane ? "还原分屏" : "占满论文阅读区"}
						className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
					>
						{fullPane ? <Minimize2Icon className="size-3.5" /> : <Maximize2Icon className="size-3.5" />}
					</button>

					<button
						type="button"
						data-testid="paper-figure-collapse-toggle"
						onClick={onCollapse}
						title="收起图表对照台"
						aria-label="收起图表对照台"
						className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
					>
						<ChevronUpIcon className="size-3.5" />
					</button>
				</div>
			</div>

			{editingStageFigure && onEditFigure && activeFigure.path && (
				<div className="shrink-0 border-b border-border/50 bg-background/95 px-3 pb-2">
					<PaperFigureEditForm
						key={activeFigure.path}
						figurePath={activeFigure.path}
						initialLabel={activeFigure.label ?? ""}
						initialSummary={activeFigure.summary ?? ""}
						initialDecorative={activeFigure.category === "decorative"}
						testIdPrefix="paper-figure-stage-edit"
						onSave={onEditFigure}
						onCancel={() => setEditingStageFigure(false)}
					/>
				</div>
			)}

			{queuedNotice && (
				<div
					data-testid="paper-figure-queued-notice"
					role="status"
					className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-500/20 bg-amber-500/10 px-3 py-1 text-[11px] text-amber-700 dark:text-amber-300"
				>
					<span>{queuedNotice}</span>
					<button
						type="button"
						onClick={onDismissNotice}
						className="rounded px-1.5 py-0.5 font-medium hover:bg-amber-500/15"
					>
						知道了
					</button>
				</div>
			)}

			<div
				ref={viewportRef}
				data-testid="paper-figure-viewport"
				onWheel={handleWheel}
				onPointerDown={handlePointerDown}
				className="relative min-h-0 flex-1 cursor-grab overflow-hidden bg-background/40 active:cursor-grabbing"
			>
				<div
					data-testid="paper-figure-canvas"
					style={{
						transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`,
						transformOrigin: "0 0",
					}}
					className="absolute top-0 left-0"
				>
					<StageCanvasImage figure={activeFigure} onDimensions={handleDimensions} />
				</div>
			</div>

			<div className="shrink-0 border-t border-border/50 bg-background/85 px-3 py-1.5 text-xs text-muted-foreground">
				<p data-testid="paper-figure-stage-caption" className="line-clamp-2 leading-relaxed">
					{activeFigure.caption}
				</p>
			</div>

			{queue.length > 1 && (
				<div
					data-testid="paper-figure-strip"
					role="tablist"
					aria-label="多子图切换条"
					className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-t border-border/50 bg-background/95 px-3 py-1.5"
				>
					{queue.map((fig, idx) => {
						const active = fig.id === activeFigure.id;
						return (
							<button
								key={fig.id}
								type="button"
								role="tab"
								data-testid="paper-figure-strip-item"
								data-figure-id={fig.id}
								aria-selected={active}
								onClick={() => onSelectFigure(fig.id)}
								className={cn(
									"flex shrink-0 items-center gap-1.5 rounded-md border px-1.5 py-1 text-left transition-colors",
									active
										? "border-primary bg-primary/10 text-foreground"
										: "border-border/60 bg-muted/30 text-muted-foreground hover:bg-muted hover:text-foreground",
								)}
							>
								<StageThumbnail figure={fig} />
								<span className="max-w-[9rem] truncate text-[11px] font-medium">
									{fig.label || `图 ${idx + 1}`}
								</span>
							</button>
						);
					})}
				</div>
			)}
		</section>
	);
}

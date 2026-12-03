"use client";

import { useMemo, useState } from "react";
import {
	ChevronDownIcon,
	ChevronRightIcon,
	FileTextIcon,
	ImagesIcon,
	PanelLeftCloseIcon,
	PanelTopOpenIcon,
	PencilIcon,
	RefreshCwIcon,
	RotateCcwIcon,
	XIcon,
} from "lucide-react";
import { PaperFigureEditForm, type PaperFigurePatchPayload } from "@/components/paper-figure-edit-form";
import {
	getFigureStatusBadge,
	type PaperDocumentFigure,
	type PaperDocumentPayload,
} from "@/components/paper-workbench-context";
import type { BilingualDisplayMode, BilingualLayoutMode } from "@/components/paper-structured-reader";
import { comparePaperFigures, normalizeFigureRelativePath } from "@/src/core";
import { cn } from "@/lib/utils";

export type PaperReaderViewMode = "structured" | "dual" | "pdf";

interface PaperReaderToolbarProps {
	document: PaperDocumentPayload | null;
	viewMode: PaperReaderViewMode;
	onChangeViewMode: (mode: PaperReaderViewMode) => void;
	isNarrow?: boolean;
	displayMode: BilingualDisplayMode;
	onChangeDisplayMode: (mode: BilingualDisplayMode) => void;
	bilingual: boolean;
	bilingualLayout?: BilingualLayoutMode;
	onChangeBilingualLayout?: (layout: BilingualLayoutMode) => void;
	dualScrollSync?: boolean;
	onToggleDualScrollSync?: () => void;
	onCollapseLeft?: () => void;
	stageCollapsed?: boolean;
	hasStageFigures?: boolean;
	hasUnreadNewFigure?: boolean;
	onReopenStage?: () => void;
	onPinCatalogFigure?: (fig: PaperDocumentFigure) => void;
	onViewPdfPage?: (page: number) => void;
	onRecalibrateAll?: () => void;
	onRecalibratePage?: (page: number) => void;
	recalibrating?: boolean;
	calibrationError?: string | null;
	onEditFigure?: (patch: PaperFigurePatchPayload) => Promise<void>;
}

export function PaperReaderToolbar({
	document,
	viewMode,
	onChangeViewMode,
	isNarrow = false,
	displayMode,
	onChangeDisplayMode,
	bilingual,
	bilingualLayout = "side-by-side",
	onChangeBilingualLayout,
	dualScrollSync = true,
	onToggleDualScrollSync,
	onCollapseLeft,
	stageCollapsed,
	hasStageFigures,
	hasUnreadNewFigure,
	onReopenStage,
	onPinCatalogFigure,
	onViewPdfPage,
	onRecalibrateAll,
	onRecalibratePage,
	recalibrating,
	calibrationError,
	onEditFigure,
}: PaperReaderToolbarProps) {
	const [catalogOpen, setCatalogOpen] = useState(false);
	const [ignoredOpen, setIgnoredOpen] = useState(false);
	const [editingFigureId, setEditingFigureId] = useState<string | null>(null);

	const { figureGroups, totalFigures, ignoredFigures } = useMemo(() => {
		const rawGroups = document?.figures ?? [];
		const ignoredMap = new Map<string, PaperDocumentFigure>();
		for (const item of document?.ignoredFigures ?? []) {
			ignoredMap.set(normalizeFigureRelativePath(item.path), item);
		}
		const groups = rawGroups
			.map((group) => {
				const visible: PaperDocumentFigure[] = [];
				for (const item of group.items) {
					if (item.category === "decorative") {
						ignoredMap.set(normalizeFigureRelativePath(item.path), item);
					} else {
						visible.push(item);
					}
				}
				visible.sort((a, b) => comparePaperFigures(a, b));
				return { page: group.page, items: visible };
			})
			.filter((group) => group.items.length > 0);
		const total = groups.reduce((sum, g) => sum + g.items.length, 0);
		return {
			figureGroups: groups,
			totalFigures: total,
			ignoredFigures: Array.from(ignoredMap.values()),
		};
	}, [document?.figures, document?.ignoredFigures]);

	const hasAnyCatalogFigures = totalFigures > 0 || ignoredFigures.length > 0;
	const hasPdf = Boolean(document?.hasPdf);
	const calibration = document?.figureCalibration;
	const showCalibrationProgress = calibration?.status === "running" && calibration.totalPages > 0;

	return (
		<div className="relative shrink-0">
			<header
				data-testid="paper-reader-toolbar"
				className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-background/95 px-4 py-2"
			>
				<div className="flex min-w-0 items-center gap-2">
					<span className="truncate text-xs font-medium text-muted-foreground">
						{document ? `${document.title} · ${document.pageCount} 页` : "论文阅读区"}
					</span>
				</div>

				<div className="flex shrink-0 items-center gap-2">
					{stageCollapsed && hasStageFigures && onReopenStage && (
						<button
							type="button"
							data-testid="paper-figure-reopen-button"
							data-has-unread={hasUnreadNewFigure ? "true" : "false"}
							onClick={onReopenStage}
							title={hasUnreadNewFigure ? "展开图表对照台（有新图）" : "展开图表对照台"}
							className={cn(
								"inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors",
								hasUnreadNewFigure
									? "border-primary/60 bg-primary/10 text-primary hover:bg-primary/15"
									: "border-border/70 bg-muted/40 text-foreground hover:bg-muted",
							)}
						>
							<PanelTopOpenIcon className="size-3" />
							<span>图表对照台</span>
							{hasUnreadNewFigure && (
								<span
									data-testid="paper-figure-unread-badge"
									className="ml-0.5 inline-flex items-center rounded-full bg-primary px-1.5 py-0.2 text-[9px] font-semibold leading-tight text-primary-foreground"
								>
									新图
								</span>
							)}
						</button>
					)}

					{showCalibrationProgress && calibration && (
						<span
							data-testid="paper-figure-calibration-progress"
							title="后台正在逐页视觉校准图表索引"
							className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
						>
							校准中 {calibration.completedPages}/{calibration.totalPages}
						</span>
					)}

					{hasAnyCatalogFigures && (
						<button
							type="button"
							data-testid="paper-all-figures-button"
							aria-expanded={catalogOpen}
							onClick={() => setCatalogOpen((prev) => !prev)}
							className={cn(
								"inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors",
								catalogOpen
									? "border-primary/50 bg-primary/10 text-primary"
									: "border-border/70 bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground",
							)}
						>
							<ImagesIcon className="size-3" />
							<span>全部图表 ({totalFigures})</span>
						</button>
					)}

					{hasPdf && (
						<div
							data-testid="paper-view-mode-toggle"
							role="group"
							aria-label="论文视图切换"
							className="inline-flex items-center rounded-lg border border-border/70 bg-muted/40 p-0.5 text-xs"
						>
							{(
								[
									{ mode: "structured", label: "精排正文", testId: "paper-view-structured" },
									...(!isNarrow ? [{ mode: "dual" as const, label: "双源对照", testId: "paper-view-dual" }] : []),
									{ mode: "pdf", label: "原版 PDF", testId: "paper-view-pdf" },
								] satisfies ReadonlyArray<{ mode: PaperReaderViewMode; label: string; testId: string }>
							).map((item) => {
								const active = viewMode === item.mode;
								return (
									<button
										key={item.mode}
										type="button"
										data-testid={item.testId}
										data-view-mode={item.mode}
										aria-pressed={active}
										onClick={() => onChangeViewMode(item.mode)}
										className={cn(
											"rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
											active
												? "bg-background text-foreground shadow-xs"
												: "text-muted-foreground hover:text-foreground",
										)}
									>
										{item.label}
									</button>
								);
							})}
						</div>
					)}

					{(viewMode === "structured" || viewMode === "dual") && bilingual && (
						<>
							<div
								data-testid="paper-bilingual-mode-toggle"
								role="group"
								aria-label="双语显示模式"
								className="inline-flex items-center rounded-lg border border-border/70 bg-muted/40 p-0.5 text-xs"
							>
								{(
									[
										{ mode: "bilingual", label: "双语", testId: "paper-mode-bilingual" },
										{ mode: "original", label: "仅原文", testId: "paper-mode-original" },
										{ mode: "translation", label: "仅译文", testId: "paper-mode-translation" },
									] as const
								).map((item) => {
									const active = displayMode === item.mode;
									return (
										<button
											key={item.mode}
											type="button"
											data-testid={item.testId}
											data-mode={item.mode}
											aria-pressed={active}
											onClick={() => onChangeDisplayMode(item.mode)}
											className={cn(
												"rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
												active
													? "bg-background text-foreground shadow-xs"
													: "text-muted-foreground hover:text-foreground",
											)}
										>
											{item.label}
										</button>
									);
								})}
							</div>
							{viewMode === "structured" && displayMode === "bilingual" && onChangeBilingualLayout && (
								<div
									data-testid="paper-bilingual-layout-toggle"
									role="group"
									aria-label="双语排版方向"
									className="inline-flex items-center rounded-lg border border-border/70 bg-muted/40 p-0.5 text-xs"
								>
									{(
										[
											{ mode: "side-by-side", label: "左右", testId: "paper-layout-side-by-side" },
											{ mode: "stacked", label: "上下", testId: "paper-layout-stacked" },
										] as const
									).map((item) => {
										const active = bilingualLayout === item.mode;
										return (
											<button
												key={item.mode}
												type="button"
												data-testid={item.testId}
												data-layout-mode={item.mode}
												aria-pressed={active}
												onClick={() => onChangeBilingualLayout(item.mode)}
												className={cn(
													"rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
													active
														? "bg-background text-foreground shadow-xs"
														: "text-muted-foreground hover:text-foreground",
												)}
											>
												{item.label}
											</button>
										);
									})}
								</div>
							)}
						</>
					)}

					{viewMode === "dual" && onToggleDualScrollSync && (
						<button
							type="button"
							data-testid="paper-dual-scroll-sync-toggle"
							aria-pressed={dualScrollSync}
							onClick={onToggleDualScrollSync}
							title={dualScrollSync ? "已开启双源同步滚动（点击关闭）" : "已关闭双源同步滚动（点击开启）"}
							className={cn(
								"inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors",
								dualScrollSync
									? "border-primary/50 bg-primary/10 text-primary hover:bg-primary/15"
									: "border-border/70 bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground",
							)}
						>
							<span>同步滚动</span>
						</button>
					)}

					{onCollapseLeft && (
						<button
							type="button"
							data-testid="paper-workbench-collapse-left"
							onClick={onCollapseLeft}
							title="收起论文阅读区"
							aria-label="收起论文阅读区"
							className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
						>
							<PanelLeftCloseIcon className="size-4" />
						</button>
					)}
				</div>
			</header>

			{catalogOpen && hasAnyCatalogFigures && (
				<div
					data-testid="paper-all-figures-catalog"
					aria-label="全部图表索引"
					className="absolute top-11 right-3 left-3 z-30 max-h-[65vh] overflow-y-auto rounded-lg border border-border bg-background/98 p-3 shadow-lg backdrop-blur-xs"
				>
					<div className="mb-2.5 flex items-center justify-between gap-2 border-b border-border/50 pb-2">
						<span className="text-xs font-semibold text-foreground">全部图表 ({totalFigures})</span>
						<div className="flex items-center gap-1.5">
							{onRecalibrateAll && (
								<button
									type="button"
									data-testid="paper-recalibrate-all-button"
									disabled={Boolean(recalibrating || calibration?.status === "running")}
									onClick={() => onRecalibrateAll()}
									className="inline-flex items-center gap-1 rounded border border-border/70 bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
								>
									<RefreshCwIcon
										className={cn(
											"size-3",
											(recalibrating || calibration?.status === "running") && "animate-spin",
										)}
									/>
									<span>
										{recalibrating || calibration?.status === "running" ? "校准中…" : "重新校准整篇"}
									</span>
								</button>
							)}
							<button
								type="button"
								aria-label="关闭全部图表索引"
								onClick={() => setCatalogOpen(false)}
								className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
							>
								<XIcon className="size-3.5" />
							</button>
						</div>
					</div>

					{calibrationError && (
						<div
							data-testid="paper-calibration-error"
							role="alert"
							className="mb-2.5 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
						>
							{calibrationError}
						</div>
					)}

					<div className="space-y-3">
						{figureGroups.map((group) => (
							<div key={group.page} data-testid="paper-catalog-page-group" data-page={group.page}>
								<div className="mb-1.5 flex items-center justify-between gap-2">
									<span className="text-[11px] font-medium text-muted-foreground">
										第 {group.page} 页
									</span>
									{onRecalibratePage && (
										<button
											type="button"
											data-testid="paper-recalibrate-page-button"
											data-page={group.page}
											disabled={Boolean(recalibrating || calibration?.status === "running")}
											onClick={() => onRecalibratePage(group.page)}
											className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
										>
											<RefreshCwIcon className="size-2.5" />
											<span>重校此页</span>
										</button>
									)}
								</div>
								<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
									{group.items.map((fig) => {
										const badge = getFigureStatusBadge(fig);
										const isEditing = editingFigureId === fig.id;
										return (
											<div
												key={fig.id}
												className="flex flex-col gap-1.5 rounded-md border border-border/60 bg-muted/20 p-2 transition-colors hover:border-primary/50 hover:bg-muted/40"
											>
												<button
													type="button"
													data-testid="paper-catalog-figure-item"
													data-figure-id={fig.id}
													onClick={() => {
														onPinCatalogFigure?.(fig);
														setCatalogOpen(false);
													}}
													className="flex items-start gap-2.5 text-left"
												>
													{/* eslint-disable-next-line @next/next/no-img-element */}
													<img
														src={fig.assetUrl}
														alt={fig.label || fig.caption}
														className="h-12 w-14 shrink-0 rounded border border-border/40 bg-background object-cover"
														draggable={false}
													/>
													<div className="min-w-0 flex-1">
														<div className="flex items-center justify-between gap-1.5">
															<span className="truncate text-xs font-medium text-foreground">
																{fig.label || `p.${fig.page}`}
															</span>
															<span
																data-testid="paper-catalog-figure-status"
																className={cn(
																	"shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium leading-none",
																	badge.className,
																)}
															>
																{badge.text}
															</span>
														</div>
														<p className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-muted-foreground">
															{fig.summary || fig.caption}
														</p>
													</div>
												</button>

												{(onEditFigure || (hasPdf && onViewPdfPage)) && (
													<div className="flex items-center justify-end gap-2 border-t border-border/40 pt-1">
														{onEditFigure && (
															<button
																type="button"
																data-testid="paper-catalog-edit-figure-button"
																data-figure-id={fig.id}
																onClick={() =>
																	setEditingFigureId((prev) => (prev === fig.id ? null : fig.id))
																}
																className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
															>
																<PencilIcon className="size-3" />
																<span>编辑编号</span>
															</button>
														)}
														{hasPdf && onViewPdfPage && (
															<button
																type="button"
																data-testid="paper-catalog-view-pdf-page"
																data-page={fig.page}
																onClick={() => {
																	onViewPdfPage(fig.page);
																	setCatalogOpen(false);
																}}
																className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/10"
															>
																<FileTextIcon className="size-3" />
																<span>查看原版 PDF 第 {fig.page} 页</span>
															</button>
														)}
													</div>
												)}

												{isEditing && onEditFigure && (
													<PaperFigureEditForm
														figurePath={fig.path}
														initialLabel={fig.label ?? ""}
														initialSummary={fig.summary ?? ""}
														initialDecorative={fig.category === "decorative"}
														testIdPrefix="paper-figure-edit"
														onSave={onEditFigure}
														onCancel={() => setEditingFigureId(null)}
													/>
												)}
											</div>
										);
									})}
								</div>
							</div>
						))}
					</div>

					{ignoredFigures.length > 0 && (
						<div className="mt-3 border-t border-border/50 pt-2.5">
							<button
								type="button"
								data-testid="paper-catalog-ignored-toggle"
								aria-expanded={ignoredOpen}
								onClick={() => setIgnoredOpen((prev) => !prev)}
								className="inline-flex items-center gap-1.5 rounded px-1.5 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
							>
								{ignoredOpen ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
								<span>已忽略装饰图 ({ignoredFigures.length})</span>
							</button>

							{ignoredOpen && (
								<div
									data-testid="paper-catalog-ignored-list"
									className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2"
								>
									{ignoredFigures.map((fig) => (
										<div
											key={fig.id}
											className="flex flex-col gap-1.5 rounded-md border border-border/50 bg-muted/15 p-2 opacity-85 transition-opacity hover:opacity-100"
										>
											<button
												type="button"
												data-testid="paper-catalog-ignored-item"
												onClick={() => {
													onPinCatalogFigure?.(fig);
													setCatalogOpen(false);
												}}
												className="flex items-start gap-2 text-left"
											>
												{/* eslint-disable-next-line @next/next/no-img-element */}
												<img
													src={fig.assetUrl}
													alt={fig.label || fig.caption}
													className="h-10 w-12 shrink-0 rounded border border-border/40 bg-background object-cover"
													draggable={false}
												/>
												<div className="min-w-0 flex-1">
													<div className="truncate text-[11px] font-medium text-muted-foreground">
														{fig.label || fig.path.split(/[\\/]/).pop() || `p.${fig.page}`} · 第 {fig.page} 页
													</div>
													<p className="mt-0.5 line-clamp-1 text-[10px] text-muted-foreground/80">
														{fig.summary || fig.caption}
													</p>
												</div>
											</button>
											{onEditFigure && (
												<div className="flex justify-end border-t border-border/40 pt-1">
													<button
														type="button"
														data-testid="paper-catalog-restore-figure-button"
														data-figure-id={fig.id}
														onClick={() => void onEditFigure({ path: fig.path, decorative: false })}
														className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-primary hover:bg-primary/10"
													>
														<RotateCcwIcon className="size-2.5" />
														<span>恢复为正文图表</span>
													</button>
												</div>
											)}
										</div>
									))}
								</div>
							)}
						</div>
					)}
				</div>
			)}
		</div>
	);
}

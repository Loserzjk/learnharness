"use client";

import { useState } from "react";
import { FileTextIcon, ImagesIcon, PanelLeftCloseIcon, PanelTopOpenIcon, XIcon } from "lucide-react";
import type { PaperDocumentFigure, PaperDocumentPayload } from "@/components/paper-workbench-context";
import type { BilingualDisplayMode } from "@/components/paper-structured-reader";
import { cn } from "@/lib/utils";

export type PaperReaderViewMode = "structured" | "pdf";

interface PaperReaderToolbarProps {
	document: PaperDocumentPayload | null;
	viewMode: PaperReaderViewMode;
	onChangeViewMode: (mode: PaperReaderViewMode) => void;
	displayMode: BilingualDisplayMode;
	onChangeDisplayMode: (mode: BilingualDisplayMode) => void;
	bilingual: boolean;
	onCollapseLeft?: () => void;
	stageCollapsed?: boolean;
	hasStageFigures?: boolean;
	onReopenStage?: () => void;
	onPinCatalogFigure?: (fig: PaperDocumentFigure) => void;
	onViewPdfPage?: (page: number) => void;
}

export function PaperReaderToolbar({
	document,
	viewMode,
	onChangeViewMode,
	displayMode,
	onChangeDisplayMode,
	bilingual,
	onCollapseLeft,
	stageCollapsed,
	hasStageFigures,
	onReopenStage,
	onPinCatalogFigure,
	onViewPdfPage,
}: PaperReaderToolbarProps) {
	const [catalogOpen, setCatalogOpen] = useState(false);

	const figureGroups = document?.figures ?? [];
	const totalFigures = figureGroups.reduce((sum, g) => sum + g.items.length, 0);
	const hasPdf = Boolean(document?.hasPdf);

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
							onClick={onReopenStage}
							title="展开图表对照台"
							className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted"
						>
							<PanelTopOpenIcon className="size-3" />
							<span>图表对照台</span>
						</button>
					)}

					{totalFigures > 0 && (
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
									{ mode: "pdf", label: "原版 PDF", testId: "paper-view-pdf" },
								] as const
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

					{viewMode === "structured" && bilingual && (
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

			{catalogOpen && totalFigures > 0 && (
				<div
					data-testid="paper-all-figures-catalog"
					aria-label="全部图表索引"
					className="absolute top-11 right-3 left-3 z-30 max-h-[65vh] overflow-y-auto rounded-lg border border-border bg-background/98 p-3 shadow-lg backdrop-blur-xs"
				>
					<div className="mb-2.5 flex items-center justify-between border-b border-border/50 pb-2">
						<span className="text-xs font-semibold text-foreground">全部图表 ({totalFigures})</span>
						<button
							type="button"
							aria-label="关闭全部图表索引"
							onClick={() => setCatalogOpen(false)}
							className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
						>
							<XIcon className="size-3.5" />
						</button>
					</div>

					<div className="space-y-3">
						{figureGroups.map((group) => (
							<div key={group.page} data-testid="paper-catalog-page-group" data-page={group.page}>
								<div className="mb-1.5 text-[11px] font-medium text-muted-foreground">
									第 {group.page} 页
								</div>
								<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
									{group.items.map((fig) => (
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
													<div className="text-xs font-medium text-foreground">
														{fig.label || `p.${fig.page}`}
													</div>
													<p className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-muted-foreground">
														{fig.caption}
													</p>
												</div>
											</button>

											{hasPdf && onViewPdfPage && (
												<div className="flex justify-end border-t border-border/40 pt-1">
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
												</div>
											)}
										</div>
									))}
								</div>
							</div>
						))}
					</div>
				</div>
			)}
		</div>
	);
}

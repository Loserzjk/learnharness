"use client";

import { useMemo, useState, type RefObject } from "react";
import { ImagesIcon, PanelLeftCloseIcon, PanelTopOpenIcon, XIcon } from "lucide-react";
import { ToolContentResponse } from "@/components/ai-elements/message";
import { cn } from "@/lib/utils";
import type {
	PaperDocumentFigure,
	PaperDocumentPayload,
	PaperWorkbenchParagraph,
} from "@/components/paper-workbench-context";

export type BilingualDisplayMode = "bilingual" | "original" | "translation";

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;

export interface TranslationErrorEntry {
	message: string;
	retryIds: string[];
}

interface StructuredBilingualReaderProps {
	document: PaperDocumentPayload | null;
	loading: boolean;
	error: string | null;
	onRetry: () => void;
	translations: Record<string, string>;
	bilingual: boolean;
	activeRange: { start: number; end: number } | null;
	pulsingRange: { start: number; end: number } | null;
	scrollContainerRef: RefObject<HTMLDivElement | null>;
	onCollapseLeft?: () => void;
	stageCollapsed?: boolean;
	hasStageFigures?: boolean;
	onReopenStage?: () => void;
	onPinCatalogFigure?: (fig: PaperDocumentFigure) => void;
	translatingIds?: ReadonlySet<string>;
	translationErrors?: Record<string, TranslationErrorEntry>;
	onTranslateParagraph?: (paragraphId: string) => void;
	onTranslateSection?: (sectionId: string, paragraphIds: string[]) => void;
	onRetryTranslation?: (targetKey: string, paragraphIds: string[]) => void;
}

function isInRange(index: number, range: { start: number; end: number } | null): boolean {
	if (!range) return false;
	return index >= range.start && index <= range.end;
}

function ParagraphBlock({
	paragraph,
	translation,
	bilingual,
	displayMode,
	isActive,
	isPulsing,
	isTranslating,
	sectionUntranslatedIds,
	isSectionTranslating,
	translationError,
	errorKey,
	onTranslateParagraph,
	onTranslateSection,
	onRetryTranslation,
}: {
	paragraph: PaperWorkbenchParagraph;
	translation?: string;
	bilingual: boolean;
	displayMode: BilingualDisplayMode;
	isActive: boolean;
	isPulsing: boolean;
	isTranslating: boolean;
	sectionUntranslatedIds: string[];
	isSectionTranslating: boolean;
	translationError?: TranslationErrorEntry;
	errorKey: string;
	onTranslateParagraph?: (paragraphId: string) => void;
	onTranslateSection?: (sectionId: string, paragraphIds: string[]) => void;
	onRetryTranslation?: (targetKey: string, paragraphIds: string[]) => void;
}) {
	const headingMatch = HEADING_RE.exec(paragraph.text.trim());
	const isHeading = Boolean(headingMatch);
	const headingDepth = headingMatch ? headingMatch[1]!.length : 0;

	const showOriginal = !bilingual || displayMode !== "translation" || !translation || isHeading;
	const showTranslation = bilingual && displayMode !== "original" && Boolean(translation);
	const canTranslateParagraph = bilingual && !isHeading && !translation && Boolean(onTranslateParagraph);
	const canTranslateSection =
		bilingual && isHeading && Boolean(paragraph.sectionId) && sectionUntranslatedIds.length > 0 && Boolean(onTranslateSection);

	return (
		<article
			id={`paper-p-${paragraph.id}`}
			data-paper-paragraph-id={paragraph.id}
			data-paper-paragraph-index={paragraph.index}
			data-paper-page={paragraph.page}
			data-paper-active={isActive ? "true" : undefined}
			data-paper-pulse={isPulsing ? "true" : undefined}
			className={cn(
				"group relative rounded-md px-3 py-1.5 transition-colors duration-300",
				isHeading ? "pt-5 pb-1" : "my-1",
				isActive && "border-l-2 border-primary/55 bg-primary/[0.04]",
				isPulsing && "bg-primary/10 ring-1 ring-primary/35",
			)}
		>
			<div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground/70 select-none">
				<span>
					¶{paragraph.index} · p. {paragraph.page}
				</span>

				<div className="flex items-center gap-1.5">
					{canTranslateParagraph && (
						<button
							type="button"
							data-testid={`paper-translate-paragraph-${paragraph.id}`}
							disabled={isTranslating}
							onClick={() => onTranslateParagraph?.(paragraph.id)}
							className={cn(
								"rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors",
								isTranslating
									? "cursor-wait text-muted-foreground/70"
									: "text-muted-foreground hover:bg-muted hover:text-foreground",
							)}
						>
							{isTranslating ? "翻译中…" : "译此段"}
						</button>
					)}

					{canTranslateSection && paragraph.sectionId && (
						<button
							type="button"
							data-testid={`paper-translate-section-${paragraph.sectionId}`}
							disabled={isSectionTranslating}
							onClick={() => onTranslateSection?.(paragraph.sectionId!, sectionUntranslatedIds)}
							className={cn(
								"rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors",
								isSectionTranslating
									? "cursor-wait text-muted-foreground/70"
									: "text-muted-foreground hover:bg-muted hover:text-foreground",
							)}
						>
							{isSectionTranslating ? "翻译中…" : "译本节"}
						</button>
					)}
				</div>
			</div>

			{showOriginal && (
				<div
					data-paper-original-id={paragraph.id}
					className={cn(
						"lh-source-passage min-w-0 text-foreground",
						isHeading
							? headingDepth <= 1
								? "text-xl font-semibold tracking-tight leading-snug"
								: headingDepth === 2
									? "text-lg font-semibold tracking-tight leading-snug"
									: "text-base font-medium leading-snug"
							: "text-[0.96875rem] leading-[1.75]",
					)}
				>
					<ToolContentResponse>{paragraph.text}</ToolContentResponse>
				</div>
			)}

			{showTranslation && translation && (
				<div
					data-paper-translation-id={paragraph.id}
					className={cn(
						"lh-source-passage min-w-0",
						displayMode === "translation"
							? "text-[0.96875rem] leading-[1.75] text-foreground"
							: "mt-2 border-l-2 border-border/75 pl-3.5 text-[0.9375rem] leading-[1.7] text-muted-foreground",
					)}
				>
					<ToolContentResponse>{translation}</ToolContentResponse>
				</div>
			)}

			{translationError && (
				<div
					data-testid={`paper-translate-error-${errorKey}`}
					className="mt-2 flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-xs text-destructive"
				>
					<span className="min-w-0 truncate">{translationError.message}</span>
					{onRetryTranslation && (
						<button
							type="button"
							data-testid={`paper-translate-retry-${errorKey}`}
							onClick={() => onRetryTranslation(errorKey, translationError.retryIds)}
							className="shrink-0 rounded border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-muted"
						>
							重试
						</button>
					)}
				</div>
			)}
		</article>
	);
}

export function StructuredBilingualReader({
	document,
	loading,
	error,
	onRetry,
	translations,
	bilingual,
	activeRange,
	pulsingRange,
	scrollContainerRef,
	onCollapseLeft,
	stageCollapsed,
	hasStageFigures,
	onReopenStage,
	onPinCatalogFigure,
	translatingIds,
	translationErrors,
	onTranslateParagraph,
	onTranslateSection,
	onRetryTranslation,
}: StructuredBilingualReaderProps) {
	const [displayMode, setDisplayMode] = useState<BilingualDisplayMode>("bilingual");
	const [catalogOpen, setCatalogOpen] = useState(false);

	const figureGroups = document?.figures ?? [];
	const totalFigures = figureGroups.reduce((sum, g) => sum + g.items.length, 0);

	const untranslatedBySection = useMemo(() => {
		const map = new Map<string, string[]>();
		if (!document) return map;
		for (const p of document.paragraphs) {
			if (!p.sectionId) continue;
			if (HEADING_RE.test(p.text.trim())) continue;
			if (translations[p.id]) continue;
			const list = map.get(p.sectionId) ?? [];
			list.push(p.id);
			map.set(p.sectionId, list);
		}
		return map;
	}, [document, translations]);

	return (
		<div className="relative flex min-h-0 flex-1 flex-col bg-background">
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

					{bilingual && (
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
										onClick={() => setDisplayMode(item.mode)}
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
					className="absolute top-11 right-3 left-3 z-30 max-h-[65%] overflow-y-auto rounded-lg border border-border bg-background/98 p-3 shadow-lg backdrop-blur-xs"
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
										<button
											key={fig.id}
											type="button"
											data-testid="paper-catalog-figure-item"
											data-figure-id={fig.id}
											onClick={() => {
												onPinCatalogFigure?.(fig);
												setCatalogOpen(false);
											}}
											className="flex items-start gap-2.5 rounded-md border border-border/60 bg-muted/20 p-2 text-left transition-colors hover:border-primary/50 hover:bg-muted/50"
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
									))}
								</div>
							</div>
						))}
					</div>
				</div>
			)}

			<div
				ref={scrollContainerRef}
				data-testid="paper-structured-reader"
				className="min-h-0 flex-1 overflow-y-auto px-5 py-6"
			>
				{loading && !document && (
					<div className="mx-auto max-w-[68ch] py-12 text-center text-sm text-muted-foreground">
						正在加载论文全文…
					</div>
				)}

				{error && !document && (
					<div className="mx-auto max-w-[68ch] rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
						<p>{error}</p>
						<button
							type="button"
							onClick={onRetry}
							className="mt-2 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted"
						>
							重试
						</button>
					</div>
				)}

				{document && (
					<div className="mx-auto max-w-[68ch] space-y-1">
						{document.paragraphs.map((paragraph) => {
							const isHeading = HEADING_RE.test(paragraph.text.trim());
							const sectionUntranslatedIds =
								isHeading && paragraph.sectionId ? untranslatedBySection.get(paragraph.sectionId) ?? [] : [];
							const isTranslating = Boolean(translatingIds?.has(paragraph.id));
							const isSectionTranslating =
								sectionUntranslatedIds.length > 0 &&
								sectionUntranslatedIds.some((id) => Boolean(translatingIds?.has(id)));
							const errorKey = isHeading && paragraph.sectionId ? paragraph.sectionId : paragraph.id;

							return (
								<ParagraphBlock
									key={paragraph.id}
									paragraph={paragraph}
									translation={translations[paragraph.id]}
									bilingual={bilingual}
									displayMode={displayMode}
									isActive={isInRange(paragraph.index, activeRange)}
									isPulsing={isInRange(paragraph.index, pulsingRange)}
									isTranslating={isTranslating}
									sectionUntranslatedIds={sectionUntranslatedIds}
									isSectionTranslating={isSectionTranslating}
									translationError={translationErrors?.[errorKey]}
									errorKey={errorKey}
									onTranslateParagraph={onTranslateParagraph}
									onTranslateSection={onTranslateSection}
									onRetryTranslation={onRetryTranslation}
								/>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}
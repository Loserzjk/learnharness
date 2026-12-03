"use client";

import { useEffect, useMemo, useState, type RefObject } from "react";
import { Maximize2Icon } from "lucide-react";
import { ToolContentResponse } from "@/components/ai-elements/message";
import { cn } from "@/lib/utils";
import { normalizeFigureRelativePath } from "@/src/core";
import {
	getFigureStatusBadge,
	type PaperDocumentFigure,
	type PaperDocumentPayload,
	type PaperParagraphTurnAnchor,
	type PaperWorkbenchParagraph,
} from "@/components/paper-workbench-context";

export type BilingualDisplayMode = "bilingual" | "original" | "translation";
export type BilingualLayoutMode = "side-by-side" | "stacked";
export const BILINGUAL_SIDE_BY_SIDE_MIN_WIDTH = 560;

const HEADING_RE = /^(?:<a\b[^>]*>\s*<\/a>\s*)*(#{1,6})\s+(.+?)\s*$/i;
const MARKDOWN_IMAGE_REF_RE = /!\[([^\]]*)\]\(([^)\s]+)\)|<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*\/?>/gi;
const UNSAFE_OR_REMOTE_REF_RE = /^(?:https?:|data:|blob:|javascript:|\/\/)/i;

interface IndexedFigureEntry {
	figure: PaperDocumentFigure;
	decorative: boolean;
}

function buildFigurePathIndex(document: PaperDocumentPayload | null): Map<string, IndexedFigureEntry> {
	const map = new Map<string, IndexedFigureEntry>();
	if (!document) return map;
	for (const group of document.figures ?? []) {
		for (const item of group.items) {
			const norm = normalizeFigureRelativePath(item.path);
			if (!norm) continue;
			map.set(norm, {
				figure: item,
				decorative: item.category === "decorative",
			});
		}
	}
	for (const item of document.ignoredFigures ?? []) {
		const norm = normalizeFigureRelativePath(item.path);
		if (!norm) continue;
		map.set(norm, {
			figure: item,
			decorative: true,
		});
	}
	return map;
}

function resolveAuthorizedFigureEntry(
	rawRef: string,
	figureIndex: Map<string, IndexedFigureEntry>,
): IndexedFigureEntry | null {
	const trimmed = rawRef.trim();
	if (!trimmed || UNSAFE_OR_REMOTE_REF_RE.test(trimmed)) return null;
	const slashNormalized = trimmed.replace(/\\/g, "/");
	if (slashNormalized.startsWith("/") || /^[a-zA-Z]:\//.test(slashNormalized)) return null;
	if (slashNormalized.split("/").includes("..")) return null;

	const norm = normalizeFigureRelativePath(trimmed);
	if (!norm) return null;

	const direct = figureIndex.get(norm);
	if (direct && direct.figure.assetUrl) return direct;
	if (!norm.startsWith("images/")) {
		const withImages = figureIndex.get(`images/${norm}`);
		if (withImages && withImages.figure.assetUrl) return withImages;
	}
	return null;
}

function extractParagraphFigureMatches(
	text: string,
	figureIndex: Map<string, IndexedFigureEntry>,
): {
	proseText: string;
	visibleFigures: PaperDocumentFigure[];
	hideAsDecorative: boolean;
} {
	if (figureIndex.size === 0) {
		return { proseText: text, visibleFigures: [], hideAsDecorative: false };
	}

	const matchedEntries: IndexedFigureEntry[] = [];
	const seenIds = new Set<string>();
	const visibleFigures: PaperDocumentFigure[] = [];

	const stripped = text.replace(MARKDOWN_IMAGE_REF_RE, (full, _alt, mdSrc, htmlSrc) => {
		const raw = (mdSrc ?? htmlSrc ?? "").trim();
		const entry = resolveAuthorizedFigureEntry(raw, figureIndex);
		if (!entry) {
			return full;
		}
		matchedEntries.push(entry);
		if (!entry.decorative && !seenIds.has(entry.figure.id)) {
			seenIds.add(entry.figure.id);
			visibleFigures.push(entry.figure);
		}
		return "";
	});

	const proseText = stripped.replace(/\n{3,}/g, "\n\n").trim();
	const hideAsDecorative =
		proseText.length === 0 &&
		matchedEntries.length > 0 &&
		matchedEntries.every((entry) => entry.decorative);

	return { proseText, visibleFigures, hideAsDecorative };
}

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
	displayMode: BilingualDisplayMode;
	bilingualLayout?: BilingualLayoutMode;
	forceStacked?: boolean;
	activeRange: { start: number; end: number } | null;
	pulsingRange: { start: number; end: number } | null;
	scrollContainerRef: RefObject<HTMLDivElement | null>;
	translatingIds?: ReadonlySet<string>;
	translationErrors?: Record<string, TranslationErrorEntry>;
	onTranslateParagraph?: (paragraphId: string) => void;
	onTranslateSection?: (sectionId: string, paragraphIds: string[]) => void;
	onRetryTranslation?: (targetKey: string, paragraphIds: string[]) => void;
	explainedTurns?: Record<string, PaperParagraphTurnAnchor>;
	onLocateExplanation?: (anchor: PaperParagraphTurnAnchor) => void;
	activeFigureId?: string | null;
	onPinFigure?: (fig: PaperDocumentFigure) => void;
	onLocatePdfParagraph?: (paragraph: PaperWorkbenchParagraph) => void;
	bodyClickLocatesPdf?: boolean;
}

function InlineFigureReferenceBar({
	figure,
	isActive,
	onPin,
}: {
	figure: PaperDocumentFigure;
	isActive: boolean;
	onPin?: (fig: PaperDocumentFigure) => void;
}) {
	const badge = getFigureStatusBadge(figure);
	const displayLabel =
		figure.label?.trim() ||
		(figure.status === "unverified" || !figure.status ? `未核验图表 · p.${figure.page}` : `p.${figure.page}`);
	const displaySummary = figure.summary?.trim() || figure.caption?.trim() || figure.path;

	return (
		<button
			type="button"
			data-testid="paper-inline-figure-bar"
			data-figure-id={figure.id}
			data-figure-path={figure.path}
			onClick={() => onPin?.(figure)}
			title={`${displayLabel} · 点击在图表对照台查看`}
			className={cn(
				"group/fig flex w-full cursor-pointer items-center gap-2.5 rounded-md border px-2.5 py-1.5 text-left transition-colors",
				isActive
					? "border-primary/50 bg-primary/[0.06]"
					: "border-border/70 bg-muted/25 hover:border-primary/45 hover:bg-muted/45",
			)}
		>
			{/* eslint-disable-next-line @next/next/no-img-element */}
			<img
				src={figure.assetUrl}
				alt={displayLabel}
				className="h-10 w-12 shrink-0 rounded border border-border/50 bg-background object-cover"
				draggable={false}
			/>
			<div className="min-w-0 flex-1">
				<div className="flex items-center gap-1.5">
					<span className="truncate font-mono text-xs font-semibold text-foreground">{displayLabel}</span>
					<span
						data-testid="paper-inline-figure-status"
						className={cn(
							"shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium leading-none",
							badge.className,
						)}
					>
						{badge.text}
					</span>
				</div>
				<p className="mt-0.5 truncate text-[11px] leading-snug text-muted-foreground">{displaySummary}</p>
			</div>
			<Maximize2Icon className="size-3.5 shrink-0 text-muted-foreground/60 transition-colors group-hover/fig:text-primary" />
		</button>
	);
}

function isInRange(index: number, range: { start: number; end: number } | null): boolean {
	if (!range) return false;
	return index >= range.start && index <= range.end;
}

function ParagraphBlock({
	paragraph,
	proseText,
	visibleFigures,
	translation,
	bilingual,
	displayMode,
	isSideBySide,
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
	explainedTurn,
	onLocateExplanation,
	activeFigureId,
	onPinFigure,
	onLocatePdfParagraph,
	bodyClickLocatesPdf = false,
}: {
	paragraph: PaperWorkbenchParagraph;
	proseText: string;
	visibleFigures: PaperDocumentFigure[];
	translation?: string;
	bilingual: boolean;
	displayMode: BilingualDisplayMode;
	isSideBySide: boolean;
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
	explainedTurn?: PaperParagraphTurnAnchor;
	onLocateExplanation?: (anchor: PaperParagraphTurnAnchor) => void;
	activeFigureId?: string | null;
	onPinFigure?: (fig: PaperDocumentFigure) => void;
	onLocatePdfParagraph?: (paragraph: PaperWorkbenchParagraph) => void;
	bodyClickLocatesPdf?: boolean;
}) {
	const headingMatch = HEADING_RE.exec(proseText.trim());
	const isHeading = Boolean(headingMatch);
	const headingDepth = headingMatch ? headingMatch[1]!.length : 0;
	const hasProse = proseText.length > 0;
	const hasFigures = visibleFigures.length > 0;

	const showOriginal = hasProse && (!bilingual || displayMode !== "translation" || !translation || isHeading);
	const showTranslation = bilingual && displayMode !== "original" && Boolean(translation);
	const canTranslateParagraph = hasProse && bilingual && !isHeading && !translation && Boolean(onTranslateParagraph);
	const canTranslateSection =
		bilingual && isHeading && Boolean(paragraph.sectionId) && sectionUntranslatedIds.length > 0 && Boolean(onTranslateSection);

	return (
		<article
			id={`paper-p-${paragraph.id}`}
			onClick={(event) => {
				if (!onLocatePdfParagraph || (!bodyClickLocatesPdf && !event.altKey)) return;
				const target = event.target as HTMLElement;
				if (target.closest('a, button, input, select, textarea, [role="button"], [contenteditable="true"], [data-testid="paper-inline-figure-bar"]')) return;
				if (!target.closest('[data-paper-original-id], [data-paper-translation-id]')) return;
				const selection = window.getSelection?.();
				if (selection && !selection.isCollapsed && selection.toString().trim()) return;
				onLocatePdfParagraph(paragraph);
			}}
			data-paper-paragraph-id={paragraph.id}
			data-paper-paragraph-index={paragraph.index}
			data-paper-page={paragraph.page}
			data-paper-active={isActive ? "true" : undefined}
			data-paper-pulse={isPulsing ? "true" : undefined}
			className={cn(
				"group relative rounded-md border-l-2 border-transparent px-3 py-1.5 transition-colors duration-300",
				isHeading ? "pt-5 pb-1" : "my-1",
				isActive && "border-primary/55 bg-primary/[0.04]",
				isPulsing && "bg-primary/10 ring-1 ring-primary/35",
			)}
		>
			<div data-paper-paragraph-meta="true" className="mb-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground/70 select-none">
				{onLocatePdfParagraph ? (
					<button
						type="button"
						data-testid={`paper-paragraph-pdf-jump-${paragraph.id}`}
						data-paragraph-pdf-jump="true"
						onClick={() => onLocatePdfParagraph(paragraph)}
						title={`在原版 PDF 第 ${paragraph.page} 页定位此段`}
						className="inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 transition-colors group-hover:bg-primary/10 group-hover:text-primary hover:bg-primary/15 hover:text-primary"
					>
						<span>
							¶{paragraph.index} · p. {paragraph.page}
						</span>
					</button>
				) : (
					<span>
						¶{paragraph.index} · p. {paragraph.page}
					</span>
				)}

				<div className="flex items-center gap-1.5">
					{onLocatePdfParagraph && (
						<button
							type="button"
							data-testid={`paper-paragraph-hover-locate-${paragraph.id}`}
							onClick={() => onLocatePdfParagraph(paragraph)}
							aria-label={`定位原版 PDF ¶${paragraph.index}`}
							className="rounded px-1.5 py-0.5 text-primary opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100"
						>
							定位原版
						</button>
					)}
					{!isHeading && explainedTurn && onLocateExplanation && (
						<button
							type="button"
							data-testid={`paper-view-explanation-${paragraph.id}`}
							onClick={() => onLocateExplanation(explainedTurn)}
							className="rounded px-1.5 py-0.5 text-[11px] font-medium text-primary/80 transition-colors hover:bg-primary/10 hover:text-primary"
							title="在精读对话区查看该段讲解"
						>
							查看讲解
						</button>
					)}
					{canTranslateParagraph && !isSideBySide && (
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

			{isSideBySide && !isHeading && hasProse ? (
				<div
					data-paper-bilingual-columns={paragraph.id}
					className="grid grid-cols-2 items-start gap-5"
				>
					<div className="min-w-0 overflow-x-auto">
						{showOriginal && (
							<div
								data-paper-original-id={paragraph.id}
								className="lh-source-passage min-w-0 text-[0.96875rem] leading-[1.75] text-foreground"
							>
								<ToolContentResponse>{proseText}</ToolContentResponse>
							</div>
						)}
					</div>
					<div className="min-w-0 overflow-x-auto border-l border-border/60 pl-4">
						{showTranslation && translation ? (
							<div
								data-paper-translation-id={paragraph.id}
								className="lh-source-passage min-w-0 text-[0.9375rem] leading-[1.7] text-muted-foreground"
							>
								<ToolContentResponse>{translation}</ToolContentResponse>
							</div>
						) : (
							<div
								data-paper-translation-placeholder={paragraph.id}
								className="flex min-h-[2.25rem] items-start justify-between gap-2 rounded-md border border-dashed border-border/50 bg-muted/20 px-2.5 py-1.5 text-xs text-muted-foreground/70"
							>
								<span className="select-none">尚未翻译</span>
								{canTranslateParagraph && (
									<button
										type="button"
										data-testid={`paper-translate-paragraph-${paragraph.id}`}
										disabled={isTranslating}
										onClick={() => onTranslateParagraph?.(paragraph.id)}
										className={cn(
											"shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors",
											isTranslating
												? "cursor-wait text-muted-foreground/70"
												: "text-muted-foreground hover:bg-muted hover:text-foreground",
										)}
									>
										{isTranslating ? "翻译中…" : "译此段"}
									</button>
								)}
							</div>
						)}
					</div>
				</div>
			) : (
				<>
					{showOriginal && (
						<div
							data-paper-original-id={paragraph.id}
							className={cn(
								"lh-source-passage min-w-0 overflow-x-auto text-foreground",
								isHeading
									? headingDepth <= 1
										? "text-xl font-semibold tracking-tight leading-snug"
										: headingDepth === 2
											? "text-lg font-semibold tracking-tight leading-snug"
											: "text-base font-medium leading-snug"
									: "text-[0.96875rem] leading-[1.75]",
							)}
						>
							<ToolContentResponse>{proseText}</ToolContentResponse>
						</div>
					)}
				</>
			)}

			{hasFigures && (
				<div className={cn("space-y-1.5", showOriginal && "mt-2")}>
					{visibleFigures.map((fig) => (
						<InlineFigureReferenceBar
							key={fig.id}
							figure={fig}
							isActive={activeFigureId === `catalog:${fig.id}`}
							onPin={onPinFigure}
						/>
					))}
				</div>
			)}

			{(!isSideBySide || isHeading || !hasProse) && showTranslation && translation && (
				<div
					data-paper-translation-id={paragraph.id}
					className={cn(
						"lh-source-passage min-w-0 overflow-x-auto",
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
	displayMode,
	bilingualLayout = "side-by-side",
	forceStacked = false,
	activeRange,
	pulsingRange,
	scrollContainerRef,
	translatingIds,
	translationErrors,
	onTranslateParagraph,
	onTranslateSection,
	onRetryTranslation,
	explainedTurns,
	onLocateExplanation,
	activeFigureId,
	onPinFigure,
	onLocatePdfParagraph,
	bodyClickLocatesPdf = false,
}: StructuredBilingualReaderProps) {
	const [isReaderNarrow, setIsReaderNarrow] = useState(false);

	useEffect(() => {
		const el = scrollContainerRef.current;
		if (!el) return;
		const updateWidth = (width: number) => {
			if (width > 0) {
				setIsReaderNarrow(width < BILINGUAL_SIDE_BY_SIDE_MIN_WIDTH);
			} else if (typeof window !== "undefined" && window.innerWidth > 0) {
				setIsReaderNarrow(window.innerWidth < BILINGUAL_SIDE_BY_SIDE_MIN_WIDTH);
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
	}, [scrollContainerRef]);

	const figurePathIndex = useMemo(() => buildFigurePathIndex(document), [document]);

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

	const effectiveLayout: "side-by-side" | "stacked" | "single" =
		!bilingual || displayMode !== "bilingual"
			? "single"
			: forceStacked || bilingualLayout === "stacked" || isReaderNarrow
				? "stacked"
				: "side-by-side";
	const isSideBySide = effectiveLayout === "side-by-side";

	return (
		<div className="relative flex min-h-0 flex-1 flex-col bg-background">

			<div
				ref={scrollContainerRef}
				data-testid="paper-structured-reader"
				data-bilingual-layout={effectiveLayout}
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
					<div className={cn("mx-auto space-y-1", isSideBySide ? "max-w-[136ch]" : "max-w-[68ch]")}>
						{document.paragraphs.map((paragraph) => {
							const { proseText, visibleFigures, hideAsDecorative } = extractParagraphFigureMatches(
								paragraph.text,
								figurePathIndex,
							);
							if (hideAsDecorative) return null;

							const isHeading = HEADING_RE.test(proseText.trim());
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
									proseText={proseText}
									visibleFigures={visibleFigures}
									translation={translations[paragraph.id]}
									bilingual={bilingual}
									displayMode={displayMode}
									isSideBySide={isSideBySide}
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
									explainedTurn={explainedTurns?.[paragraph.id]}
									onLocateExplanation={onLocateExplanation}
									activeFigureId={activeFigureId}
									onPinFigure={onPinFigure}
									onLocatePdfParagraph={onLocatePdfParagraph}
									bodyClickLocatesPdf={bodyClickLocatesPdf}
								/>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}

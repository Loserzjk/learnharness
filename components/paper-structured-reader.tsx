"use client";

import { useState, type RefObject } from "react";
import { PanelLeftCloseIcon } from "lucide-react";
import { ToolContentResponse } from "@/components/ai-elements/message";
import { cn } from "@/lib/utils";
import type { PaperDocumentPayload, PaperWorkbenchParagraph } from "@/components/paper-workbench-context";

export type BilingualDisplayMode = "bilingual" | "original" | "translation";

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;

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
}: {
	paragraph: PaperWorkbenchParagraph;
	translation?: string;
	bilingual: boolean;
	displayMode: BilingualDisplayMode;
	isActive: boolean;
	isPulsing: boolean;
}) {
	const headingMatch = HEADING_RE.exec(paragraph.text.trim());
	const isHeading = Boolean(headingMatch);
	const headingDepth = headingMatch ? headingMatch[1]!.length : 0;

	const showOriginal = !bilingual || displayMode !== "translation" || !translation || isHeading;
	const showTranslation = bilingual && displayMode !== "original" && Boolean(translation);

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
}: StructuredBilingualReaderProps) {
	const [displayMode, setDisplayMode] = useState<BilingualDisplayMode>("bilingual");

	return (
		<div className="flex h-full min-h-0 flex-col bg-background">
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
						{document.paragraphs.map((paragraph) => (
							<ParagraphBlock
								key={paragraph.id}
								paragraph={paragraph}
								translation={translations[paragraph.id]}
								bilingual={bilingual}
								displayMode={displayMode}
								isActive={isInRange(paragraph.index, activeRange)}
								isPulsing={isInRange(paragraph.index, pulsingRange)}
							/>
						))}
					</div>
				)}
			</div>
		</div>
	);
}
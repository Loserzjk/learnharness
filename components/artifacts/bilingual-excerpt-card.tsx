"use client";

import { useState } from "react";
import { BookOpenIcon, ChevronDownIcon, ChevronRightIcon, LocateFixedIcon } from "lucide-react";
import { ToolContentResponse } from "@/components/ai-elements/message";
import { usePaperWorkbench } from "@/components/paper-workbench-context";
import { cn } from "@/lib/utils";
import {
	formatExcerptPageRange,
	parseBilingualExcerptDetails,
	type ArtifactPartProps,
} from "@/src/core";

function formatParagraphRange(start: number, end: number): string {
	return start === end ? `¶${start}` : `¶${start}–${end}`;
}

/**
 * Verbatim bilingual excerpt renderer:
 * - Inside the Paper workbench (`usePaperWorkbench()` present), renders a compact,
 *   clickable 原文定位条 that scrolls & highlights the left-pane **精排双语视图**.
 * - Outside the workbench (standalone preview/tests), renders the classic 2-column card.
 */
export function BilingualExcerptCard({ part }: ArtifactPartProps) {
	const [expanded, setExpanded] = useState(true);
	const workbench = usePaperWorkbench();
	const details = part.state === "output-available" ? parseBilingualExcerptDetails(part.output) : null;

	if (!details) {
		if (workbench) {
			return (
				<div
					data-testid="paper-excerpt-locator"
					className="my-2 inline-flex items-center gap-2 rounded-lg border border-border/50 bg-muted/25 px-3 py-1.5 text-xs text-muted-foreground"
				>
					正在定位论文段落…
				</div>
			);
		}
		return (
			<div
				data-testid="bilingual-excerpt-card"
				className="my-3 rounded-xl border bg-card/50 px-3.5 py-2.5 text-xs text-muted-foreground"
			>
				Loading verbatim excerpt…
			</div>
		);
	}

	const pageLabel = formatExcerptPageRange(details.pageStart, details.pageEnd);
	const paraLabel = formatParagraphRange(details.paragraphStart, details.paragraphEnd);

	if (workbench) {
		const isActive =
			workbench.activeParagraphRange?.start === details.paragraphStart &&
			workbench.activeParagraphRange?.end === details.paragraphEnd;
		return (
			<button
				type="button"
				data-testid="paper-excerpt-locator"
				data-paragraph-start={details.paragraphStart}
				data-paragraph-end={details.paragraphEnd}
				data-active={isActive ? "true" : undefined}
				onClick={() => workbench.locateParagraphRange(details.paragraphStart, details.paragraphEnd)}
				className={cn(
					"my-2 flex w-full items-center justify-between gap-3 rounded-lg border px-3 py-2 text-left text-xs transition-colors",
					isActive
						? "border-primary/45 bg-primary/[0.06] text-foreground"
						: "border-border/60 bg-muted/25 text-muted-foreground hover:border-border hover:bg-muted/45 hover:text-foreground",
				)}
			>
				<span className="flex min-w-0 items-center gap-2">
					<LocateFixedIcon className={cn("size-3.5 shrink-0", isActive ? "text-primary" : "text-muted-foreground")} />
					{details.sectionTitle && (
						<span className="truncate font-medium text-foreground">{details.sectionTitle}</span>
					)}
					<span className="shrink-0 font-mono text-[11px] text-muted-foreground">
						{paraLabel} · {pageLabel}
					</span>
				</span>
				<span className="shrink-0 text-[11px] text-muted-foreground/80">定位原文</span>
			</button>
		);
	}

	const metaParts = [details.sectionTitle, pageLabel].filter(Boolean);
	const sourceMessageId = part.sourceMessageId ?? undefined;

	return (
		<section
			data-testid="bilingual-excerpt-card"
			data-bilingual={details.bilingual ? "true" : "false"}
			className="@container my-3 overflow-hidden rounded-xl border bg-card/60"
		>
			<header className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/30 px-3.5 py-2 text-xs">
				<div className="flex min-w-0 items-center gap-2">
					<BookOpenIcon className="size-3.5 shrink-0 text-primary" />
					<span className="shrink-0 font-medium uppercase tracking-wide text-muted-foreground">
						{details.bilingual ? "Bilingual Excerpt" : "Original Excerpt"}
					</span>
					<span
						data-testid="bilingual-excerpt-meta"
						className="truncate rounded-md bg-background/80 px-1.5 py-0.5 text-[11px] text-muted-foreground"
					>
						{metaParts.join(" · ")}
					</span>
				</div>
				<button
					type="button"
					data-testid="bilingual-excerpt-toggle"
					aria-expanded={expanded}
					onClick={() => setExpanded((prev) => !prev)}
					className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
				>
					<span>{expanded ? "Collapse" : "Expand"}</span>
					{expanded ? <ChevronDownIcon className="size-3" /> : <ChevronRightIcon className="size-3" />}
				</button>
			</header>

			{expanded && (
				<div className="divide-y divide-border/50">
					{details.items.map((item) => (
						<div
							key={item.id}
							className={
								details.bilingual
									? "grid grid-cols-1 gap-3 px-3.5 py-3 md:grid-cols-2 md:gap-4 @xl:grid-cols-2 @xl:gap-4"
									: "grid grid-cols-1 gap-3 px-3.5 py-3"
							}
						>
							<div
								data-source-message-id={sourceMessageId}
								data-excerpt-col="original"
								data-paragraph-id={item.id}
								className="lh-source-passage min-w-0 text-sm leading-relaxed"
							>
								<ToolContentResponse>{item.original}</ToolContentResponse>
							</div>
							{details.bilingual && item.translation !== undefined && (
								<div
									data-source-message-id={sourceMessageId}
									data-excerpt-col="translation"
									data-paragraph-id={item.id}
									className="lh-source-passage min-w-0 border-t border-border/50 pt-2 text-sm leading-relaxed md:border-t-0 md:border-l md:pt-0 md:pl-4 @xl:border-t-0 @xl:border-l @xl:pt-0 @xl:pl-4"
								>
									<ToolContentResponse>{item.translation}</ToolContentResponse>
								</div>
							)}
						</div>
					))}
				</div>
			)}
		</section>
	);
}
"use client";

import type { ComponentProps } from "react";
import { BookOpenIcon, ImageIcon } from "lucide-react";
import { usePaperWorkbench } from "@/components/paper-workbench-context";
import { cn } from "@/lib/utils";

type AnchorSpanProps = ComponentProps<"span"> & {
	"data-paper-anchor"?: string;
	"data-anchor-start"?: string;
	"data-anchor-end"?: string;
	"data-anchor-key"?: string;
	"data-anchor-label"?: string;
};

/**
 * Academic-style clickable inline 定位锚点 chip rendered inside PaperWorkbench's
 * right-pane **精读对话区**. Falls back to plain text outside PaperWorkbench.
 */
export function PaperInlineAnchorChip(props: AnchorSpanProps) {
	const workbench = usePaperWorkbench();
	const kind = props["data-paper-anchor"];
	const label = props["data-anchor-label"] ?? (typeof props.children === "string" ? props.children : "");

	if (!workbench || (kind !== "paragraph" && kind !== "figure")) {
		return <span>{props.children}</span>;
	}

	if (kind === "paragraph") {
		const start = Number.parseInt(props["data-anchor-start"] ?? "", 10);
		const end = Number.parseInt(props["data-anchor-end"] ?? "", 10);
		if (!Number.isFinite(start) || start < 1) {
			return <span>{props.children}</span>;
		}
		const resolvedEnd = Number.isFinite(end) && end >= start ? end : start;
		const preview = workbench.getParagraphPreview(start);
		const previewText = preview
			? preview.firstSentence
				? `${preview.firstSentence} · p. ${preview.page}`
				: `p. ${preview.page}`
			: label;
		const isActive =
			workbench.activeParagraphRange !== null &&
			start >= workbench.activeParagraphRange.start &&
			resolvedEnd <= workbench.activeParagraphRange.end;

		return (
			<button
				type="button"
				data-testid="paper-inline-anchor"
				data-anchor-kind="paragraph"
				data-anchor-start={start}
				data-anchor-end={resolvedEnd}
				data-anchor-preview={previewText}
				title={previewText}
				onClick={() => workbench.locateParagraphRange(start, resolvedEnd)}
				className={cn(
					"mx-0.5 inline-flex cursor-pointer items-center gap-1 rounded border px-1.5 py-0.5 align-baseline font-mono text-[0.78em] font-medium leading-none transition-colors",
					isActive
						? "border-primary/50 bg-primary/12 text-primary"
						: "border-border/70 bg-muted/40 text-foreground/90 hover:border-primary/45 hover:bg-primary/10 hover:text-primary",
				)}
			>
				<BookOpenIcon className="size-2.5 shrink-0 opacity-75" />
				<span>{label}</span>
			</button>
		);
	}

	const figKey = props["data-anchor-key"] ?? "";
	const figure = figKey ? workbench.findFigureByKey(figKey) : null;
	const previewText = figure
		? figure.page
			? `${figure.caption} · p. ${figure.page}`
			: figure.caption
		: label;
	const isActive = Boolean(figure && workbench.activeFigureId === figure.id);

	return (
		<button
			type="button"
			data-testid="paper-inline-anchor"
			data-anchor-kind="figure"
			data-anchor-key={figKey}
			data-anchor-preview={previewText}
			title={previewText}
			disabled={!figure}
			onClick={() => {
				if (workbench.openFigureByKey && figKey) {
					workbench.openFigureByKey(figKey);
				} else if (figure) {
					workbench.pinFigure(figure);
				}
			}}
			className={cn(
				"mx-0.5 inline-flex items-center gap-1 rounded border px-1.5 py-0.5 align-baseline font-mono text-[0.78em] font-medium leading-none transition-colors",
				figure ? "cursor-pointer" : "cursor-default opacity-75",
				isActive
					? "border-primary/50 bg-primary/12 text-primary"
					: "border-border/70 bg-muted/40 text-foreground/90 hover:border-primary/45 hover:bg-primary/10 hover:text-primary",
			)}
		>
			<ImageIcon className="size-2.5 shrink-0 opacity-75" />
			<span>{label}</span>
		</button>
	);
}

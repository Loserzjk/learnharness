"use client";

import { BookOpenIcon, SparklesIcon } from "lucide-react";
import { PAPER_SYNTHESIS_SECTION_ID, type PaperDirectoryEntry } from "@/src/core";

function formatPageRange(entry: Pick<PaperDirectoryEntry, "pageStart" | "pageEnd">): string | null {
	if (entry.pageStart === undefined) return null;
	if (entry.pageEnd !== undefined && entry.pageEnd !== entry.pageStart) {
		return `pp. ${entry.pageStart}-${entry.pageEnd}`;
	}
	return `p. ${entry.pageStart}`;
}

export function PaperSectionEmptyState({
	entry,
	busy,
	onStart,
}: {
	entry: PaperDirectoryEntry;
	busy: boolean;
	onStart: () => void;
}) {
	const pages = formatPageRange(entry);
	const isSynthesis = entry.id === PAPER_SYNTHESIS_SECTION_ID;

	return (
		<div
			data-testid="paper-section-empty-state"
			className="mx-auto my-8 max-w-md rounded-xl border border-border/80 bg-card/60 p-5 text-center shadow-xs"
		>
			<div className="mx-auto mb-3 flex size-9 items-center justify-center rounded-full bg-primary/10 text-primary">
				{isSynthesis ? <SparklesIcon className="size-4" /> : <BookOpenIcon className="size-4" />}
			</div>
			{entry.parentTitle && (
				<p className="mb-1 text-xs font-medium text-muted-foreground">{entry.parentTitle}</p>
			)}
			<h3 className="text-sm font-semibold text-foreground">{entry.title}</h3>
			<div className="mt-1.5 flex items-center justify-center gap-2 text-xs text-muted-foreground">
				{pages && <span className="font-mono">{pages}</span>}
				{entry.source === "appendix" && (
					<span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
						附录
					</span>
				)}
				<span>尚未开始精读</span>
			</div>
			<p className="mt-2.5 text-xs leading-relaxed text-muted-foreground">
				{isSynthesis
					? "可点击下方按钮生成全篇收尾复盘，或在底部输入框提出复盘重点。"
					: "点击下方按钮按默认节奏开始精读，也可直接在底部输入框带着具体问题开讲。"}
			</p>
			<button
				type="button"
				data-testid="paper-section-start-button"
				disabled={busy}
				onClick={onStart}
				className="mt-4 inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
			>
				<span>{isSynthesis ? "生成收尾复盘" : "开始精读本节"}</span>
			</button>
		</div>
	);
}

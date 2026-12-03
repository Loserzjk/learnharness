"use client";

import { useMemo, useState } from "react";
import {
	CheckCircle2Icon,
	ChevronDownIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	CircleDotIcon,
	CircleIcon,
	ListTreeIcon,
	SearchIcon,
	XIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { filterPaperDirectoryEntries, type PaperDirectoryEntry, type PaperSectionStatus } from "@/src/core";

function formatPageRange(entry: Pick<PaperDirectoryEntry, "pageStart" | "pageEnd">): string | null {
	if (entry.pageStart === undefined) return null;
	if (entry.pageEnd !== undefined && entry.pageEnd !== entry.pageStart) {
		return `pp. ${entry.pageStart}-${entry.pageEnd}`;
	}
	return `p. ${entry.pageStart}`;
}

function statusLabel(status: PaperSectionStatus): string {
	if (status === "visited") return "已读";
	if (status === "current") return "进行中";
	return "未读";
}

function StatusGlyph({ status }: { status: PaperSectionStatus }) {
	if (status === "visited") {
		return <CheckCircle2Icon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />;
	}
	if (status === "current") {
		return <CircleDotIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />;
	}
	return <CircleIcon className="size-3.5 shrink-0 text-muted-foreground/60" aria-hidden="true" />;
}

export function PaperSectionSwitcher({
	entries,
	activeSectionId,
	onSelectSection,
	onOpenFind,
}: {
	entries: PaperDirectoryEntry[];
	activeSectionId: string;
	onSelectSection: (sectionId: string) => void;
	onOpenFind?: () => void;
}) {
	const [open, setOpen] = useState(false);
	const [filterQuery, setFilterQuery] = useState("");

	const filteredEntries = useMemo(
		() => filterPaperDirectoryEntries(entries, filterQuery),
		[entries, filterQuery],
	);

	const clickableEntries = entries.filter((e) => e.clickable);
	const currentIndex = clickableEntries.findIndex((e) => e.id === activeSectionId);
	const activeEntry = currentIndex >= 0 ? clickableEntries[currentIndex]! : clickableEntries[0];
	const prevEntry = currentIndex > 0 ? clickableEntries[currentIndex - 1] : undefined;
	const nextEntry = currentIndex >= 0 && currentIndex < clickableEntries.length - 1 ? clickableEntries[currentIndex + 1] : undefined;

	const bodyEntries = clickableEntries.filter((e) => e.kind === "section");
	const progressSource = bodyEntries.length > 0 ? bodyEntries : clickableEntries;
	const coveredCount = progressSource.filter((e) => e.status === "visited" || e.status === "current").length;
	const totalCount = progressSource.length;

	return (
		<div
			data-testid="paper-section-switcher"
			className="relative z-20 shrink-0 border-b border-border/70 bg-background/95 px-3 py-1.5 backdrop-blur-xs"
		>
			<div className="flex items-center justify-between gap-2">
				<button
					type="button"
					data-testid="paper-section-directory-toggle"
					aria-expanded={open}
					onClick={() => setOpen((v) => !v)}
					className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left transition-colors hover:bg-muted/70"
				>
					<ListTreeIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
					{activeEntry && <StatusGlyph status={activeEntry.status} />}
					<span className="truncate text-xs font-medium text-foreground">
						{activeEntry?.title ?? "全篇鸟瞰"}
					</span>
					{activeEntry && (
						<span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
							{statusLabel(activeEntry.status)}
						</span>
					)}
					<span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
						{coveredCount}/{totalCount}
					</span>
					<ChevronDownIcon
						className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")}
						aria-hidden="true"
					/>
				</button>

				<div className="flex shrink-0 items-center gap-1 pr-7">
					{onOpenFind && (
						<button
							type="button"
							data-testid="paper-section-find-trigger"
							title="跨分节检索 (Ctrl+F)"
							aria-label="跨分节检索"
							onClick={onOpenFind}
							className="inline-flex h-6 cursor-pointer items-center justify-center rounded border border-border/70 px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
						>
							<SearchIcon className="size-3" aria-hidden="true" />
						</button>
					)}
					<button
						type="button"
						data-testid="paper-section-prev"
						disabled={!prevEntry}
						onClick={() => {
							if (prevEntry) {
								setOpen(false);
								onSelectSection(prevEntry.id);
							}
						}}
						title={prevEntry ? `上一节：${prevEntry.title}` : "已是第一节"}
						aria-label="上一节"
						className="inline-flex h-6 cursor-pointer items-center gap-0.5 rounded border border-border/70 px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
					>
						<ChevronLeftIcon className="size-3" aria-hidden="true" />
						<span>上一节</span>
					</button>
					<button
						type="button"
						data-testid="paper-section-next"
						disabled={!nextEntry}
						onClick={() => {
							if (nextEntry) {
								setOpen(false);
								onSelectSection(nextEntry.id);
							}
						}}
						title={nextEntry ? `下一节：${nextEntry.title}` : "已是最后一节"}
						aria-label="下一节"
						className="inline-flex h-6 cursor-pointer items-center gap-0.5 rounded border border-border/70 px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
					>
						<span>下一节</span>
						<ChevronRightIcon className="size-3" aria-hidden="true" />
					</button>
				</div>
			</div>

			{open && (
				<div
					data-testid="paper-section-directory"
					className="absolute right-3 left-3 top-full z-30 mt-1 max-h-80 overflow-y-auto rounded-lg border border-border bg-popover p-1.5 shadow-lg"
				>
					<div className="sticky top-0 z-10 mb-1.5 flex items-center gap-1.5 rounded-md border border-border/70 bg-background px-2 py-1">
						<SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
						<input
							type="text"
							data-testid="paper-section-directory-filter"
							aria-label="筛选分节标题"
							placeholder="筛选分节标题…"
							value={filterQuery}
							onChange={(e) => setFilterQuery(e.target.value)}
							spellCheck={false}
							className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
						/>
						{filterQuery && (
							<button
								type="button"
								aria-label="清空筛选"
								onClick={() => setFilterQuery("")}
								className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
							>
								<XIcon className="size-3" aria-hidden="true" />
							</button>
						)}
					</div>
					<div className="space-y-0.5">
						{filteredEntries.length === 0 ? (
							<div
								data-testid="paper-section-directory-empty"
								className="px-2 py-4 text-center text-xs text-muted-foreground"
							>
								未找到匹配的分节
							</div>
						) : filteredEntries.map((entry) => {
							const indentPx = Math.max(0, entry.depth - 1) * 14;
							const pages = formatPageRange(entry);
							if (!entry.clickable) {
								return (
									<div
										key={entry.id}
										data-section-group={entry.id}
										style={{ paddingLeft: `${8 + indentPx}px` }}
										className="px-2 py-1 text-[11px] font-semibold tracking-wide text-muted-foreground select-none"
									>
										{entry.title}
									</div>
								);
							}
							const isActive = entry.id === activeSectionId;
							return (
								<button
									key={entry.id}
									type="button"
									data-section-item={entry.id}
									onClick={() => {
										setOpen(false);
										onSelectSection(entry.id);
									}}
									style={{ paddingLeft: `${8 + indentPx}px` }}
									className={cn(
										"flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
										isActive
											? "bg-primary/10 font-medium text-foreground"
											: "text-foreground/85 hover:bg-muted/70",
									)}
								>
									<span className="flex min-w-0 items-center gap-1.5">
										<StatusGlyph status={entry.status} />
										<span className="truncate">{entry.title}</span>
										{entry.source === "appendix" && (
											<span className="shrink-0 rounded bg-amber-500/15 px-1 py-0.2 text-[10px] font-medium text-amber-700 dark:text-amber-300">
												附录
											</span>
										)}
										{entry.kind === "archived" && (
											<span className="shrink-0 rounded bg-muted px-1 py-0.2 text-[10px] text-muted-foreground">
												已归档
											</span>
										)}
									</span>
									<span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
										{pages && <span className="font-mono">{pages}</span>}
										<span>{statusLabel(entry.status)}</span>
									</span>
								</button>
							);
						})}
					</div>
				</div>
			)}
		</div>
	);
}

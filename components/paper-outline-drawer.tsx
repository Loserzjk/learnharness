"use client";

import { useRef, useState } from "react";
import {
	CheckCircle2Icon,
	CircleDotIcon,
	CircleIcon,
	ListTreeIcon,
	XIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
	derivedPaperSectionStatus,
	type DerivedPaperOutlineStatuses,
	type PaperOutline,
	type PaperOutlineSection,
} from "@/src/core";
import { Hint } from "@/components/ui/hint";
import { InteractionLayerOwner, useInteractionLayer } from "./interaction-layers";

function formatPageRange(section: Pick<PaperOutlineSection, "pageStart" | "pageEnd">): string | null {
	if (section.pageStart === undefined) return null;
	if (section.pageEnd !== undefined && section.pageEnd !== section.pageStart) {
		return `pp. ${section.pageStart}-${section.pageEnd}`;
	}
	return `p. ${section.pageStart}`;
}

export function formatPaperJumpDraft(section: PaperOutlineSection): string {
	const pages = formatPageRange(section);
	return pages
		? `请跳转到「${section.title}」(${pages}) 精读/复读。`
		: `请跳转到「${section.title}」精读/复读。`;
}

function progressSummary(outline: PaperOutline, statuses: DerivedPaperOutlineStatuses): {
	covered: number;
	total: number;
	currentSection: PaperOutlineSection | null;
} {
	const total = outline.sections.length;
	let covered = 0;
	let currentSection: PaperOutlineSection | null = null;
	for (const sec of outline.sections) {
		const status = derivedPaperSectionStatus(statuses, sec.id);
		if (status === "current") {
			currentSection = sec;
			covered += 1;
		} else if (status === "visited") {
			covered += 1;
		}
	}
	return { covered, total, currentSection };
}

export function PaperOutlineChip({
	outline,
	statuses,
	open,
	onClick,
}: {
	outline: PaperOutline;
	statuses: DerivedPaperOutlineStatuses;
	open: boolean;
	onClick: () => void;
}) {
	const { covered, total, currentSection } = progressSummary(outline, statuses);
	const label = currentSection ? currentSection.title : "带读路线";

	return (
		<Hint label="打开论文带读路线" side="bottom">
			<button
				type="button"
				data-testid="paper-outline-chip"
				aria-expanded={open}
				onClick={onClick}
				className={cn(
					"lh-no-drag flex max-w-64 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors",
					open
						? "border-primary/50 bg-primary/10 text-foreground"
						: "border-border/80 text-muted-foreground hover:border-border hover:text-foreground",
				)}
			>
				<ListTreeIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
				<span className="truncate">{label}</span>
				<span className="shrink-0 font-mono text-[11px] opacity-80">
					{covered}/{total}
				</span>
			</button>
		</Hint>
	);
}

export function PaperOutlineDrawer({
	outline,
	statuses,
	busy,
	hasPendingCheck,
	onJump,
	onStageJump,
	onClose,
}: {
	outline: PaperOutline;
	statuses: DerivedPaperOutlineStatuses;
	busy: boolean;
	hasPendingCheck: boolean;
	onJump: (sectionId: string) => void;
	onStageJump: (section: PaperOutlineSection) => void;
	onClose: () => void;
}) {
	const [stagedSection, setStagedSection] = useState<PaperOutlineSection | null>(null);
	const rootRef = useRef<HTMLDivElement>(null);
	const blocked = busy || hasPendingCheck;
	const { covered, total } = progressSummary(outline, statuses);

	const layer = useInteractionLayer({
		kind: "view",
		enabled: true,
		rootRef,
		onClose: () => {
			onClose();
			return "closed";
		},
	});

	const guardReason = hasPendingCheck
		? "当前存在未作答的理解检验题，点击小节不会中断当前回合，将暂存跳转请求到输入框。"
		: busy
			? "当前回合正在生成中，点击小节不会中断当前回合，将暂存跳转请求到输入框。"
			: null;

	return (
		<InteractionLayerOwner.Provider value={layer.id}>
			<div
				ref={rootRef}
				data-testid="paper-outline-drawer"
				role="dialog"
				aria-label="带读路线"
				className="absolute inset-0 z-30 flex justify-end bg-background/60 backdrop-blur-[1px]"
				onClick={(e) => {
					if (e.target === e.currentTarget) onClose();
				}}
			>
				<div className="flex h-full w-full max-w-md flex-col border-l border-border bg-card shadow-xl">
					<div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
						<div className="flex min-w-0 items-center gap-2">
							<ListTreeIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
							<h2 className="truncate text-sm font-semibold text-foreground">带读路线</h2>
							<span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
								{covered}/{total} · v{outline.version}
							</span>
						</div>
						<button
							type="button"
							data-testid="paper-outline-close"
							aria-label="关闭带读路线"
							onClick={onClose}
							className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						>
							<XIcon className="size-4" />
						</button>
					</div>

					{guardReason && (
						<div
							data-testid="paper-outline-guard-notice"
							className="border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-800 dark:text-amber-200"
						>
							{guardReason}
							{stagedSection && (
								<div className="mt-1 font-medium">
									已暂存至输入框：{stagedSection.title}
								</div>
							)}
						</div>
					)}

					<div className="flex-1 overflow-y-auto px-2 py-2">
						<div className="flex flex-col gap-0.5">
							{outline.sections.map((section) => {
								const status = derivedPaperSectionStatus(statuses, section.id);
								const pageRange = formatPageRange(section);
								const indentPx = Math.max(0, section.depth - 1) * 16 + 10;

								return (
									<button
										key={section.id}
										type="button"
										data-testid={`paper-outline-section-${section.id}`}
										data-section-status={status}
										style={{ paddingLeft: `${indentPx}px` }}
										onClick={() => {
											if (blocked) {
												setStagedSection(section);
												onStageJump(section);
											} else {
												onJump(section.id);
											}
										}}
										className={cn(
											"flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg py-2 pr-3 text-left text-sm transition-colors",
											status === "current"
												? "bg-primary/10 font-medium text-foreground ring-1 ring-primary/30"
												: status === "visited"
													? "text-muted-foreground hover:bg-accent/70 hover:text-foreground"
													: "text-foreground/90 hover:bg-accent/70",
										)}
									>
										<div className="flex min-w-0 items-center gap-2">
											{status === "current" ? (
												<CircleDotIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
											) : status === "visited" ? (
												<CheckCircle2Icon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
											) : (
												<CircleIcon className="size-3.5 shrink-0 text-muted-foreground/60" aria-hidden="true" />
											)}
											<span className="truncate">{section.title}</span>
											{section.source === "appendix" && (
												<span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
													附录
												</span>
											)}
										</div>
										<div className="flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground">
											{pageRange && <span className="font-mono">{pageRange}</span>}
											<span
												className={cn(
													"rounded px-1.5 py-0.5 text-[10px] font-medium",
													status === "current"
														? "bg-primary/15 text-primary"
														: status === "visited"
															? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
															: "bg-muted text-muted-foreground",
												)}
											>
												{status === "current" ? "当前" : status === "visited" ? "已读" : "未读"}
											</span>
										</div>
									</button>
								);
							})}
						</div>
					</div>
				</div>
			</div>
		</InteractionLayerOwner.Provider>
	);
}

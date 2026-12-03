"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
	CheckCircle2Icon,
	CircleDotIcon,
	CircleIcon,
	CopyIcon,
	FolderOpenIcon,
	ListTreeIcon,
	SearchIcon,
	XIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
	derivedPaperSectionStatus,
	filterPaperOutlineSections,
	filterPaperDirectoryEntries,
	summarizePaperDirectoryProgress,
	type DerivedPaperOutlineStatuses,
	type PaperDirectoryEntry,
	type PaperOutline,
	type PaperOutlineSection,
	type PaperSessionState,
} from "@/src/core";
import { Hint } from "@/components/ui/hint";
import { copyTextToClipboard, formatOpenFolderFeedback, requestOpenMineruFolder } from "./mineru-open-folder";
import { InteractionLayerOwner, useInteractionLayer } from "./interaction-layers";

function parentDirPath(filePath: string): string | undefined {
	const trimmed = filePath.trim().replace(/[/\\]+$/, "");
	const sep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	if (sep <= 0) return undefined;
	return trimmed.slice(0, sep);
}

export function paperLocalDirPath(paper: PaperSessionState | undefined): string | undefined {
	if (!paper || paper.status !== "ready") return undefined;
	if (paper.artifacts?.markdownPath) {
		return parentDirPath(paper.artifacts.markdownPath);
	}
	if (paper.source.kind === "mineru-dir" && paper.source.sourcePath) {
		return paper.source.sourcePath.trim().replace(/[/\\]+$/, "") || undefined;
	}
	if (paper.source.kind === "mineru-md" && paper.source.sourcePath) {
		return parentDirPath(paper.source.sourcePath);
	}
	return undefined;
}

export function PaperOpenFolderButton({
	chatId,
	dirPath,
}: {
	chatId: string;
	dirPath: string;
}) {
	const [statusHint, setStatusHint] = useState<string | null>(null);
	const clearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		return () => {
			if (clearTimerRef.current) clearTimeout(clearTimerRef.current);
		};
	}, []);

	const clearFeedback = () => {
		if (clearTimerRef.current) {
			clearTimeout(clearTimerRef.current);
			clearTimerRef.current = null;
		}
		setStatusHint(null);
	};

	const showFeedback = (message: string) => {
		if (clearTimerRef.current) clearTimeout(clearTimerRef.current);
		setStatusHint(message);
		clearTimerRef.current = setTimeout(() => {
			setStatusHint(null);
			clearTimerRef.current = null;
		}, 4000);
	};

	const handleClick = async () => {
		const res = await requestOpenMineruFolder({ chatId }, dirPath);
		const feedback = formatOpenFolderFeedback(res, { fallbackDirPath: dirPath, locale: "zh" });
		if (feedback.kind === "opened") {
			clearFeedback();
			return;
		}
		showFeedback(feedback.message);
	};

	const label = statusHint ?? `打开解析文件夹：${dirPath}`;

	return (
		<span className="inline-flex items-center gap-1.5">
			<Hint label={label} side="bottom">
				<button
					type="button"
					data-testid="paper-topbar-open-folder"
					aria-label="打开解析文件夹"
					title={label}
					onClick={() => void handleClick()}
					className="lh-no-drag flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
				>
					<FolderOpenIcon className="size-3.5" aria-hidden="true" />
				</button>
			</Hint>
			{statusHint && (
				<span
					role="status"
					data-testid="paper-topbar-folder-status"
					title={statusHint}
					className="lh-no-drag max-w-56 truncate rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
				>
					{statusHint}
				</span>
			)}
		</span>
	);
}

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
	directoryEntries,
	activeSectionId,
	open,
	onClick,
}: {
	outline?: PaperOutline | null;
	statuses?: DerivedPaperOutlineStatuses | null;
	directoryEntries?: PaperDirectoryEntry[];
	activeSectionId?: string;
	open: boolean;
	onClick: () => void;
}) {
	const dirProgress =
		directoryEntries && directoryEntries.length > 0
			? summarizePaperDirectoryProgress(directoryEntries, activeSectionId)
			: null;
	const legacySummary =
		!dirProgress && outline && statuses ? progressSummary(outline, statuses) : null;
	const covered = dirProgress ? dirProgress.coveredCount : (legacySummary?.covered ?? 0);
	const total = dirProgress ? dirProgress.totalCount : (legacySummary?.total ?? 0);
	const label = dirProgress
		? (dirProgress.activeEntry?.title ?? "带读路线")
		: (legacySummary?.currentSection?.title ?? "带读路线");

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
	directoryEntries,
	activeSectionId,
	sectionMessageIds,
	chatId,
	paperDirPath,
	busy,
	hasPendingCheck,
	onLocate,
	onSelectSection,
	onJump,
	onStageJump,
	onClose,
}: {
	outline?: PaperOutline | null;
	statuses?: DerivedPaperOutlineStatuses | null;
	directoryEntries?: PaperDirectoryEntry[];
	activeSectionId?: string;
	sectionMessageIds?: ReadonlyMap<string, string>;
	chatId?: string;
	paperDirPath?: string;
	busy: boolean;
	hasPendingCheck: boolean;
	onLocate?: (sectionId: string) => void;
	onSelectSection?: (sectionId: string) => void;
	onJump: (sectionId: string) => void;
	onStageJump: (section: PaperOutlineSection) => void;
	onClose: () => void;
}) {
	const [stagedSection, setStagedSection] = useState<PaperOutlineSection | null>(null);
	const [folderStatus, setFolderStatus] = useState<string | null>(null);
	const [filterQuery, setFilterQuery] = useState("");
	const rootRef = useRef<HTMLDivElement>(null);
	const isSectioned = Boolean(directoryEntries && directoryEntries.length > 0 && onSelectSection);
	const blocked = !isSectioned && (busy || hasPendingCheck);
	const dirProgress = isSectioned ? summarizePaperDirectoryProgress(directoryEntries!, activeSectionId) : null;
	const legacyProgress = !isSectioned && outline && statuses ? progressSummary(outline, statuses) : null;
	const covered = dirProgress ? dirProgress.coveredCount : (legacyProgress?.covered ?? 0);
	const total = dirProgress ? dirProgress.totalCount : (legacyProgress?.total ?? 0);
	const filteredSections = useMemo(() => filterPaperOutlineSections(outline?.sections ?? [], filterQuery), [outline?.sections, filterQuery]);
	const filteredEntries = useMemo(() => filterPaperDirectoryEntries(directoryEntries ?? [], filterQuery), [directoryEntries, filterQuery]);

	const layer = useInteractionLayer({
		kind: "view",
		enabled: true,
		rootRef,
		onClose: () => {
			onClose();
			return "closed";
		},
	});

	const guardReason = isSectioned
		? null
		: hasPendingCheck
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
				className="pointer-events-auto absolute inset-0 z-40 flex justify-end bg-background/60 backdrop-blur-[1px]"
				style={{ zIndex: 100 + layer.order }}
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
								{covered}/{total}
								{outline ? ` · v${outline.version}` : ""}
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

					{paperDirPath && (
						<div
							data-testid="paper-outline-folder-bar"
							className="flex flex-col gap-1.5 border-b border-border/80 bg-muted/30 px-4 py-2.5 text-xs"
						>
							<div
								data-testid="paper-outline-dir-path"
								title={paperDirPath}
								className="truncate font-mono text-[11px] text-muted-foreground"
							>
								{paperDirPath}
							</div>
							<div className="flex items-center gap-2">
								<button
									type="button"
									data-testid="paper-outline-open-folder"
									onClick={() => {
										if (!chatId) {
											void copyTextToClipboard(paperDirPath).then((ok) =>
												setFolderStatus(ok ? "已复制路径到剪贴板" : "复制路径失败"),
											);
											return;
										}
										void requestOpenMineruFolder({ chatId }, paperDirPath).then((res) => {
											setFolderStatus(
												formatOpenFolderFeedback(res, { fallbackDirPath: paperDirPath, locale: "zh" }).message,
											);
										});
									}}
									className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
								>
									<FolderOpenIcon className="size-3" aria-hidden="true" />
									打开解析文件夹
								</button>
								<button
									type="button"
									data-testid="paper-outline-copy-path"
									onClick={() =>
										void copyTextToClipboard(paperDirPath).then((ok) =>
											setFolderStatus(ok ? "已复制路径到剪贴板" : "复制路径失败"),
										)
									}
									className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
								>
									<CopyIcon className="size-3" aria-hidden="true" />
									复制路径
								</button>
							</div>
							{folderStatus && (
								<div data-testid="paper-outline-folder-status" className="truncate text-[11px] text-muted-foreground">
									{folderStatus}
								</div>
							)}
						</div>
					)}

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

					<div className="border-b border-border/70 px-3 py-2">
						<div className="flex items-center gap-1.5 rounded-md border border-border/70 bg-background px-2 py-1">
							<SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
							<input
								type="text"
								data-testid="paper-outline-filter"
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
					</div>

					<div className="flex-1 overflow-y-auto px-2 py-2">
						<div className="flex flex-col gap-0.5">
							{(isSectioned ? filteredEntries.length : filteredSections.length) === 0 ? (
								<div data-testid="paper-outline-empty" className="px-3 py-6 text-center text-xs text-muted-foreground">????????</div>
							) : isSectioned
								? filteredEntries.map((entry) => {
										const pageRange = formatPageRange(entry);
										const indentPx = Math.max(0, entry.depth - 1) * 16 + 10;
										if (!entry.clickable) {
											return (
												<div
													key={entry.id}
													data-section-group={entry.id}
													style={{ paddingLeft: `${indentPx}px` }}
													className="px-2 py-1.5 text-xs font-semibold tracking-wide text-muted-foreground select-none"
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
												data-testid={`paper-outline-section-${entry.id}`}
												data-section-status={entry.status}
												style={{ paddingLeft: `${indentPx}px` }}
												onClick={() => {
													onSelectSection!(entry.id);
													onClose();
												}}
												className={cn(
													"flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg py-2 pr-2 text-left text-sm transition-colors",
													isActive
														? "bg-primary/10 font-medium text-foreground ring-1 ring-primary/30"
														: entry.status === "visited"
															? "text-muted-foreground hover:bg-accent/70 hover:text-foreground"
															: "text-foreground/90 hover:bg-accent/70",
												)}
											>
												<div className="flex min-w-0 items-center gap-2">
													{entry.status === "current" ? (
														<CircleDotIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
													) : entry.status === "visited" ? (
														<CheckCircle2Icon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
													) : (
														<CircleIcon className="size-3.5 shrink-0 text-muted-foreground/60" aria-hidden="true" />
													)}
													<span className="truncate">{entry.title}</span>
													{entry.source === "appendix" && (
														<span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
															附录
														</span>
													)}
													{entry.kind === "archived" && (
														<span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
															已归档
														</span>
													)}
												</div>
												<div className="flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground">
													{pageRange && <span className="font-mono">{pageRange}</span>}
													<span
														className={cn(
															"rounded px-1.5 py-0.5 text-[10px] font-medium",
															entry.status === "current"
																? "bg-primary/15 text-primary"
																: entry.status === "visited"
																	? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
																	: "bg-muted text-muted-foreground",
														)}
													>
														{entry.status === "current" ? "进行中" : entry.status === "visited" ? "已读" : "未读"}
													</span>
												</div>
											</button>
										);
									})
								: filteredSections.map((section) => {
										const status = derivedPaperSectionStatus(statuses!, section.id);
								const pageRange = formatPageRange(section);
								const indentPx = Math.max(0, section.depth - 1) * 16 + 10;
								const hasRecordedExplanation = sectionMessageIds
									? sectionMessageIds.has(section.id)
									: status !== "upcoming";
								const canLocate = Boolean(onLocate && hasRecordedExplanation);

								return (
									<div
										key={section.id}
										className={cn(
											"flex w-full items-center gap-1 rounded-lg pr-1.5 transition-colors",
											status === "current"
												? "bg-primary/10 font-medium text-foreground ring-1 ring-primary/30"
												: status === "visited"
													? "text-muted-foreground hover:bg-accent/70 hover:text-foreground"
													: "text-foreground/90 hover:bg-accent/70",
										)}
									>
										<button
											type="button"
											data-testid={`paper-outline-section-${section.id}`}
											data-section-status={status}
											style={{ paddingLeft: `${indentPx}px` }}
											onClick={() => {
												if (canLocate) {
													onLocate!(section.id);
												} else if (blocked) {
													setStagedSection(section);
													onStageJump(section);
												} else {
													onJump(section.id);
												}
											}}
											className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 py-2 pr-1.5 text-left text-sm"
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
										{canLocate && (
											<button
												type="button"
												data-testid={`paper-outline-reexplain-${section.id}`}
												title="让 AI 重新讲解该小节"
												onClick={() => {
													if (blocked) {
														setStagedSection(section);
														onStageJump(section);
													} else {
														onJump(section.id);
													}
												}}
												className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
											>
												重讲
											</button>
										)}
									</div>
								);
							})}
						</div>
					</div>
				</div>
			</div>
		</InteractionLayerOwner.Provider>
	);
}

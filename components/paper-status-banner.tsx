"use client";

import { useEffect, useState } from "react";
import { Loader2Icon, RefreshCwIcon, XCircleIcon } from "lucide-react";
import {
	formatMineruProgressLabel,
	type MineruPreparseJobSnapshot,
	type MineruProgress,
	type PaperSessionState,
} from "@/src/core";
import { formatElapsed } from "@/components/activity-dock";
import { PaperPickerControl, type SelectedPaper } from "@/components/paper-picker";

function extractProgressPercent(activity?: string): number | null {
	if (!activity) return null;
	const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(activity);
	if (pctMatch?.[1]) {
		const pct = Number.parseFloat(pctMatch[1]);
		if (Number.isFinite(pct)) return Math.max(0, Math.min(100, Math.round(pct)));
	}
	const ratioMatch = /(\d+)\s*\/\s*(\d+)/.exec(activity);
	if (ratioMatch?.[1] && ratioMatch?.[2]) {
		const done = Number.parseInt(ratioMatch[1], 10);
		const total = Number.parseInt(ratioMatch[2], 10);
		if (total > 0 && done >= 0 && done <= total) {
			return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
		}
	}
	return null;
}

function resolveProgressPercent(progress?: MineruProgress, activity?: string): number | null {
	if (progress) {
		if (progress.percent !== undefined && Number.isFinite(progress.percent)) {
			return Math.max(0, Math.min(100, Math.round(progress.percent)));
		}
		if (progress.completed !== undefined && progress.total && progress.total > 0) {
			return Math.max(0, Math.min(100, Math.round((progress.completed / progress.total) * 100)));
		}
		return null;
	}
	return extractProgressPercent(activity);
}

export function PaperStatusBanner({
	paper,
	job,
	readingStarted,
	busy,
	onCancel,
	onRetry,
	onReplace,
}: {
	paper: PaperSessionState;
	job?: MineruPreparseJobSnapshot | null;
	readingStarted: boolean;
	busy: boolean;
	onCancel: () => void;
	onRetry: () => void;
	onReplace: (selected: SelectedPaper) => void;
}) {
	const [replacing, setReplacing] = useState(false);
	const [now, setNow] = useState(() => Date.now());
	const [fallbackStartedAt] = useState(() => Date.now());

	useEffect(() => {
		if (paper.status !== "parsing") return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [paper.status]);

	if (paper.status === "parsing") {
		const activityText = job?.progress
			? formatMineruProgressLabel(job.progress)
			: (job?.activity || "排队等待 MinerU 解析…");
		const label = paper.source.label || paper.source.sourcePath || "主论文";
		const progressPercent = resolveProgressPercent(job?.progress, job?.activity);
		const parsedStart = Date.parse(job?.startedAt ?? job?.createdAt ?? "");
		const startedMs = Number.isFinite(parsedStart) ? parsedStart : fallbackStartedAt;
		const elapsedText = formatElapsed(now - startedMs);
		return (
			<div
				data-testid="paper-parsing-banner"
				className="mx-auto my-3 flex w-full max-w-[46rem] flex-col gap-2 rounded-xl border border-border bg-card px-4 py-3 text-sm shadow-sm"
			>
				<div className="flex items-center justify-between gap-3">
					<div className="flex min-w-0 items-center gap-2.5">
						<Loader2Icon className="size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
						<div className="min-w-0">
							<div className="truncate font-medium text-foreground">
								MinerU 正在解析主论文：{label}
							</div>
							<div className="truncate text-xs text-muted-foreground">
								{activityText}
								{job?.tier ? ` · tier: ${job.tier}` : ""}
							</div>
						</div>
					</div>
					<div className="flex shrink-0 items-center gap-2">
						<span
							data-testid="paper-parse-elapsed"
							className="font-ui text-xs tabular-nums text-muted-foreground"
						>
							{elapsedText}
						</span>
						<button
							type="button"
							data-testid="paper-cancel-parse"
							disabled={busy}
							onClick={onCancel}
							className="shrink-0 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent disabled:opacity-50 cursor-pointer"
						>
							取消解析
						</button>
					</div>
				</div>
				<div
					role="progressbar"
					data-testid="paper-parse-progress"
					aria-label="主论文解析进度"
					aria-valuemin={0}
					aria-valuemax={100}
					{...(progressPercent !== null ? { "aria-valuenow": progressPercent } : {})}
					className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
				>
					{progressPercent !== null ? (
						<div
							className="h-full rounded-full bg-primary transition-[width] duration-300"
							style={{ width: `${progressPercent}%` }}
						/>
					) : (
						<div className="h-full w-1/3 animate-pulse rounded-full bg-primary/70" />
					)}
				</div>
			</div>
		);
	}

	if (paper.status === "error") {
		return (
			<div
				data-testid="paper-error-banner"
				role="alert"
				className="mx-auto my-3 flex w-full max-w-[46rem] flex-col gap-2.5 rounded-xl border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm"
			>
				<div className="flex items-start gap-2 text-destructive">
					<XCircleIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
					<div className="min-w-0 flex-1">
						<div className="font-medium">主论文解析失败</div>
						<div className="mt-0.5 text-xs text-destructive/90">
							{paper.error || "MinerU 解析未能完成，请重试或更换主论文。"}
						</div>
					</div>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					<button
						type="button"
						data-testid="paper-retry-parse"
						disabled={busy}
						onClick={onRetry}
						className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent disabled:opacity-50 cursor-pointer"
					>
						<RefreshCwIcon className="size-3.5" aria-hidden="true" />
						重试解析
					</button>
					{!readingStarted && (
						<button
							type="button"
							data-testid="paper-replace-open"
							disabled={busy}
							onClick={() => setReplacing((v) => !v)}
							className="rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent disabled:opacity-50 cursor-pointer"
						>
							更换主论文
						</button>
					)}
				</div>
				{!readingStarted && replacing && (
					<div className="pt-1">
						<PaperPickerControl
							selected={null}
							onSelect={(selected) => {
								setReplacing(false);
								onReplace(selected);
							}}
							onClear={() => setReplacing(false)}
						/>
					</div>
				)}
			</div>
		);
	}

	return null;
}

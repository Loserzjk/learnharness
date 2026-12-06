"use client";

import { useState } from "react";
import { BookMarkedIcon, ExternalLinkIcon, FolderOpenIcon, RefreshCwIcon, XIcon } from "lucide-react";
import type { ObsidianSyncConflict, ObsidianSyncReport } from "@/src/core";

export function ObsidianSyncControl() {
	const [syncing, setSyncing] = useState(false);
	const [report, setReport] = useState<ObsidianSyncReport | null>(null);
	const [keptLocalIds, setKeptLocalIds] = useState<Set<string>>(new Set());
	const [error, setError] = useState<string | null>(null);
	const [openError, setOpenError] = useState<string | null>(null);

	async function runSync(forceRefreshIds?: string[]) {
		setSyncing(true);
		setError(null);
		try {
			const res = await fetch("/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					scope: "all",
					...(forceRefreshIds && forceRefreshIds.length > 0 ? { forceRefreshIds } : {}),
				}),
			});
			const data = (await res.json()) as ObsidianSyncReport | { ok: false; error?: string };
			if (!res.ok || !data.ok) {
				setError((data as { error?: string }).error || "同步失败，请先在设置中配置有效的 Obsidian 同步库。");
				return;
			}
			setReport(data);
			if (!forceRefreshIds) {
				setKeptLocalIds(new Set());
			}
		} catch {
			setError("同步请求失败，请检查网络连接或服务状态。");
		} finally {
			setSyncing(false);
		}
	}

	async function openTarget(action: "folder" | "obsidian", relativePath?: string) {
		setOpenError(null);
		try {
			const res = await fetch("/api/obsidian/open", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action, ...(relativePath ? { relativePath } : {}) }),
			});
			if (!res.ok) {
				const data = (await res.json().catch(() => ({}))) as { error?: string };
				setOpenError(data.error || "打开失败");
			}
		} catch {
			setOpenError("无法打开目标位置");
		}
	}

	const unresolvedConflicts: ObsidianSyncConflict[] = report
		? report.conflicts.filter((c) => !keptLocalIds.has(c.lhId))
		: [];

	return (
		<div className="relative flex items-center gap-1.5">
			<button
				type="button"
				data-testid="obsidian-sync-all"
				disabled={syncing}
				onClick={() => void runSync()}
				className="flex h-8 items-center gap-1.5 rounded-xl border bg-card/85 px-3 text-xs text-foreground shadow-lg backdrop-blur transition-colors hover:bg-accent disabled:opacity-50"
			>
				<BookMarkedIcon className="size-3.5" />
				<span>{syncing ? "同步中…" : "同步全部到 Obsidian"}</span>
			</button>

			{(report || error) && (
				<div
					data-testid="obsidian-sync-report"
					className="absolute right-0 top-full z-50 mt-2 w-96 max-w-[90vw] rounded-xl border border-border bg-card p-3.5 text-xs shadow-xl"
				>
					<div className="mb-2 flex items-center justify-between gap-2">
						<span className="font-medium text-foreground">Obsidian 同步结果</span>
						<button
							type="button"
							aria-label="关闭同步报告"
							onClick={() => {
								setReport(null);
								setError(null);
								setOpenError(null);
							}}
							className="rounded-sm p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
						>
							<XIcon className="size-3.5" />
						</button>
					</div>

					{error && <p className="mb-2 text-destructive">{error}</p>}
					{openError && <p className="mb-2 text-destructive">{openError}</p>}

					{report && (
						<div className="flex flex-col gap-2.5">
							<div className="grid grid-cols-4 gap-1.5 rounded-md border border-border/60 bg-background/60 p-2 text-center">
								<div>
									<div className="text-muted-foreground">新增</div>
									<div className="font-medium text-emerald-500">{report.created.length}</div>
								</div>
								<div>
									<div className="text-muted-foreground">更新</div>
									<div className="font-medium text-blue-500">{report.updated.length}</div>
								</div>
								<div>
									<div className="text-muted-foreground">跳过</div>
									<div className="font-medium text-muted-foreground">{report.skipped.length}</div>
								</div>
								<div>
									<div className="text-muted-foreground">冲突</div>
									<div className="font-medium text-amber-500">{unresolvedConflicts.length}</div>
								</div>
							</div>

							<div className="max-h-40 space-y-1.5 overflow-y-auto">
								{report.created.map((item) => (
									<div key={`c-${item.lhId}`} className="truncate text-emerald-500">
										+ {item.relativePath}
									</div>
								))}
								{report.updated.map((item) => (
									<div key={`u-${item.lhId}`} className="truncate text-blue-500">
										~ {item.relativePath}
									</div>
								))}
								{report.skipped.map((item) => (
									<div key={`s-${item.lhId}`} className="truncate text-muted-foreground">
										= {item.relativePath}
									</div>
								))}
							</div>

							{unresolvedConflicts.length > 0 && (
								<div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-2">
									<div className="flex items-center justify-between gap-2">
										<span className="font-medium text-amber-500">检测到托管区冲突</span>
										<div className="flex items-center gap-1">
											<button
												type="button"
												data-testid="obsidian-keep-all-local"
												onClick={() =>
													setKeptLocalIds((prev) => new Set([...prev, ...unresolvedConflicts.map((c) => c.lhId)]))
												}
												className="rounded-sm border border-border px-1.5 py-0.5 text-[11px] hover:bg-accent"
											>
												全部保留本地
											</button>
											<button
												type="button"
												data-testid="obsidian-force-refresh-all"
												disabled={syncing}
												onClick={() => void runSync(unresolvedConflicts.map((c) => c.lhId))}
												className="rounded-sm border border-amber-500/50 px-1.5 py-0.5 text-[11px] text-amber-500 hover:bg-amber-500/10"
											>
												全部强制刷新
											</button>
										</div>
									</div>
									{unresolvedConflicts.map((conflict) => (
										<div key={conflict.lhId} className="space-y-1 border-t border-border/50 pt-1.5">
											<div className="truncate font-medium text-foreground">{conflict.relativePath}</div>
											<div className="text-[11px] text-muted-foreground">{conflict.reason}</div>
											<div className="flex items-center gap-1.5">
												<button
													type="button"
													data-testid={`obsidian-keep-local-${conflict.lhId}`}
													onClick={() => setKeptLocalIds((prev) => new Set([...prev, conflict.lhId]))}
													className="rounded-sm border border-border px-2 py-0.5 text-[11px] hover:bg-accent"
												>
													保留本地
												</button>
												<button
													type="button"
													data-testid={`obsidian-force-refresh-${conflict.lhId}`}
													disabled={syncing}
													onClick={() => void runSync([conflict.lhId])}
													className="flex items-center gap-1 rounded-sm border border-amber-500/50 px-2 py-0.5 text-[11px] text-amber-500 hover:bg-amber-500/10"
												>
													<RefreshCwIcon className="size-3" />
													强制刷新托管区
												</button>
											</div>
										</div>
									))}
								</div>
							)}

							<div className="flex items-center justify-end gap-2 border-t border-border/60 pt-2">
								<button
									type="button"
									data-testid="obsidian-open-folder"
									onClick={() => void openTarget("folder")}
									className="flex items-center gap-1 rounded-sm border border-border px-2.5 py-1 hover:bg-accent"
								>
									<FolderOpenIcon className="size-3.5" />
									打开同步目录
								</button>
								<button
									type="button"
									data-testid="obsidian-open-app"
									onClick={() => void openTarget("obsidian")}
									className="flex items-center gap-1 rounded-sm border border-border bg-accent px-2.5 py-1 hover:bg-accent/80"
								>
									<ExternalLinkIcon className="size-3.5" />
									在 Obsidian 中打开
								</button>
							</div>
						</div>
					)}
				</div>
			)}
		</div>
	);
}

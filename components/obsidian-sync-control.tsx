"use client";

import { useState } from "react";
import { BookMarkedIcon, ChevronDownIcon, DownloadIcon, ExternalLinkIcon, FolderOpenIcon, RefreshCwIcon, XIcon } from "lucide-react";
import type { ObsidianSyncConflict, ObsidianSyncReport } from "@/src/core";

function ObsidianSyncReportPopover({
	report,
	error,
	openError,
	syncing,
	unresolvedConflicts,
	onClose,
	onKeepLocal,
	onKeepAllLocal,
	onForceRefresh,
	onOpenTarget,
}: {
	report: ObsidianSyncReport | null;
	error: string | null;
	openError: string | null;
	syncing: boolean;
	unresolvedConflicts: ObsidianSyncConflict[];
	onClose: () => void;
	onKeepLocal: (lhId: string) => void;
	onKeepAllLocal: () => void;
	onForceRefresh: (ids: string[]) => void;
	onOpenTarget: (action: "folder" | "obsidian", relativePath?: string) => void;
}) {
	const archivedItems = report?.archived ?? [];

	return (
		<div
			data-testid="obsidian-sync-report"
			className="absolute right-0 top-full z-50 mt-2 w-96 max-w-[90vw] rounded-xl border border-border bg-card p-3.5 text-xs shadow-xl"
		>
			<div className="mb-2 flex items-center justify-between gap-2">
				<span className="font-medium text-foreground">Obsidian 同步结果</span>
				<button
					type="button"
					aria-label="关闭同步报告"
					onClick={onClose}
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
						{archivedItems.map((item) => (
							<div key={`a-${item.lhId}`} className="truncate text-amber-500/90">
								归档保留: {item.relativePath}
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
										onClick={onKeepAllLocal}
										className="rounded-sm border border-border px-1.5 py-0.5 text-[11px] hover:bg-accent"
									>
										全部保留本地
									</button>
									<button
										type="button"
										data-testid="obsidian-force-refresh-all"
										disabled={syncing}
										onClick={() => onForceRefresh(unresolvedConflicts.map((c) => c.lhId))}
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
											onClick={() => onKeepLocal(conflict.lhId)}
											className="rounded-sm border border-border px-2 py-0.5 text-[11px] hover:bg-accent"
										>
											保留本地
										</button>
										<button
											type="button"
											data-testid={`obsidian-force-refresh-${conflict.lhId}`}
											disabled={syncing}
											onClick={() => onForceRefresh([conflict.lhId])}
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
							onClick={() => onOpenTarget("folder")}
							className="flex items-center gap-1 rounded-sm border border-border px-2.5 py-1 hover:bg-accent"
						>
							<FolderOpenIcon className="size-3.5" />
							打开同步目录
						</button>
						<button
							type="button"
							data-testid="obsidian-open-app"
							onClick={() => onOpenTarget("obsidian")}
							className="flex items-center gap-1 rounded-sm border border-border bg-accent px-2.5 py-1 hover:bg-accent/80"
						>
							<ExternalLinkIcon className="size-3.5" />
							在 Obsidian 中打开
						</button>
					</div>
				</div>
			)}
		</div>
	);
}

function useObsidianSyncState(scope: "all" | "folder" | "chat", targetId?: string) {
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
					scope,
					...(targetId ? { targetId } : {}),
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

	const clear = () => {
		setReport(null);
		setError(null);
		setOpenError(null);
	};

	return {
		syncing,
		report,
		error,
		openError,
		unresolvedConflicts,
		setKeptLocalIds,
		runSync,
		openTarget,
		clear,
	};
}

export function ObsidianSyncControl() {
	const state = useObsidianSyncState("all");

	return (
		<div className="relative flex items-center gap-1.5">
			<button
				type="button"
				data-testid="obsidian-sync-all"
				disabled={state.syncing}
				onClick={() => void state.runSync()}
				className="flex h-8 items-center gap-1.5 rounded-xl border bg-card/85 px-3 text-xs text-foreground shadow-lg backdrop-blur transition-colors hover:bg-accent disabled:opacity-50"
			>
				<BookMarkedIcon className="size-3.5" />
				<span>{state.syncing ? "同步中…" : "同步全部到 Obsidian"}</span>
			</button>

			{(state.report || state.error) && (
				<ObsidianSyncReportPopover
					report={state.report}
					error={state.error}
					openError={state.openError}
					syncing={state.syncing}
					unresolvedConflicts={state.unresolvedConflicts}
					onClose={state.clear}
					onKeepLocal={(id) => state.setKeptLocalIds((prev) => new Set([...prev, id]))}
					onKeepAllLocal={() =>
						state.setKeptLocalIds((prev) => new Set([...prev, ...state.unresolvedConflicts.map((c) => c.lhId)]))
					}
					onForceRefresh={(ids) => void state.runSync(ids)}
					onOpenTarget={(action, rel) => void state.openTarget(action, rel)}
				/>
			)}
		</div>
	);
}

/** 会话顶栏导出菜单：提供「同步当前会话到 Obsidian」与原有的单文件纯 Markdown 快速下载入口。 */
export function SessionExportMenu({ chatId }: { chatId: string }) {
	const [menuOpen, setMenuOpen] = useState(false);
	const state = useObsidianSyncState("chat", chatId);

	return (
		<div className="lh-no-drag relative flex items-center">
			<button
				type="button"
				data-testid="session-export-menu-trigger"
				disabled={state.syncing}
				onClick={() => setMenuOpen((prev) => !prev)}
				className="flex h-7 items-center gap-1 rounded-full border border-border/80 px-2.5 text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground disabled:opacity-50"
			>
				<BookMarkedIcon className="size-3" />
				<span>{state.syncing ? "同步中…" : "导出"}</span>
				<ChevronDownIcon className="size-3 opacity-70" />
			</button>

			{menuOpen && (
				<div
					data-testid="session-export-menu"
					className="absolute right-0 top-full z-50 mt-1.5 flex w-52 flex-col gap-0.5 rounded-xl border border-border bg-card p-1.5 text-xs shadow-xl"
				>
					<button
						type="button"
						data-testid="session-sync-obsidian"
						onClick={() => {
							setMenuOpen(false);
							void state.runSync();
						}}
						className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
					>
						<BookMarkedIcon className="size-3.5 shrink-0" />
						<span>同步当前会话到 Obsidian</span>
					</button>
					<a
						data-testid="session-export-markdown"
						href={`/api/chats/${encodeURIComponent(chatId)}/markdown`}
						download=""
						onClick={() => setMenuOpen(false)}
						className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
					>
						<DownloadIcon className="size-3.5 shrink-0" />
						<span>下载纯 Markdown</span>
					</a>
				</div>
			)}

			{(state.report || state.error) && (
				<ObsidianSyncReportPopover
					report={state.report}
					error={state.error}
					openError={state.openError}
					syncing={state.syncing}
					unresolvedConflicts={state.unresolvedConflicts}
					onClose={state.clear}
					onKeepLocal={(id) => state.setKeptLocalIds((prev) => new Set([...prev, id]))}
					onKeepAllLocal={() =>
						state.setKeptLocalIds((prev) => new Set([...prev, ...state.unresolvedConflicts.map((c) => c.lhId)]))
					}
					onForceRefresh={(ids) => void state.runSync(ids)}
					onOpenTarget={(action, rel) => void state.openTarget(action, rel)}
				/>
			)}
		</div>
	);
}

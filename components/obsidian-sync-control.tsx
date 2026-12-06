"use client";

import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	type KeyboardEvent as ReactKeyboardEvent,
	type RefObject,
} from "react";
import {
	BookMarkedIcon,
	ChevronDownIcon,
	DownloadIcon,
	ExternalLinkIcon,
	FolderOpenIcon,
	RefreshCwIcon,
	SparklesIcon,
	XIcon,
} from "lucide-react";
import type {
	ObsidianDeepenPreflight,
	ObsidianDeepenRunReport,
	ObsidianDeepenScope,
	ObsidianSyncConflict,
	ObsidianSyncReport,
} from "@/src/core";
import { HostDialog, INTERACTION_LAYER_Z_BASE } from "./host-dialog";
import {
	useInteractionLayer,
	useOptionalInteractionLayers,
	type CloseOutcome,
	type CloseReason,
	type InteractionLayersController,
} from "./interaction-layers";

function parseContentDispositionFilename(header: string | null): string | null {
	if (!header) return null;
	const utf8Match = /filename\*\s*=\s*UTF-8''([^;\n]+)/i.exec(header);
	if (utf8Match?.[1]) {
		try {
			return decodeURIComponent(utf8Match[1].trim());
		} catch {
			// fall through
		}
	}
	const basicMatch = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i.exec(header);
	const raw = basicMatch?.[1] || basicMatch?.[2];
	return raw ? raw.trim() : null;
}

export async function downloadObsidianZip(
	scope: "all" | "folder" | "chat",
	targetId?: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
	try {
		const res = await fetch("/api/obsidian/export", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ scope, ...(targetId ? { targetId } : {}) }),
		});
		if (!res.ok) {
			const data = (await res.json().catch(() => ({}))) as { error?: string };
			return { ok: false, error: data.error || "导出离线 ZIP 包失败。" };
		}
		const filename =
			parseContentDispositionFilename(res.headers.get("content-disposition")) ||
			`LearnHarness-Obsidian-${scope}.zip`;
		const blob = await res.blob();
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = filename;
		document.body.appendChild(a);
		a.click();
		a.remove();
		URL.revokeObjectURL(url);
		return { ok: true };
	} catch {
		return { ok: false, error: "导出离线 ZIP 包失败，请检查网络连接或服务状态。" };
	}
}

function useObsidianZipExport(scope: "all" | "folder" | "chat", targetId?: string) {
	const [exporting, setExporting] = useState(false);
	const [exportError, setExportError] = useState<string | null>(null);

	const runExport = useCallback(async () => {
		setExporting(true);
		setExportError(null);
		const res = await downloadObsidianZip(scope, targetId);
		if (!res.ok) {
			setExportError(res.error);
		}
		setExporting(false);
	}, [scope, targetId]);

	return {
		exporting,
		exportError,
		clearExportError: () => setExportError(null),
		runExport,
	};
}

function MountedPopupLayer({
	rootRef,
	anchorRef,
	enabled,
	onClose,
	onOrder,
}: {
	rootRef: RefObject<HTMLElement | null>;
	anchorRef?: RefObject<HTMLElement | null>;
	enabled: boolean;
	onClose: (reason: CloseReason) => CloseOutcome | void;
	onOrder?: (order: number) => void;
}) {
	const layer = useInteractionLayer({ kind: "popup", enabled, rootRef, anchorRef, onClose });
	useLayoutEffect(() => {
		onOrder?.(enabled ? layer.order : 0);
	}, [enabled, layer.order, onOrder]);
	return null;
}

function OptionalPopupLayer({
	controller,
	rootRef,
	anchorRef,
	enabled,
	onClose,
	onOrder,
}: {
	controller: InteractionLayersController | null;
	rootRef: RefObject<HTMLElement | null>;
	anchorRef?: RefObject<HTMLElement | null>;
	enabled: boolean;
	onClose: (reason: CloseReason) => CloseOutcome | void;
	onOrder?: (order: number) => void;
}) {
	if (!controller || !enabled) return null;
	return (
		<MountedPopupLayer
			rootRef={rootRef}
			anchorRef={anchorRef}
			enabled={enabled}
			onClose={onClose}
			onOrder={onOrder}
		/>
	);
}

function useOptionalOutsideDismiss(
	insideRef: RefObject<HTMLElement | null>,
	panelRef: RefObject<HTMLElement | null>,
	open: boolean,
	controller: InteractionLayersController | null,
	onDismiss: () => void,
) {
	const dismissRef = useRef(onDismiss);
	dismissRef.current = onDismiss;
	useEffect(() => {
		if (!open) return;
		const onPointerDown = (event: PointerEvent) => {
			if (controller && !controller.isElementEligible(panelRef.current)) return;
			if (insideRef.current && !insideRef.current.contains(event.target as Node)) {
				dismissRef.current();
			}
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [open, controller, insideRef, panelRef]);
}

function ObsidianZipExportErrorAlert({
	error,
	onClose,
	widthClass = "w-80",
}: {
	error: string | null;
	onClose: () => void;
	widthClass?: string;
}) {
	if (!error) return null;
	return (
		<div
			role="alert"
			data-testid="obsidian-export-zip-error"
			className={`absolute right-0 top-full z-50 mt-2 flex ${widthClass} max-w-[90vw] items-start justify-between gap-2 rounded-xl border border-destructive/40 bg-card p-3 text-xs text-destructive shadow-xl`}
		>
			<span>{error}</span>
			<button
				type="button"
				aria-label="关闭导出错误提示"
				onClick={onClose}
				className="rounded-sm p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
			>
				<XIcon className="size-3.5" />
			</button>
		</div>
	);
}

function ObsidianSyncReportPopover({
	anchorRef,
	containerRef,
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
	anchorRef?: RefObject<HTMLElement | null>;
	containerRef: RefObject<HTMLElement | null>;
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
	const reportRef = useRef<HTMLDivElement>(null);
	const controller = useOptionalInteractionLayers();
	const [layerOrder, setLayerOrder] = useState(0);

	useOptionalOutsideDismiss(containerRef, reportRef, true, controller, onClose);

	const handleLayerClose = useCallback(
		(reason: CloseReason): CloseOutcome => {
			onClose();
			if (reason === "escape" && controller?.isPopupOrigin(anchorRef?.current ?? null)) {
				anchorRef?.current?.focus({ preventScroll: true });
			}
			return "closed";
		},
		[onClose, controller, anchorRef],
	);

	return (
		<div
			ref={reportRef}
			data-testid="obsidian-sync-report"
			style={layerOrder > 0 ? { zIndex: INTERACTION_LAYER_Z_BASE + layerOrder } : undefined}
			className="absolute right-0 top-full z-50 mt-2 w-96 max-w-[90vw] rounded-xl border border-border bg-card p-3.5 text-xs shadow-xl"
		>
			<OptionalPopupLayer
				controller={controller}
				rootRef={reportRef}
				anchorRef={anchorRef ?? containerRef}
				enabled
				onClose={handleLayerClose}
				onOrder={setLayerOrder}
			/>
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

	const defaultObsidianPath = (() => {
		if (scope === "chat" && targetId && report) {
			const chatLhId = `chat:${targetId}`;
			const match = [...report.created, ...report.updated, ...report.skipped, ...(report.archived ?? [])].find(
				(item) => item.lhId === chatLhId,
			);
			if (match?.relativePath) return match.relativePath;
		}
		return "00-总览索引.md";
	})();

	async function openTarget(action: "folder" | "obsidian", relativePath?: string) {
		setOpenError(null);
		const effectiveRelativePath = action === "obsidian" ? relativePath || defaultObsidianPath : relativePath;
		try {
			const res = await fetch("/api/obsidian/open", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action, ...(effectiveRelativePath ? { relativePath: effectiveRelativePath } : {}) }),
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

export interface ObsidianDeepenController {
	dialogOpen: boolean;
	scope: ObsidianDeepenScope;
	targetId?: string;
	targetLabel?: string;
	redeepen: boolean;
	loadingPreflight: boolean;
	preflight: ObsidianDeepenPreflight | null;
	running: boolean;
	report: ObsidianDeepenRunReport | null;
	error: { message: string; code?: string } | null;
	openDeepen: (scope: ObsidianDeepenScope, targetId?: string, targetLabel?: string) => void;
	toggleRedeep: (next: boolean) => void;
	confirmDeepen: () => Promise<void>;
	close: () => void;
}

export function useObsidianDeepenController(): ObsidianDeepenController {
	const [dialogOpen, setDialogOpen] = useState(false);
	const [scope, setScope] = useState<ObsidianDeepenScope>("all");
	const [targetId, setTargetId] = useState<string | undefined>(undefined);
	const [targetLabel, setTargetLabel] = useState<string | undefined>(undefined);
	const [redeepen, setRedeep] = useState(false);
	const [loadingPreflight, setLoadingPreflight] = useState(false);
	const [preflight, setPreflight] = useState<ObsidianDeepenPreflight | null>(null);
	const [running, setRunning] = useState(false);
	const [report, setReport] = useState<ObsidianDeepenRunReport | null>(null);
	const [error, setError] = useState<{ message: string; code?: string } | null>(null);

	const loadPreflight = useCallback(
		async (nextScope: ObsidianDeepenScope, nextTargetId: string | undefined, nextRedeep: boolean) => {
			setLoadingPreflight(true);
			setError(null);
			try {
				const params = new URLSearchParams({
					scope: nextScope,
					redeepen: String(nextRedeep),
				});
				if (nextTargetId) params.set("targetId", nextTargetId);
				const res = await fetch(`/api/obsidian/deepen?${params.toString()}`);
				const data = (await res.json().catch(() => ({}))) as
					| ObsidianDeepenPreflight
					| { ok?: false; code?: string; error?: string };
				if (!res.ok || ("ok" in data && data.ok === false)) {
					setPreflight(null);
					setError({
						message: ("error" in data && data.error) || "获取原子笔记深化预检信息失败。",
						code: "code" in data ? data.code : undefined,
					});
					return;
				}
				setPreflight(data as ObsidianDeepenPreflight);
			} catch {
				setPreflight(null);
				setError({ message: "无法连接服务端获取预检信息。" });
			} finally {
				setLoadingPreflight(false);
			}
		},
		[],
	);

	const openDeepen = useCallback(
		(nextScope: ObsidianDeepenScope, nextTargetId?: string, nextTargetLabel?: string) => {
			setScope(nextScope);
			setTargetId(nextTargetId);
			setTargetLabel(nextTargetLabel);
			setRedeep(false);
			setPreflight(null);
			setReport(null);
			setError(null);
			setDialogOpen(true);
			void loadPreflight(nextScope, nextTargetId, false);
		},
		[loadPreflight],
	);

	const toggleRedeep = useCallback(
		(next: boolean) => {
			setRedeep(next);
			void loadPreflight(scope, targetId, next);
		},
		[loadPreflight, scope, targetId],
	);

	const confirmDeepen = useCallback(async () => {
		setRunning(true);
		setError(null);
		try {
			const res = await fetch("/api/obsidian/deepen", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					scope,
					...(targetId ? { targetId } : {}),
					redeepen,
				}),
			});
			const data = (await res.json().catch(() => ({}))) as
				| ObsidianDeepenRunReport
				| { ok?: false; code?: string; error?: string };
			if (!res.ok || !("ok" in data) || !data.ok) {
				setError({
					message: ("error" in data && data.error) || "原子笔记 AI 深化失败。",
					code: "code" in data ? data.code : undefined,
				});
				return;
			}
			setReport(data);
		} catch {
			setError({ message: "AI 深化请求失败，请检查网络连接或模型配置。" });
		} finally {
			setRunning(false);
		}
	}, [redeepen, scope, targetId]);

	const close = useCallback(() => {
		if (running) return;
		setDialogOpen(false);
		setReport(null);
		setError(null);
	}, [running]);

	return {
		dialogOpen,
		scope,
		targetId,
		targetLabel,
		redeepen,
		loadingPreflight,
		preflight,
		running,
		report,
		error,
		openDeepen,
		toggleRedeep,
		confirmDeepen,
		close,
	};
}

export function ObsidianDeepenDialog({ controller }: { controller: ObsidianDeepenController }) {
	const {
		dialogOpen,
		scope,
		targetLabel,
		redeepen,
		loadingPreflight,
		preflight,
		running,
		report,
		error,
		toggleRedeep,
		confirmDeepen,
		close,
	} = controller;

	const scopeLabel =
		scope === "all"
			? targetLabel || "全库知识图谱"
			: scope === "folder"
				? `文件夹：${targetLabel || "选定文件夹"}`
				: `当前会话：${targetLabel || "当前学习记录"}`;

	const isByokError = error?.code === "models_not_configured" || error?.code === "provider_key_missing";

	return (
		<HostDialog
			open={dialogOpen}
			aria-label="原子笔记 AI 深化确认"
			onClose={() => {
				if (running) return "blocked";
				close();
				return "closed";
			}}
			backdropProps={{
				className: "fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs",
			}}
			frame={
				<div
					data-testid="obsidian-deepen-dialog"
					className="w-full max-w-md rounded-xl border border-border bg-card p-4 text-xs text-card-foreground shadow-2xl"
				/>
			}
		>
				<div className="mb-3 flex items-center justify-between gap-2">
					<div className="flex items-center gap-1.5 font-medium text-sm text-foreground">
						<SparklesIcon className="size-4 text-primary" />
						<span>原子笔记 AI 深化</span>
					</div>
					<button
						type="button"
						aria-label="关闭深化弹窗"
						disabled={running}
						onClick={close}
						className="rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
					>
						<XIcon className="size-4" />
					</button>
				</div>

				<div className="mb-3 rounded-md border border-border/60 bg-background/60 px-3 py-2 text-muted-foreground">
					<div>
						<span className="font-medium text-foreground">范围：</span>
						{scopeLabel}
					</div>
					<div className="mt-0.5 text-[11px]">
						按需调用后台深化模型并本地持久化；普通 Obsidian 同步仍保持 100% 零模型离线执行。
					</div>
				</div>

				{error && (
					<div
						role="alert"
						data-testid="obsidian-deepen-error"
						className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-destructive"
					>
						<div className="font-medium">{error.message}</div>
						{isByokError && (
							<div className="mt-1 text-[11px] text-destructive/90">
								请前往「设置 → Obsidian / Models / Keys」配置默认或原子笔记深化模型与对应 API Key（不进行静默回退）。
							</div>
						)}
					</div>
				)}

				{!report && (
					<div data-testid="obsidian-deepen-preflight" className="flex flex-col gap-3">
						{loadingPreflight && !preflight ? (
							<div className="py-4 text-center text-muted-foreground">正在统计范围命题预检信息…</div>
						) : preflight ? (
							<>
								<div className="grid grid-cols-3 gap-2 rounded-md border border-border/60 bg-background/60 p-2.5 text-center">
									<div>
										<div className="text-muted-foreground">范围内命题</div>
										<div className="mt-0.5 text-sm font-medium text-foreground">
											{preflight.totalInScope}
										</div>
									</div>
									<div>
										<div className="text-muted-foreground">待深化</div>
										<div
											data-testid="obsidian-deepen-to-deepen-count"
											className="mt-0.5 text-sm font-medium text-primary"
										>
											{preflight.toDeepenCount}
										</div>
									</div>
									<div>
										<div className="text-muted-foreground">已深化跳过</div>
										<div
											data-testid="obsidian-deepen-skipped-count"
											className="mt-0.5 text-sm font-medium text-muted-foreground"
										>
											{preflight.skippedCount}
										</div>
									</div>
								</div>

								{preflight.newSourcesHintCount > 0 && (
									<div
										data-testid="obsidian-deepen-new-sources-hint"
										className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-amber-600 dark:text-amber-400"
									>
										检测到 <strong>{preflight.newSourcesHintCount}</strong> 条已深化命题自上次深化后新增了来源、练习或薄弱点（
										{preflight.newSourcesNodeNames.slice(0, 4).join("、")}
										{preflight.newSourcesNodeNames.length > 4 ? " 等" : ""}），建议勾选下方开关以重新深化刷新。
									</div>
								)}

								<div className="flex items-center justify-between gap-2 rounded-md border border-border/60 px-3 py-2">
									<span className="text-foreground">重新深化已深化命题</span>
									<button
										type="button"
										role="switch"
										aria-checked={redeepen}
										aria-label="重新深化已深化命题"
										data-testid="obsidian-deepen-redeepen-toggle"
										disabled={loadingPreflight || running}
										onClick={() => toggleRedeep(!redeepen)}
										className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:opacity-40 ${
											redeepen ? "border-primary bg-primary" : "border-border bg-muted"
										}`}
									>
										<span
											className={`inline-block size-3.5 rounded-full bg-background shadow-xs transition-transform ${
												redeepen ? "translate-x-4" : "translate-x-0.5"
											}`}
										/>
									</button>
								</div>
							</>
						) : null}

						<div className="mt-1 flex items-center justify-end gap-2">
							<button
								type="button"
								data-testid="obsidian-deepen-cancel"
								disabled={running}
								onClick={close}
								className="h-7 rounded-md border border-border px-3 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
							>
								取消
							</button>
							<button
								type="button"
								data-testid="obsidian-deepen-confirm"
								disabled={loadingPreflight || running || !preflight || preflight.toDeepenCount === 0}
								onClick={() => void confirmDeepen()}
								className="flex h-7 items-center gap-1 rounded-md border border-primary/40 bg-primary px-3 font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-40"
							>
								{running ? (
									<>
										<RefreshCwIcon className="size-3 animate-spin" />
										<span>正在 AI 深化…</span>
									</>
								) : (
									<span>开始深化（{preflight?.toDeepenCount ?? 0}）</span>
								)}
							</button>
						</div>
					</div>
				)}

				{report && (
					<div data-testid="obsidian-deepen-report" className="flex flex-col gap-3">
						<div className="grid grid-cols-3 gap-2 rounded-md border border-border/60 bg-background/60 p-2.5 text-center">
							<div>
								<div className="text-muted-foreground">深化成功</div>
								<div className="mt-0.5 text-sm font-medium text-emerald-500">{report.deepenedCount}</div>
							</div>
							<div>
								<div className="text-muted-foreground">已跳过</div>
								<div className="mt-0.5 text-sm font-medium text-muted-foreground">{report.skippedCount}</div>
							</div>
							<div>
								<div className="text-muted-foreground">失败（已隔离）</div>
								<div className="mt-0.5 text-sm font-medium text-destructive">{report.failedCount}</div>
							</div>
						</div>

						{report.deepened.length > 0 && (
							<div className="max-h-28 space-y-1 overflow-y-auto rounded-md border border-border/60 p-2">
								{report.deepened.map((item) => (
									<div key={item.nodeId} className="truncate text-emerald-600 dark:text-emerald-400">
										✓ {item.name}（{item.status === "redeepened" ? "已重新深化" : "已深化"}）
									</div>
								))}
							</div>
						)}

						{report.failed.length > 0 && (
							<div className="max-h-28 space-y-1 overflow-y-auto rounded-md border border-destructive/40 bg-destructive/5 p-2 text-destructive">
								<div className="font-medium">以下命题深化失败（已跳过，其余结果与基线图谱完好）：</div>
								{report.failed.map((f) => (
									<div key={f.nodeId} className="truncate">
										✕ {f.name}：{f.error}
									</div>
								))}
							</div>
						)}

						<div className="text-[11px] text-muted-foreground">
							深化成果已持久化至本地数据目录；后续执行任意离线或在线 Obsidian 同步时将自动合入原子笔记托管区并保留「## 我的笔记」。
						</div>

						<div className="flex justify-end">
							<button
								type="button"
								data-testid="obsidian-deepen-close"
								onClick={close}
								className="h-7 rounded-md border border-border bg-accent px-3 text-foreground hover:bg-accent/80"
							>
								完成
							</button>
						</div>
					</div>
				)}
		</HostDialog>
	);
}

export function ObsidianSyncControl() {
	const state = useObsidianSyncState("all");
	const deepen = useObsidianDeepenController();
	const zipExport = useObsidianZipExport("all");
	const containerRef = useRef<HTMLDivElement>(null);
	const syncTriggerRef = useRef<HTMLButtonElement>(null);

	return (
		<div ref={containerRef} className="relative flex items-center gap-1.5">
			<button
				ref={syncTriggerRef}
				type="button"
				data-testid="obsidian-sync-all"
				disabled={state.syncing}
				onClick={() => void state.runSync()}
				className="flex h-8 items-center gap-1.5 rounded-xl border bg-card/85 px-3 text-xs text-foreground shadow-lg backdrop-blur transition-colors hover:bg-accent disabled:opacity-50"
			>
				<BookMarkedIcon className="size-3.5" />
				<span>{state.syncing ? "同步中…" : "同步全部到 Obsidian"}</span>
			</button>

			<button
				type="button"
				data-testid="obsidian-export-zip-all"
				disabled={zipExport.exporting}
				onClick={() => void zipExport.runExport()}
				className="flex h-8 items-center gap-1.5 rounded-xl border bg-card/85 px-3 text-xs text-foreground shadow-lg backdrop-blur transition-colors hover:bg-accent disabled:opacity-50"
			>
				<DownloadIcon className="size-3.5" />
				<span>{zipExport.exporting ? "打包中…" : "导出离线 ZIP 包"}</span>
			</button>

			<button
				type="button"
				data-testid="obsidian-deepen-all"
				disabled={deepen.running}
				onClick={() => deepen.openDeepen("all", undefined, "全库知识图谱")}
				className="flex h-8 items-center gap-1.5 rounded-xl border bg-card/85 px-3 text-xs text-foreground shadow-lg backdrop-blur transition-colors hover:bg-accent disabled:opacity-50"
			>
				<SparklesIcon className="size-3.5 text-primary" />
				<span>{deepen.running ? "深化中…" : "AI 深化原子笔记"}</span>
			</button>

			<ObsidianZipExportErrorAlert
				error={zipExport.exportError}
				onClose={zipExport.clearExportError}
				widthClass="w-80"
			/>

			<ObsidianDeepenDialog controller={deepen} />

			{(state.report || state.error) && (
				<ObsidianSyncReportPopover
					anchorRef={syncTriggerRef}
					containerRef={containerRef}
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
	const [menuLayerOrder, setMenuLayerOrder] = useState(0);
	const state = useObsidianSyncState("chat", chatId);
	const deepen = useObsidianDeepenController();
	const zipExport = useObsidianZipExport("chat", chatId);
	const controller = useOptionalInteractionLayers();
	const containerRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const menuRef = useRef<HTMLDivElement>(null);

	useOptionalOutsideDismiss(containerRef, menuRef, menuOpen, controller, () => setMenuOpen(false));

	const handleMenuLayerClose = useCallback(
		(reason: CloseReason): CloseOutcome => {
			setMenuOpen(false);
			if (reason === "escape" && controller?.isPopupOrigin(triggerRef.current)) {
				triggerRef.current?.focus({ preventScroll: true });
			}
			return "closed";
		},
		[controller],
	);

	useEffect(() => {
		if (!menuOpen || !controller) return;
		menuRef.current?.focus({ preventScroll: true });
	}, [menuOpen, controller]);

	const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		if (controller && !controller.isElementEligible(menuRef.current)) return;
		const { key } = event;
		if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End") return;
		const items = Array.from(
			menuRef.current?.querySelectorAll<HTMLElement>("button:not([disabled]), a[href]") ?? [],
		);
		if (items.length === 0) return;
		event.preventDefault();
		if (key === "Home") {
			items[0]?.focus();
			return;
		}
		if (key === "End") {
			items[items.length - 1]?.focus();
			return;
		}
		const delta = key === "ArrowDown" ? 1 : -1;
		const idx = items.findIndex((item) => item === document.activeElement);
		const base = idx === -1 ? (delta > 0 ? -1 : 0) : idx;
		const next = (base + delta + items.length) % items.length;
		items[next]?.focus();
	};

	return (
		<div ref={containerRef} className="lh-no-drag relative flex items-center">
			<button
				ref={triggerRef}
				type="button"
				aria-haspopup="menu"
				aria-expanded={menuOpen}
				data-testid="session-export-menu-trigger"
				disabled={state.syncing || zipExport.exporting}
				onClick={() => setMenuOpen((prev) => !prev)}
				className="flex h-7 items-center gap-1 rounded-full border border-border/80 px-2.5 text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground disabled:opacity-50"
			>
				<BookMarkedIcon className="size-3" />
				<span>{state.syncing ? "同步中…" : zipExport.exporting ? "打包中…" : "导出"}</span>
				<ChevronDownIcon className="size-3 opacity-70" />
			</button>

			{menuOpen && (
				<div
					ref={menuRef}
					role="menu"
					tabIndex={-1}
					data-lh-menu=""
					data-testid="session-export-menu"
					onKeyDown={onMenuKeyDown}
					style={menuLayerOrder > 0 ? { zIndex: INTERACTION_LAYER_Z_BASE + menuLayerOrder } : undefined}
					className="absolute right-0 top-full z-50 mt-1.5 flex w-52 flex-col gap-0.5 rounded-xl border border-border bg-card p-1.5 text-xs shadow-xl outline-none"
				>
					<OptionalPopupLayer
						controller={controller}
						rootRef={menuRef}
						anchorRef={triggerRef}
						enabled={menuOpen}
						onClose={handleMenuLayerClose}
						onOrder={setMenuLayerOrder}
					/>
					<button
						type="button"
						role="menuitem"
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
					<button
						type="button"
						role="menuitem"
						data-testid="session-export-zip"
						onClick={() => {
							setMenuOpen(false);
							void zipExport.runExport();
						}}
						className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
					>
						<DownloadIcon className="size-3.5 shrink-0" />
						<span>导出离线 ZIP 包</span>
					</button>
					<button
						type="button"
						role="menuitem"
						data-testid="session-deepen-obsidian"
						onClick={() => {
							setMenuOpen(false);
							deepen.openDeepen("chat", chatId);
						}}
						className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
					>
						<SparklesIcon className="size-3.5 shrink-0 text-primary" />
						<span>AI 深化当前会话原子笔记</span>
					</button>
					<a
						role="menuitem"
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

			<ObsidianZipExportErrorAlert
				error={zipExport.exportError}
				onClose={zipExport.clearExportError}
				widthClass="w-72"
			/>

			{(state.report || state.error) && (
				<ObsidianSyncReportPopover
					anchorRef={triggerRef}
					containerRef={containerRef}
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

			<ObsidianDeepenDialog controller={deepen} />
		</div>
	);
}

"use client";

import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
	type ChangeEvent,
	type DragEvent,
	type ReactElement,
	type ReactNode,
} from "react";
import {
	AlertCircleIcon,
	CheckCircle2Icon,
	ClockIcon,
	CopyIcon,
	FileScanIcon,
	FolderOpenIcon,
	Loader2Icon,
	RotateCwIcon,
	SquareIcon,
	Trash2Icon,
	UploadIcon,
	XIcon,
} from "lucide-react";
import {
	MINERU_ALL_EXTENSIONS,
	MINERU_TIERS,
	directoryReferencePath,
	filePathLabel,
	formatMineruProgressLabel,
	isMineruSupportedPath,
	quoteFilePath,
	type MineruCacheEntrySummary,
	type MineruPathStatusEntry,
	type MineruPreparseJobSnapshot,
	type MineruPreparseSnapshot,
	type MineruTier,
} from "@/src/core";
import { useActivity } from "@/components/activity-dock";
import { HostDialog } from "@/components/host-dialog";
import { copyTextToClipboard, requestOpenMineruFolder } from "@/components/mineru-open-folder";
import { useInteractionLayers, type CloseOutcome } from "@/components/interaction-layers";
import { MenuShell } from "@/components/menu-shell";
import { useNotifyHub } from "@/components/server-events";
import { SettingsMenuTrigger } from "@/components/settings/controls";
import { useSettingsSaved } from "@/components/settings-signal";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/hint";

export const MINERU_ACCEPT = MINERU_ALL_EXTENSIONS.map((ext) => `.${ext}`).join(",");

const TIER_LABELS: Record<MineruTier, { label: string; hint: string }> = {
	flash: { label: "Flash", hint: "Fast extraction" },
	basic: { label: "Basic", hint: "ONNX layout + OCR" },
	standard: { label: "Standard", hint: "Full VLM parsing" },
	advanced: { label: "Advanced", hint: "Highest accuracy" },
};

export interface EnqueuePreparseResponse {
	ok: boolean;
	enqueued?: MineruPreparseJobSnapshot[];
	deduplicated?: MineruPreparseJobSnapshot[];
	skipped?: { path: string; reason: string }[];
	errors?: { path: string; error: string }[];
	truncated?: boolean;
	error?: string;
	reason?: string;
}

export interface MineruPreparseContextValue {
	open: boolean;
	openDialog: () => void;
	closeDialog: () => CloseOutcome;
	snapshot: MineruPreparseSnapshot | null;
	loading: boolean;
	loadError: string | null;
	statusVersion: number;
	refresh: () => Promise<void>;
	preparsePaths: (opts: {
		paths: string[];
		tier?: MineruTier;
		allowDirectories?: boolean;
		force?: boolean;
		source?: "manual" | "auto";
	}) => Promise<EnqueuePreparseResponse>;
	preparseUploads: (
		files: File[],
		opts?: { tier?: MineruTier; force?: boolean },
	) => Promise<EnqueuePreparseResponse>;
	abortJob: (jobId: string) => Promise<void>;
	clearFinished: () => Promise<void>;
	reparseCacheEntry: (cacheKey: string, tier?: MineruTier) => Promise<EnqueuePreparseResponse>;
	deleteCacheEntry: (cacheKey: string) => Promise<boolean>;
	queryPathStatuses: (paths: string[]) => Promise<Record<string, MineruPathStatusEntry>>;
	onOpenAgentSettings?: () => void;
}

const MineruPreparseContext = createContext<MineruPreparseContextValue | null>(null);

export function useOptionalMineruPreparse(): MineruPreparseContextValue | null {
	return useContext(MineruPreparseContext);
}

/** Parse pasted/typed paths (one per line), stripping optional Explorer quotes or chip backticks. */
export function parseManualPreparsePaths(raw: string): string[] {
	const out: string[] = [];
	for (const rawLine of raw.split(/\r?\n/)) {
		let line = rawLine.trim();
		if (!line) continue;
		if ((line.startsWith('"') && line.endsWith('"')) || (line.startsWith("'") && line.endsWith("'"))) {
			line = line.slice(1, -1).trim();
		} else if (line.startsWith("`") && line.endsWith("`")) {
			const stripped = line.replace(/^`+|`+$/g, "");
			line = stripped.startsWith(" ") && stripped.endsWith(" ") && /[^ ]/.test(stripped)
				? stripped.slice(1, -1).trim()
				: stripped.trim();
		}
		if (line) out.push(line);
	}
	return out;
}

const noSubscribe = () => () => {};
function useDesktopPaths(): boolean {
	return useSyncExternalStore(noSubscribe, () => Boolean(window.lh?.getPathForFile), () => false);
}

export function MineruPreparseProvider({
	children,
	onOpenAgentSettings,
}: {
	children: ReactNode;
	onOpenAgentSettings?: () => void;
}) {
	const interactions = useInteractionLayers();
	const hub = useNotifyHub();
	const layerId = useId();
	const [open, setOpen] = useState(false);
	const [snapshot, setSnapshot] = useState<MineruPreparseSnapshot | null>(null);
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [statusVersion, setStatusVersion] = useState(0);

	const openRef = useRef(open);
	openRef.current = open;
	const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

	const refresh = useCallback(async () => {
		setLoading(true);
		try {
			const res = await fetch("/api/mineru/preparse", { cache: "no-store" });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const data = (await res.json()) as MineruPreparseSnapshot;
			setSnapshot(data);
			setLoadError(null);
		} catch (err) {
			setLoadError(err instanceof Error ? err.message : "Could not load MinerU pre-parse state.");
		} finally {
			setLoading(false);
		}
	}, []);

	const refreshRef = useRef(refresh);
	refreshRef.current = refresh;

	useEffect(() => {
		if (open) void refresh();
	}, [open, refresh]);

	useEffect(() => {
		const bumpAndRefresh = () => {
			setStatusVersion((v) => v + 1);
			if (!openRef.current) return;
			if (debounceRef.current) clearTimeout(debounceRef.current);
			debounceRef.current = setTimeout(() => {
				debounceRef.current = undefined;
				void refreshRef.current();
			}, 120);
		};
		const offEvent = hub?.subscribe("mineru-changed", bumpAndRefresh);
		const offResync = hub?.onResync(() => {
			setStatusVersion((v) => v + 1);
			if (openRef.current) void refreshRef.current();
		});
		return () => {
			offEvent?.();
			offResync?.();
			if (debounceRef.current) {
				clearTimeout(debounceRef.current);
				debounceRef.current = undefined;
			}
		};
	}, [hub]);

	useSettingsSaved((section) => {
		if (section !== "agent") return;
		setStatusVersion((v) => v + 1);
		if (openRef.current) void refreshRef.current();
	});

	const openDialog = useCallback(() => {
		if (interactions.getLayer(layerId) && interactions.popTo(layerId) !== "closed") return;
		interactions.invalidateOpening();
		setOpen(true);
	}, [interactions, layerId]);

	const closeDialog = useCallback((): CloseOutcome => {
		setOpen(false);
		return "closed";
	}, []);

	const preparsePaths = useCallback<MineruPreparseContextValue["preparsePaths"]>(
		async (opts) => {
			const res = await fetch("/api/mineru/preparse", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(opts),
			});
			const data = (await res.json().catch(() => ({}))) as EnqueuePreparseResponse;
			if (!res.ok) {
				return { ok: false, error: data.error ?? `Request failed (${res.status})`, reason: data.reason };
			}
			setStatusVersion((v) => v + 1);
			if (openRef.current) void refreshRef.current();
			return data;
		},
		[],
	);

	const preparseUploads = useCallback<MineruPreparseContextValue["preparseUploads"]>(
		async (files, opts) => {
			const form = new FormData();
			for (const file of files) form.append("files", file);
			if (opts?.tier) form.append("tier", opts.tier);
			if (opts?.force) form.append("force", "true");
			const res = await fetch("/api/mineru/preparse", { method: "POST", body: form });
			const data = (await res.json().catch(() => ({}))) as EnqueuePreparseResponse;
			if (!res.ok) {
				return { ok: false, error: data.error ?? `Upload failed (${res.status})`, reason: data.reason };
			}
			setStatusVersion((v) => v + 1);
			if (openRef.current) void refreshRef.current();
			return data;
		},
		[],
	);

	const abortJob = useCallback(async (jobId: string) => {
		await fetch("/api/activity/abort", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ kind: "preparse", id: jobId }),
		}).catch(() => undefined);
		setStatusVersion((v) => v + 1);
		if (openRef.current) void refreshRef.current();
	}, []);

	const clearFinished = useCallback(async () => {
		await fetch("/api/mineru/preparse", { method: "DELETE" }).catch(() => undefined);
		if (openRef.current) void refreshRef.current();
	}, []);

	const reparseCacheEntry = useCallback<MineruPreparseContextValue["reparseCacheEntry"]>(
		async (cacheKey, tier) => {
			const res = await fetch("/api/mineru/preparse", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ reparseCacheKey: cacheKey, ...(tier ? { tier } : {}) }),
			});
			const data = (await res.json().catch(() => ({}))) as EnqueuePreparseResponse;
			if (!res.ok) {
				return { ok: false, error: data.error ?? `Re-parse failed (${res.status})`, reason: data.reason };
			}
			setStatusVersion((v) => v + 1);
			if (openRef.current) void refreshRef.current();
			return data;
		},
		[],
	);

	const deleteCacheEntry = useCallback(async (cacheKey: string): Promise<boolean> => {
		const res = await fetch(`/api/mineru/cache/${encodeURIComponent(cacheKey)}`, { method: "DELETE" });
		setStatusVersion((v) => v + 1);
		if (openRef.current) void refreshRef.current();
		return res.ok;
	}, []);

	const queryPathStatuses = useCallback(async (paths: string[]): Promise<Record<string, MineruPathStatusEntry>> => {
		if (paths.length === 0) return {};
		try {
			const res = await fetch("/api/mineru/status", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ paths }),
			});
			if (!res.ok) return {};
			const data = (await res.json()) as { statuses?: MineruPathStatusEntry[] };
			const out: Record<string, MineruPathStatusEntry> = {};
			for (const entry of data.statuses ?? []) out[entry.path] = entry;
			return out;
		} catch {
			return {};
		}
	}, []);

	const value = useMemo<MineruPreparseContextValue>(
		() => ({
			open,
			openDialog,
			closeDialog,
			snapshot,
			loading,
			loadError,
			statusVersion,
			refresh,
			preparsePaths,
			preparseUploads,
			abortJob,
			clearFinished,
			reparseCacheEntry,
			deleteCacheEntry,
			queryPathStatuses,
			onOpenAgentSettings,
		}),
		[
			open,
			openDialog,
			closeDialog,
			snapshot,
			loading,
			loadError,
			statusVersion,
			refresh,
			preparsePaths,
			preparseUploads,
			abortJob,
			clearFinished,
			reparseCacheEntry,
			deleteCacheEntry,
			queryPathStatuses,
			onOpenAgentSettings,
		],
	);

	return (
		<MineruPreparseContext.Provider value={value}>
			{children}
			{open && <MineruPreparseDialog layerId={layerId} value={value} />}
		</MineruPreparseContext.Provider>
	);
}

/** Top-right home toolbar entry button, styled alongside Chains and Extract files… */
export function MineruPreparseControl({ onOpen }: { onOpen?: () => void }) {
	const ctx = useOptionalMineruPreparse();
	const { feed } = useActivity();
	const activeCount = feed.preparses?.length ?? 0;
	const handleClick = onOpen ?? ctx?.openDialog;
	return (
		<div className="shrink-0 rounded-xl border bg-card/85 px-1 py-[3px] shadow-lg backdrop-blur">
			<Hint label="Pre-parse documents into MinerU cache" side="bottom">
				<button
					type="button"
					onClick={() => handleClick?.()}
					data-testid="open-mineru-preparse"
					className="flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs text-muted-foreground transition-colors hover:bg-accent"
				>
					<FileScanIcon className="size-3" />
					Pre-parse…
					{activeCount > 0 && (
						<span
							data-testid="mineru-preparse-active-count"
							className="inline-flex min-w-4 items-center justify-center rounded-full bg-accent px-1 font-ui text-[10px] tabular-nums text-foreground"
						>
							{activeCount}
						</span>
					)}
				</button>
			</Hint>
		</div>
	);
}

function MineruPreparseDialog({ layerId, value }: { layerId: string; value: MineruPreparseContextValue }) {
	return (
		<MineruPreparseDialogBody
			snapshot={value.snapshot}
			loading={value.loading}
			loadError={value.loadError}
			onClose={value.closeDialog}
			onRefresh={value.refresh}
			onPreparsePaths={value.preparsePaths}
			onPreparseUploads={value.preparseUploads}
			onAbortJob={value.abortJob}
			onClearFinished={value.clearFinished}
			onReparseCache={value.reparseCacheEntry}
			onDeleteCache={value.deleteCacheEntry}
			onOpenSettings={
				value.onOpenAgentSettings
					? () => {
							value.closeDialog();
							value.onOpenAgentSettings?.();
						}
					: undefined
			}
			renderFrame={(frame) => (
				<HostDialog
					open
					layerId={layerId}
					ownerId={null}
					onClose={value.closeDialog}
					frame={frame}
					aria-label="MinerU Pre-parse"
					backdropProps={{
						className: "fixed inset-0 z-50 flex items-center justify-center bg-background/80",
						"data-testid": "mineru-preparse-backdrop",
					}}
				>
					{frame.props.children}
				</HostDialog>
			)}
		/>
	);
}

async function collectBrowserDroppedFiles(dataTransfer: DataTransfer): Promise<File[]> {
	const items = Array.from(dataTransfer.items ?? []);
	const collected: File[] = [];

	type EntryLike = {
		isFile?: boolean;
		isDirectory?: boolean;
		file?: (cb: (f: File) => void, err?: () => void) => void;
		createReader?: () => { readEntries: (cb: (entries: EntryLike[]) => void, err?: () => void) => void };
	};

	const walkEntry = async (entry: EntryLike): Promise<void> => {
		if (entry.isFile && entry.file) {
			const file = await new Promise<File | null>((resolve) => {
				entry.file!(resolve, () => resolve(null));
			});
			if (file) collected.push(file);
			return;
		}
		if (entry.isDirectory && entry.createReader) {
			const reader = entry.createReader();
			for (;;) {
				const batch = await new Promise<EntryLike[]>((resolve) => {
					reader.readEntries(resolve, () => resolve([]));
				});
				if (batch.length === 0) break;
				for (const child of batch) await walkEntry(child);
			}
		}
	};

	let usedEntries = false;
	for (const item of items) {
		if (item.kind !== "file") continue;
		const entry = item.webkitGetAsEntry?.() as EntryLike | null | undefined;
		if (entry) {
			usedEntries = true;
			await walkEntry(entry);
		}
	}
	if (usedEntries && collected.length > 0) return collected;
	return Array.from(dataTransfer.files ?? []);
}

function summarizeEnqueue(res: EnqueuePreparseResponse): { notice?: string; error?: string } {
	if (!res.ok) return { error: res.error ?? "Pre-parse request failed." };
	const enqueuedCount = res.enqueued?.length ?? 0;
	const dedupCount = res.deduplicated?.length ?? 0;
	const skippedCount = res.skipped?.length ?? 0;
	const errList = res.errors ?? [];
	const parts: string[] = [];
	if (enqueuedCount > 0) parts.push(`Queued ${enqueuedCount} ${enqueuedCount === 1 ? "file" : "files"}`);
	if (dedupCount > 0) parts.push(`${dedupCount} already queued/running`);
	if (skippedCount > 0) parts.push(`${skippedCount} skipped`);
	if (res.truncated) parts.push("folder scan capped at 500 files");
	const notice = parts.length > 0 ? `${parts.join(" · ")}.` : "No MinerU-supported files were queued.";
	const error = errList.length > 0 ? errList.slice(0, 3).map((e) => `${filePathLabel(e.path)}: ${e.error}`).join("\n") : undefined;
	return { notice, ...(error ? { error } : {}) };
}

function formatDurationMs(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "0s";
	const totalSec = Math.floor(ms / 1000);
	if (totalSec < 60) return `${totalSec}s`;
	if (totalSec < 3600) {
		const m = Math.floor(totalSec / 60);
		const s = totalSec % 60;
		return `${m}m ${String(s).padStart(2, "0")}s`;
	}
	const h = Math.floor(totalSec / 3600);
	const m = Math.floor((totalSec % 3600) / 60);
	return `${h}h ${String(m).padStart(2, "0")}m`;
}

function jobStatusLabel(job: MineruPreparseJobSnapshot): string {
	if (job.status === "queued") return "Queued";
	if (job.status === "running") {
		if (job.progress) return formatMineruProgressLabel(job.progress);
		return job.activity || "Parsing…";
	}
	if (job.status === "completed") {
		const pages = job.pageCount !== undefined ? ` (${job.pageCount}p)` : "";
		return job.hit ? `Cached hit${pages}` : `Parsed${pages}`;
	}
	if (job.status === "aborted") return "Aborted";
	return job.error ? `Failed: ${job.error}` : "Failed";
}

function formatDateShort(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return iso;
	return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function MineruPreparseDialogBody({
	snapshot,
	loading = false,
	loadError = null,
	onClose,
	onRefresh,
	onPreparsePaths,
	onPreparseUploads,
	onAbortJob,
	onClearFinished,
	onReparseCache,
	onDeleteCache,
	onOpenSettings,
	renderFrame,
}: {
	snapshot: MineruPreparseSnapshot | null;
	loading?: boolean;
	loadError?: string | null;
	onClose: () => void;
	onRefresh: () => Promise<void>;
	onPreparsePaths: MineruPreparseContextValue["preparsePaths"];
	onPreparseUploads: MineruPreparseContextValue["preparseUploads"];
	onAbortJob: (jobId: string) => Promise<void>;
	onClearFinished: () => Promise<void>;
	onReparseCache: MineruPreparseContextValue["reparseCacheEntry"];
	onDeleteCache: (cacheKey: string) => Promise<boolean>;
	onOpenSettings?: () => void;
	renderFrame?: (frame: ReactElement<{ children: ReactNode }>) => ReactNode;
}) {
	const desktop = useDesktopPaths();
	const fileInputRef = useRef<HTMLInputElement>(null);
	const folderInputRef = useRef<HTMLInputElement>(null);
	const tierAnchorRef = useRef<HTMLSpanElement>(null);

	const [tab, setTab] = useState<"queue" | "cache">("queue");
	const [pathDraft, setPathDraft] = useState("");
	const [tierOverride, setTierOverride] = useState<MineruTier | "default">("default");
	const [tierMenuOpen, setTierMenuOpen] = useState(false);
	const [forceReparse, setForceReparse] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	const [dragging, setDragging] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
	const [nowMs, setNowMs] = useState(() => Date.now());

	const jobs = snapshot?.jobs ?? [];
	const hasRunningJob = jobs.some((j) => j.status === "running");

	useEffect(() => {
		if (!hasRunningJob) return;
		setNowMs(Date.now());
		const timer = setInterval(() => {
			setNowMs(Date.now());
		}, 1000);
		return () => clearInterval(timer);
	}, [hasRunningJob]);

	useEffect(() => {
		if (!tierMenuOpen) return;
		const dismiss = (event: PointerEvent) => {
			const target = event.target as Node;
			if (target instanceof Element && target.closest("[data-lh-menu]")) return;
			if (tierAnchorRef.current?.contains(target)) return;
			setTierMenuOpen(false);
		};
		document.addEventListener("pointerdown", dismiss);
		return () => document.removeEventListener("pointerdown", dismiss);
	}, [tierMenuOpen]);

	const availability = snapshot?.availability;
	const defaultTier = availability?.tier ?? "standard";
	const effectiveRequestedTier = tierOverride === "default" ? undefined : tierOverride;
	const canSubmit = !submitting && (availability ? availability.enabled && availability.available : true);

	const applyResult = (res: EnqueuePreparseResponse) => {
		const summary = summarizeEnqueue(res);
		setNotice(summary.notice ?? null);
		setError(summary.error ?? null);
	};

	const handleOpenFolder = async (cacheKey: string, fallbackDirPath?: string) => {
		setError(null);
		const result = await requestOpenMineruFolder({ cacheKey }, fallbackDirPath);
		if (result.ok) {
			setNotice(`Opened folder: ${result.dirPath}`);
			return;
		}
		if (result.copied && result.dirPath) {
			setNotice(`${result.error} Copied path to clipboard: ${result.dirPath}`);
			return;
		}
		setError(result.error);
	};

	const handleCopyPath = async (dirPath: string | undefined) => {
		setError(null);
		if (!dirPath) {
			setError("No archive folder path available to copy.");
			return;
		}
		const ok = await copyTextToClipboard(dirPath);
		if (ok) {
			setNotice(`Copied path to clipboard: ${dirPath}`);
		} else {
			setError("Failed to copy path to clipboard.");
		}
	};

	const handleSubmitPaths = async () => {
		const paths = parseManualPreparsePaths(pathDraft);
		if (paths.length === 0) return;
		setSubmitting(true);
		setNotice(null);
		setError(null);
		try {
			const res = await onPreparsePaths({
				paths,
				tier: effectiveRequestedTier,
				allowDirectories: true,
				force: forceReparse,
				source: "manual",
			});
			applyResult(res);
			if (res.ok && (res.enqueued?.length ?? 0) > 0) setPathDraft("");
		} finally {
			setSubmitting(false);
		}
	};

	const handleFilePick = async (event: ChangeEvent<HTMLInputElement>) => {
		const files = Array.from(event.target.files ?? []);
		event.target.value = "";
		if (files.length === 0) return;
		setSubmitting(true);
		setNotice(null);
		setError(null);
		try {
			if (desktop && window.lh?.getPathForFile) {
				const paths: string[] = [];
				for (const file of files) {
					try {
						const p = window.lh.getPathForFile(file);
						quoteFilePath(p);
						paths.push(p);
					} catch {
						/* skip unresolvable */
					}
				}
				if (paths.length === 0) {
					setError("Selected files did not resolve to local file paths.");
					return;
				}
				applyResult(
					await onPreparsePaths({
						paths,
						tier: effectiveRequestedTier,
						allowDirectories: false,
						force: forceReparse,
						source: "manual",
					}),
				);
			} else {
				const supported = files.filter((f) => isMineruSupportedPath(f.name));
				if (supported.length === 0) {
					setError("None of the selected files use a MinerU-supported format.");
					return;
				}
				applyResult(await onPreparseUploads(supported, { tier: effectiveRequestedTier, force: forceReparse }));
			}
		} finally {
			setSubmitting(false);
		}
	};

	const handleFolderPick = async () => {
		if (desktop && window.lh?.chooseAttachmentFolder) {
			setNotice(null);
			setError(null);
			try {
				const folder = await window.lh.chooseAttachmentFolder();
				if (!folder) return;
				setSubmitting(true);
				applyResult(
					await onPreparsePaths({
						paths: [directoryReferencePath(folder)],
						tier: effectiveRequestedTier,
						allowDirectories: true,
						force: forceReparse,
						source: "manual",
					}),
				);
			} catch {
				setError("Could not choose a folder.");
			} finally {
				setSubmitting(false);
			}
			return;
		}
		folderInputRef.current?.click();
	};

	const handleDrop = async (event: DragEvent<HTMLDivElement>) => {
		if (!Array.from(event.dataTransfer.types).includes("Files")) return;
		event.preventDefault();
		event.stopPropagation();
		setDragging(false);
		if (!canSubmit) return;
		setSubmitting(true);
		setNotice(null);
		setError(null);
		try {
			const resolve = window.lh?.getPathForFile;
			if (resolve) {
				const entries = Array.from(event.dataTransfer.items ?? []).filter((item) => item.kind === "file");
				const paths: string[] = [];
				for (const [index, file] of Array.from(event.dataTransfer.files ?? []).entries()) {
					try {
						let directory = false;
						try {
							directory = entries[index]?.webkitGetAsEntry?.()?.isDirectory === true;
						} catch {
							/* keep unmarked */
						}
						const original = resolve(file);
						const p = directory ? directoryReferencePath(original) : original;
						quoteFilePath(p);
						paths.push(p);
					} catch {
						/* skip */
					}
				}
				if (paths.length === 0) {
					setError("Dropped items had no readable local paths.");
					return;
				}
				applyResult(
					await onPreparsePaths({
						paths,
						tier: effectiveRequestedTier,
						allowDirectories: true,
						force: forceReparse,
						source: "manual",
					}),
				);
			} else {
				const dropped = await collectBrowserDroppedFiles(event.dataTransfer);
				const supported = dropped.filter((f) => isMineruSupportedPath(f.name));
				if (supported.length === 0) {
					setError("No MinerU-supported files found in dropped items.");
					return;
				}
				applyResult(await onPreparseUploads(supported, { tier: effectiveRequestedTier, force: forceReparse }));
			}
		} finally {
			setSubmitting(false);
		}
	};

	const cache = snapshot?.cache ?? [];
	const hasFinished = jobs.some((j) => j.status === "completed" || j.status === "failed" || j.status === "aborted");

	const frame = (
		<div
			tabIndex={-1}
			role="dialog"
			aria-modal="true"
			aria-label="MinerU Pre-parse"
			data-testid="mineru-preparse-dialog"
			onClick={(e) => e.stopPropagation()}
			className="flex h-[600px] max-h-[85vh] w-[720px] max-w-[92vw] flex-col overflow-hidden rounded-xl border border-border bg-card shadow-xl"
		>
			<header className="flex shrink-0 items-center gap-3 border-b border-border px-5 py-3.5">
				<div className="min-w-0 flex-1">
					<h2 className="font-title text-xl tracking-tight">MinerU Pre-parse</h2>
					<p className="mt-0.5 text-xs text-muted-foreground">
						{availability
							? availability.enabled && availability.available
								? `Ready · Default tier: ${TIER_LABELS[defaultTier].label} · Concurrency: ${availability.preparseConcurrency}`
								: availability.reason
							: loading
								? "Checking MinerU status…"
								: "Pre-parse PDFs, Office files, images, and e-books into local cache."}
					</p>
				</div>
				{onOpenSettings && (
					<Button type="button" variant="outline" size="xs" data-testid="mineru-preparse-settings-link" onClick={onOpenSettings}>
						Settings
					</Button>
				)}
				<Hint label="Close" binding="escape" side="left">
					<button
						type="button"
						aria-label="Close pre-parse"
						data-testid="mineru-preparse-close"
						onClick={onClose}
						className="flex size-7 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					>
						<XIcon className="size-4" />
					</button>
				</Hint>
			</header>

			<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-5">
				{loadError && (
					<p role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
						{loadError}
					</p>
				)}

				{availability && (!availability.enabled || !availability.available) && (
					<div
						role="alert"
						data-testid="mineru-preparse-unavailable"
						className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs"
					>
						<span className="text-foreground">{availability.reason}</span>
						{onOpenSettings && (
							<Button type="button" size="xs" variant="outline" onClick={onOpenSettings}>
								Open MinerU settings
							</Button>
						)}
					</div>
				)}

				{/* Dropzone + pickers */}
				<div
					data-testid="mineru-preparse-dropzone"
					onDragEnter={(e) => {
						if (!Array.from(e.dataTransfer.types).includes("Files")) return;
						e.preventDefault();
						e.stopPropagation();
						setDragging(true);
					}}
					onDragOver={(e) => {
						if (!Array.from(e.dataTransfer.types).includes("Files")) return;
						e.preventDefault();
						e.stopPropagation();
						e.dataTransfer.dropEffect = "copy";
					}}
					onDragLeave={(e) => {
						if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
					}}
					onDrop={(e) => void handleDrop(e)}
					className={`rounded-lg border border-dashed p-3.5 transition-colors ${
						dragging ? "border-primary bg-primary/5" : "border-border bg-muted/20"
					}`}
				>
					<input
						ref={fileInputRef}
						type="file"
						multiple
						accept={MINERU_ACCEPT}
						className="hidden"
						data-testid="mineru-preparse-file-input"
						onChange={(e) => void handleFilePick(e)}
					/>
					<input
						ref={folderInputRef}
						type="file"
						{...{ webkitdirectory: "" }}
						className="hidden"
						data-testid="mineru-preparse-folder-input"
						onChange={(e) => void handleFilePick(e)}
					/>

					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="text-xs text-muted-foreground">
							Drop files or folders here, or choose from disk (folders scan recursively).
						</div>
						<div className="flex items-center gap-2">
							<Button
								type="button"
								size="xs"
								variant="outline"
								disabled={!canSubmit}
								data-testid="mineru-preparse-pick-files"
								onClick={() => fileInputRef.current?.click()}
							>
								<UploadIcon className="mr-1 size-3" />
								Select files…
							</Button>
							<Button
								type="button"
								size="xs"
								variant="outline"
								disabled={!canSubmit}
								data-testid="mineru-preparse-pick-folder"
								onClick={() => void handleFolderPick()}
							>
								<FolderOpenIcon className="mr-1 size-3" />
								Select folder…
							</Button>
						</div>
					</div>

					{/* Manual path input */}
					<div className="mt-3 flex items-start gap-2">
						<textarea
							rows={2}
							value={pathDraft}
							onChange={(e) => setPathDraft(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
									e.preventDefault();
									void handleSubmitPaths();
								}
							}}
							disabled={!canSubmit}
							placeholder="Paste local file or folder path(s), one per line…"
							aria-label="Local file or folder paths"
							data-testid="mineru-preparse-path-input"
							className="min-h-14 flex-1 resize-y rounded-md border border-border bg-background px-2.5 py-1.5 font-ui text-xs outline-none placeholder:text-muted-foreground focus:border-ring disabled:opacity-50"
						/>
						<Button
							type="button"
							size="sm"
							disabled={!canSubmit || parseManualPreparsePaths(pathDraft).length === 0}
							data-testid="mineru-preparse-submit-path"
							onClick={() => void handleSubmitPaths()}
						>
							{submitting ? <Loader2Icon className="size-3.5 animate-spin" /> : "Pre-parse"}
						</Button>
					</div>

					{/* Batch options */}
					<div className="mt-2.5 flex flex-wrap items-center justify-between gap-3 text-xs">
						<div className="flex items-center gap-2">
							<span className="text-muted-foreground">Quality tier:</span>
							<span ref={tierAnchorRef} className="relative inline-flex items-center">
								<SettingsMenuTrigger
									value={
										tierOverride === "default"
											? `Settings (${TIER_LABELS[defaultTier].label})`
											: TIER_LABELS[tierOverride].label
									}
									aria-label="Pre-parse quality tier"
									aria-expanded={tierMenuOpen}
									aria-haspopup="menu"
									data-testid="mineru-preparse-tier-trigger"
									onClick={() => setTierMenuOpen((o) => !o)}
									className="min-w-36"
								/>
								{tierMenuOpen && (
									<MenuShell
										preferredSide="down"
										anchorRef={tierAnchorRef}
										testid="mineru-preparse-tier-menu"
										onClose={() => {
											setTierMenuOpen(false);
											return "closed";
										}}
										menuClass="flex w-56 flex-col gap-0.5 rounded-xl border border-border bg-card p-2 text-xs shadow-xl"
									>
										<button
											type="button"
											data-testid="mineru-preparse-tier-default"
											onClick={() => {
												setTierOverride("default");
												setTierMenuOpen(false);
											}}
											className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-muted ${
												tierOverride === "default" ? "bg-muted/60 text-card-foreground" : "text-card-foreground"
											}`}
										>
											<span>Follow Settings</span>
											<span className="text-[11px] text-muted-foreground">{TIER_LABELS[defaultTier].label}</span>
										</button>
										{MINERU_TIERS.map((option) => (
											<button
												key={option}
												type="button"
												data-testid={`mineru-preparse-tier-${option}`}
												onClick={() => {
													setTierOverride(option);
													setTierMenuOpen(false);
												}}
												className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-muted ${
													tierOverride === option ? "bg-muted/60 text-card-foreground" : "text-card-foreground"
												}`}
											>
												<span>{TIER_LABELS[option].label}</span>
												<span className="text-[11px] text-muted-foreground">{TIER_LABELS[option].hint}</span>
											</button>
										))}
									</MenuShell>
								)}
							</span>
							<span className="text-[11px] text-muted-foreground">Office/HTML/e-books always use Flash</span>
						</div>

						<label className="flex cursor-pointer items-center gap-1.5 text-muted-foreground">
							<input
								type="checkbox"
								checked={forceReparse}
								onChange={(e) => setForceReparse(e.target.checked)}
								data-testid="mineru-preparse-force"
								className="size-3.5 accent-primary"
							/>
							<span>Force re-parse</span>
						</label>
					</div>
				</div>

				{notice && (
					<p role="status" data-testid="mineru-preparse-notice" className="text-xs text-muted-foreground">
						{notice}
					</p>
				)}
				{error && (
					<p role="alert" data-testid="mineru-preparse-error" className="whitespace-pre-wrap text-xs text-destructive">
						{error}
					</p>
				)}

				{/* Queue / Cache tabs */}
				<div className="flex items-center justify-between border-b border-border pb-2">
					<div className="flex items-center gap-1">
						<button
							type="button"
							data-testid="mineru-tab-queue"
							onClick={() => setTab("queue")}
							className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
								tab === "queue" ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"
							}`}
						>
							Queue ({jobs.length})
						</button>
						<button
							type="button"
							data-testid="mineru-tab-cache"
							onClick={() => setTab("cache")}
							className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
								tab === "cache" ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"
							}`}
						>
							Archives ({cache.length})
						</button>
					</div>
					<div className="flex items-center gap-2">
						{tab === "queue" && hasFinished && (
							<Button
								type="button"
								size="xs"
								variant="ghost"
								data-testid="mineru-clear-finished"
								onClick={() => void onClearFinished()}
							>
								Clear finished
							</Button>
						)}
						<Button
							type="button"
							size="xs"
							variant="ghost"
							disabled={loading}
							data-testid="mineru-preparse-refresh"
							onClick={() => void onRefresh()}
						>
							<RotateCwIcon className={`mr-1 size-3 ${loading ? "animate-spin" : ""}`} />
							Refresh
						</Button>
					</div>
				</div>

				{tab === "queue" ? (
					<div data-testid="mineru-queue-list" className="flex flex-col gap-1.5">
						{jobs.length === 0 ? (
							<p className="py-6 text-center text-xs text-muted-foreground">
								No pre-parse tasks yet. Drop files or select a folder above to warm the cache.
							</p>
						) : (
							jobs.map((job) => {
								const startedMs = job.startedAt ? Date.parse(job.startedAt) : Number.NaN;
								const finishedMs = job.finishedAt ? Date.parse(job.finishedAt) : Number.NaN;
								const runningElapsed =
									job.status === "running" && Number.isFinite(startedMs)
										? formatDurationMs(nowMs - startedMs)
										: null;
								const totalDuration =
									job.status !== "running" &&
									job.status !== "queued" &&
									Number.isFinite(startedMs) &&
									Number.isFinite(finishedMs)
										? formatDurationMs(finishedMs - startedMs)
										: null;
								const pct = job.progress?.percent;
								return (
									<div
										key={job.id}
										data-testid={`mineru-job-row-${job.id}`}
										className="flex items-center justify-between gap-3 rounded-md border border-border/70 bg-background/60 px-3 py-2 text-xs"
									>
										<div className="flex min-w-0 flex-1 items-center gap-2">
											{job.status === "running" && <Loader2Icon className="size-3.5 shrink-0 animate-spin text-primary" />}
											{job.status === "queued" && <ClockIcon className="size-3.5 shrink-0 text-muted-foreground" />}
											{job.status === "completed" && <CheckCircle2Icon className="size-3.5 shrink-0 text-success" />}
											{(job.status === "failed" || job.status === "aborted") && (
												<AlertCircleIcon className="size-3.5 shrink-0 text-destructive" />
											)}
											<div className="min-w-0 flex-1">
												<div className="flex items-center gap-1.5">
													<span className="truncate font-medium text-foreground" title={job.sourcePath}>
														{job.status === "completed" && job.archiveTitle?.trim()
															? job.archiveTitle.trim()
															: job.displayName}
													</span>
													<span className="rounded bg-muted px-1.5 py-0.5 font-ui text-[10px] text-muted-foreground">
														{job.tier}
													</span>
													<span className="rounded bg-muted/60 px-1.5 py-0.5 font-ui text-[10px] text-muted-foreground">
														{job.upload ? "upload" : job.source}
													</span>
													{runningElapsed !== null && (
														<span
															data-testid="mineru-job-elapsed"
															className="ml-auto shrink-0 font-ui text-[10px] tabular-nums text-muted-foreground"
														>
															{runningElapsed}
														</span>
													)}
													{totalDuration !== null && (
														<span
															data-testid="mineru-job-duration"
															className="ml-auto shrink-0 font-ui text-[10px] tabular-nums text-muted-foreground"
														>
															{totalDuration}
														</span>
													)}
												</div>
												<div className="mt-0.5 truncate text-[11px] text-muted-foreground" title={job.error ?? job.sourcePath}>
													{jobStatusLabel(job)} · {job.sourcePath}
												</div>
												{job.status === "running" && (
													<div
														role="progressbar"
														data-testid="mineru-job-progress-bar"
														aria-valuemin={0}
														aria-valuemax={100}
														{...(pct !== undefined
															? { "aria-valuenow": pct }
															: { "aria-valuetext": jobStatusLabel(job) })}
														className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted"
													>
														{pct !== undefined ? (
															<div
																data-testid="mineru-job-progress-fill"
																className="h-full rounded-full bg-primary transition-[width] duration-300"
																style={{ width: `${pct}%` }}
															/>
														) : (
															<div
																data-testid="mineru-job-progress-indeterminate"
																className="h-full w-2/5 animate-pulse rounded-full bg-primary/70"
															/>
														)}
													</div>
												)}
											</div>
										</div>
										<div className="flex shrink-0 items-center gap-1.5">
											{(job.status === "queued" || job.status === "running") && (
												<Button
													type="button"
													size="xs"
													variant="ghost"
													data-testid="mineru-job-abort"
													aria-label={`Abort ${job.displayName}`}
													onClick={() => void onAbortJob(job.id)}
												>
													<SquareIcon className="mr-1 size-3" />
													Stop
												</Button>
											)}
											{job.status === "completed" && job.cacheKey && (
												<>
													<Button
														type="button"
														size="xs"
														variant="outline"
														data-testid="mineru-job-open-folder"
														title={job.archiveDir ?? "Open archive folder"}
														onClick={() => void handleOpenFolder(job.cacheKey!, job.archiveDir)}
													>
														<FolderOpenIcon className="mr-1 size-3" />
														Open folder
													</Button>
													<Button
														type="button"
														size="xs"
														variant="ghost"
														data-testid="mineru-job-copy-path"
														title={job.archiveDir ?? job.sourcePath}
														onClick={() => void handleCopyPath(job.archiveDir ?? job.sourcePath)}
													>
														<CopyIcon className="mr-1 size-3" />
														Copy path
													</Button>
												</>
											)}
											{(job.status === "failed" || job.status === "aborted") && !job.upload && (
												<Button
													type="button"
													size="xs"
													variant="outline"
													disabled={!canSubmit}
													data-testid="mineru-job-retry"
													onClick={() =>
														void onPreparsePaths({
															paths: [job.sourcePath],
															tier: job.tier,
															allowDirectories: false,
															force: forceReparse,
															source: "manual",
														}).then(applyResult)
													}
												>
													Retry
												</Button>
											)}
										</div>
									</div>
								);
							})
						)}
					</div>
				) : (
					<div data-testid="mineru-cache-list" className="flex flex-col gap-1.5">
						{cache.length === 0 ? (
							<p className="py-6 text-center text-xs text-muted-foreground">
								No cached MinerU documents on disk yet.
							</p>
						) : (
							cache.map((entry: MineruCacheEntrySummary) => {
								const primary = entry.sourcePaths[0];
								const title =
									entry.title?.trim() ||
									(primary
										? filePathLabel(primary)
										: entry.submittedName?.trim() || `Uploaded (${entry.sha256.slice(0, 10)}…)`);
								const hasOriginal = entry.hasOriginal === true;
								const canReparse = canSubmit && (hasOriginal || entry.sourcePaths.length > 0);
								const isConfirmingDelete = confirmDeleteKey === entry.cacheKey;
								return (
									<div
										key={entry.cacheKey}
										data-testid={`mineru-cache-row-${entry.cacheKey}`}
										className="flex flex-col gap-2 rounded-md border border-border/70 bg-background/60 px-3 py-2 text-xs"
									>
										<div className="flex items-center justify-between gap-3">
											<div className="min-w-0 flex-1">
												<div className="flex items-center gap-1.5">
													<span className="truncate font-medium text-foreground" title={primary ?? entry.cacheKey}>
														{title}
													</span>
													<span className="rounded bg-muted px-1.5 py-0.5 font-ui text-[10px] text-muted-foreground">
														{entry.tier}
													</span>
													<span className="font-ui text-[11px] text-muted-foreground">
														{entry.pageCount} {entry.pageCount === 1 ? "page" : "pages"}
														{entry.imageCount > 0 ? ` · ${entry.imageCount} img` : ""}
													</span>
													<span
														data-testid="mineru-cache-original-status"
														className={`rounded px-1.5 py-0.5 font-ui text-[10px] ${
															hasOriginal
																? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
																: "bg-muted/60 text-muted-foreground"
														}`}
														title={entry.originalFile ?? undefined}
													>
														{hasOriginal ? "Original archived" : "No archived original"}
													</span>
												</div>
												<div
													className="mt-0.5 truncate text-[11px] text-muted-foreground"
													title={entry.sourcePaths.join("\n") || entry.cacheKey}
												>
													{entry.sourcePaths.length > 0
														? entry.sourcePaths.join(", ")
														: entry.origin === "upload"
															? "Uploaded archive"
															: "Uploaded file (no recorded local path)"}
													{` · ${formatDateShort(entry.updatedAt)}`}
												</div>
											</div>
											<div className="flex shrink-0 items-center gap-1">
												<Button
													type="button"
													size="xs"
													variant="outline"
													data-testid="mineru-cache-open-folder"
													title={entry.archiveDir ?? "Open archive folder"}
													onClick={() => void handleOpenFolder(entry.cacheKey, entry.archiveDir)}
												>
													<FolderOpenIcon className="mr-1 size-3" />
													Open folder
												</Button>
												<Button
													type="button"
													size="xs"
													variant="ghost"
													data-testid="mineru-cache-copy-path"
													title={entry.archiveDir ?? entry.dirName ?? entry.cacheKey}
													onClick={() => void handleCopyPath(entry.archiveDir ?? entry.dirName ?? entry.cacheKey)}
												>
													<CopyIcon className="mr-1 size-3" />
													Copy path
												</Button>
												<Button
													type="button"
													size="xs"
													variant="outline"
													disabled={!canReparse}
													title={
														!hasOriginal && entry.sourcePaths.length === 0
															? "No archived original or local source path available to re-parse"
															: hasOriginal
																? "Force re-parse from archived original"
																: "Force re-parse from source file"
													}
													data-testid="mineru-cache-reparse"
													onClick={() =>
														void onReparseCache(entry.cacheKey, effectiveRequestedTier).then(applyResult)
													}
												>
													<RotateCwIcon className="mr-1 size-3" />
													Re-parse
												</Button>
												<Button
													type="button"
													size="xs"
													variant="ghost"
													aria-label={`Delete archive for ${title}`}
													data-testid="mineru-cache-delete"
													onClick={() => setConfirmDeleteKey(entry.cacheKey)}
												>
													<Trash2Icon className="size-3.5 text-muted-foreground hover:text-destructive" />
												</Button>
											</div>
										</div>
										{isConfirmingDelete && (
											<div
												data-testid="mineru-cache-delete-confirm-box"
												className="flex items-center justify-between gap-2 rounded border border-destructive/40 bg-destructive/5 px-2.5 py-1.5 text-[11px] text-destructive"
											>
												<span>
													Delete archive? Both parsed results and the archived original
													{entry.origin === "upload" || entry.sourcePaths.length === 0
														? " (the only copy of this upload)"
														: ""}{" "}
													will be permanently removed.
												</span>
												<div className="flex shrink-0 items-center gap-1.5">
													<Button
														type="button"
														size="xs"
														variant="ghost"
														data-testid="mineru-cache-delete-cancel"
														onClick={() => setConfirmDeleteKey(null)}
													>
														Cancel
													</Button>
													<Button
														type="button"
														size="xs"
														variant="destructive"
														data-testid="mineru-cache-delete-confirm"
														onClick={() => {
															setConfirmDeleteKey(null);
															void onDeleteCache(entry.cacheKey);
														}}
													>
														Confirm delete
													</Button>
												</div>
											</div>
										)}
									</div>
								);
							})
						)}
					</div>
				)}
			</div>
		</div>
	);

	return renderFrame ? renderFrame(frame) : frame;
}

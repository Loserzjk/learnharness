"use client";

import { useEffect, useState } from "react";
import { BookOpenIcon, XIcon } from "lucide-react";
import { filePathLabel, parseFilePaths, type MineruCacheEntrySummary } from "@/src/core";

export function extractPaperPathFromDraft(text: string): { sourcePath: string; remainingText: string } | null {
	const parts = parseFilePaths(text);
	const firstPath = parts.find((p): p is Extract<typeof p, { kind: "path" }> => p.kind === "path");
	if (!firstPath) return null;
	const remainingText = (text.slice(0, firstPath.start) + text.slice(firstPath.end)).trim();
	return { sourcePath: firstPath.path, remainingText };
}

export function MineruConfigNotice({ code }: { code?: string }) {
	if (code !== "mineru_disabled" && code !== "mineru_unavailable") return null;
	return (
		<a href="/settings" className="mt-1 inline-block text-xs underline hover:opacity-80">
			前往 Settings → Agent → Tools 配置 MinerU
		</a>
	);
}

export interface SelectedPaper {
	cacheKey?: string;
	sourcePath?: string;
	label: string;
	pageCount?: number;
	tier?: string;
}

function entryLabel(entry: MineruCacheEntrySummary): string {
	if (entry.title?.trim()) return entry.title.trim();
	const first = entry.sourcePaths[0];
	if (first) {
		const normalized = first.replace(/\\/g, "/");
		return normalized.split("/").pop() || first;
	}
	if (entry.submittedName?.trim()) return entry.submittedName.trim();
	return entry.cacheKey.slice(0, 12);
}

/**
 * Compact pill above the composer for picking a pre-parsed main paper
 * from LearnHarness's built-in MinerU cache.
 */
export function PaperPickerControl({
	selected,
	onSelect,
	onClear,
}: {
	selected: SelectedPaper | null;
	onSelect: (paper: SelectedPaper) => void;
	onClear: () => void;
}) {
	const [open, setOpen] = useState(false);
	const [loading, setLoading] = useState(false);
	const [entries, setEntries] = useState<MineruCacheEntrySummary[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [pathInput, setPathInput] = useState("");

	useEffect(() => {
		if (!open || entries !== null) return;
		let cancelled = false;
		setLoading(true);
		setError(null);
		void fetch("/api/mineru/preparse")
			.then(async (res) => {
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				return (await res.json()) as { cache?: MineruCacheEntrySummary[] };
			})
			.then((data) => {
				if (!cancelled) setEntries(Array.isArray(data.cache) ? data.cache : []);
			})
			.catch(() => {
				if (!cancelled) setError("Could not load MinerU cache.");
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [open, entries]);

	return (
		<div className="relative flex items-center gap-1.5">
			<button
				type="button"
				data-testid="paper-picker-trigger"
				onClick={() => setOpen((v) => !v)}
				className={
					"flex items-center gap-1.5 rounded-sm border px-2.5 py-1 font-ui text-xs transition-colors cursor-pointer " +
					(selected
						? "border-border bg-accent/60 text-foreground hover:bg-accent"
						: "border-dashed border-border bg-card text-muted-foreground hover:border-muted-foreground/50 hover:text-foreground")
				}
			>
				<BookOpenIcon className="size-3.5 shrink-0" aria-hidden="true" />
				{selected ? (
					<span className="max-w-64 truncate">
						{selected.label}
						{selected.pageCount ? ` · ${selected.pageCount}p` : ""}
						{selected.tier ? ` · ${selected.tier}` : ""}
					</span>
				) : (
					<span>选择论文</span>
				)}
			</button>
			{selected && (
				<button
					type="button"
					data-testid="paper-picker-clear"
					aria-label="Clear selected paper"
					onClick={() => {
						onClear();
						setOpen(false);
					}}
					className="rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
				>
					<XIcon className="size-3.5" />
				</button>
			)}
			{open && (
				<div
					data-testid="paper-picker-panel"
					className="absolute bottom-full left-0 z-30 mb-1.5 w-80 max-w-[90vw] rounded-xl border border-border bg-card p-2 text-xs shadow-xl"
				>
					<div className="mb-1.5 flex items-center justify-between px-1 text-[11px] uppercase tracking-wider text-muted-foreground">
						<span>MinerU Cached Papers</span>
						<button
							type="button"
							onClick={() => setEntries(null)}
							className="text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
						>
							Refresh
						</button>
					</div>
					{loading && <p className="px-2 py-2 text-muted-foreground">Loading cached papers…</p>}
					{error && <p role="alert" className="px-2 py-2 text-destructive">{error}</p>}
					{!loading && !error && entries && entries.length === 0 && (
						<p className="px-2 py-2 text-muted-foreground">No cached MinerU papers found. Pre-parse a PDF in Settings first.</p>
					)}
					{!loading && !error && entries && entries.length > 0 && (
						<ul className="flex max-h-60 flex-col gap-0.5 overflow-y-auto">
							{entries.map((entry) => {
								const label = entryLabel(entry);
								const active = selected?.cacheKey === entry.cacheKey;
								return (
									<li key={entry.cacheKey}>
										<button
											type="button"
											data-testid={`paper-cache-option-${entry.cacheKey}`}
											onClick={() => {
												onSelect({
													cacheKey: entry.cacheKey,
													label,
													pageCount: entry.pageCount,
													tier: entry.tier,
												});
												setOpen(false);
											}}
											className={
												"flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors cursor-pointer " +
												(active ? "bg-accent text-foreground" : "hover:bg-accent/60 text-foreground")
											}
										>
											<span className="min-w-0 flex-1 truncate font-medium">{label}</span>
											<span className="shrink-0 text-[11px] text-muted-foreground">
												{entry.pageCount}p · {entry.tier}
											</span>
										</button>
									</li>
								);
							})}
						</ul>
					)}
					<div className="mt-2 border-t border-border pt-2">
						<div className="mb-1 px-1 text-[11px] text-muted-foreground">
							Or paste local PDF / MinerU .md / directory path:
						</div>
						<div className="flex items-center gap-1">
							<input
								type="text"
								data-testid="paper-path-input"
								value={pathInput}
								onChange={(e) => setPathInput(e.target.value)}
								placeholder="/path/to/paper.pdf or mineru-dir"
								className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground outline-none focus:border-foreground/40"
							/>
							<button
								type="button"
								data-testid="paper-path-submit"
								disabled={!pathInput.trim()}
								onClick={() => {
									const trimmed = pathInput.trim();
									if (!trimmed) return;
									onSelect({
										sourcePath: trimmed,
										label: filePathLabel(trimmed),
									});
									setPathInput("");
									setOpen(false);
								}}
								className="rounded-md border border-border bg-accent/60 px-2 py-1 text-xs font-medium text-foreground hover:bg-accent disabled:opacity-50 cursor-pointer"
							>
								使用
							</button>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}

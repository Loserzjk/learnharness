"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ChevronDownIcon, ChevronUpIcon, SearchIcon, XIcon } from "lucide-react";
import {
	kbdEventForAction,
	searchPaperSectionThreads,
	stepSessionMatch,
	type LhMessage,
	type PaperDirectoryEntry,
	type PaperSectionThread,
} from "@/src/core";
import {
	sameSessionRange, sessionFindRanges,
	bestSessionRangeIndex, sessionRangeIdentity, type SessionRangeIdentity,
} from "@/components/session-find-dom";
import { scrollSessionTarget, type SessionScrollContext } from "@/components/session-navigation";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { hasLegacyInteractionForeground, isInteractionScopeEligible } from "./plugin-input-focus";

export const SESSION_FIND_HIGHLIGHT = "lh-session-find";
export const SESSION_FIND_ACTIVE_HIGHLIGHT = "lh-session-find-active";

/** ::highlight() rules live OUTSIDE globals.css on purpose: the PostCSS/
 *  Tailwind v4 pipeline rejects the Custom Highlight pseudo-element as a
 *  parse error, which downed the whole stylesheet. A tiny <style> element,
 *  injected once on first client mount, ships them verbatim. */
const FIND_STYLE_ID = "lh-session-find-style";
export function injectFindStyles(): void {
	if (document.getElementById(FIND_STYLE_ID)) return;
	const style = document.createElement("style");
	style.id = FIND_STYLE_ID;
	style.textContent = `
::highlight(${SESSION_FIND_HIGHLIGHT}) { background-color: color-mix(in oklab, var(--primary) 25%, transparent); }
::highlight(${SESSION_FIND_ACTIVE_HIGHLIGHT}) { background-color: var(--primary); color: var(--primary-foreground); }`;
	document.head.appendChild(style);
}

export function clearSessionFindHighlights(): void {
	if (typeof CSS === "undefined") return;
	CSS.highlights?.delete(SESSION_FIND_HIGHLIGHT);
	CSS.highlights?.delete(SESSION_FIND_ACTIVE_HIGHLIGHT);
}

function publishHighlights(ranges: readonly Range[], index: number): void {
	if (typeof CSS === "undefined" || !CSS.highlights || typeof Highlight === "undefined") return;
	// Avoid a huge argument spread when a short query matches many times.
	const all = new Highlight();
	for (const range of ranges) all.add(range);
	CSS.highlights.set(SESSION_FIND_HIGHLIGHT, all);
	const active = new Highlight();
	active.priority = 1;
	if (ranges[index]) active.add(ranges[index]!);
	CSS.highlights.set(SESSION_FIND_ACTIVE_HIGHLIGHT, active);
}

/** One-Esc law: a surfaced menu/dialog/cheat sheet outranks this non-modal
 * bar, regardless of where focus happened to be left. Closed Radix exits
 * must not block Find once they have stopped being a surfaced layer. */
export function sessionFindHasForegroundLayer(doc: Document, scope?: HTMLElement | null): boolean {
	return hasLegacyInteractionForeground(doc, scope);
}

type PaperSectionSearchMatch = import("@/src/core").PaperSectionSearchMatch;

export interface PaperCrossSectionFindProps {
	activeSectionId: string;
	entries: readonly PaperDirectoryEntry[];
	sections: Record<string, PaperSectionThread> | undefined;
	activeMessages: readonly LhMessage[];
	onSelectSection: (sectionId: string) => void;
}

/** Mounted for the lifetime of ONE Chat (which is keyed by chatId). Closing
 * keeps the query/reading position; changing sessions resets all local state.
 * The bar lives outside scopeRef, so it never finds its own query or count. */
export function SessionFind({ scopeRef, scrollContextRef, paperSearch }: {
	scopeRef: RefObject<HTMLDivElement | null>;
	scrollContextRef: RefObject<SessionScrollContext | null>;
	paperSearch?: PaperCrossSectionFindProps;
}) {
	const controller = useOptionalInteractionLayers();
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [result, setResult] = useState({ index: -1, count: 0 });
	useEffect(injectFindStyles, []);
	const inputRef = useRef<HTMLInputElement | null>(null);
	const previousFocus = useRef<HTMLElement | null>(null);
	const rangesRef = useRef<Range[]>([]);
	const indexRef = useRef(-1);
	const identityRef = useRef<SessionRangeIdentity | null>(null);
	const lastQueryRef = useRef<string | null>(null);
	const pendingCrossJumpRef = useRef<{ sectionId: string; match: PaperSectionSearchMatch } | null>(null);
	const activeSectionId = paperSearch?.activeSectionId;

	const crossResults = useMemo(() => {
		if (!open || !query || !paperSearch) return null;
		return searchPaperSectionThreads({
			entries: paperSearch.entries,
			sections: paperSearch.sections,
			activeSectionId: paperSearch.activeSectionId,
			activeMessages: paperSearch.activeMessages,
			query,
		});
	}, [open, query, paperSearch]);

	const close = useCallback(() => {
		clearSessionFindHighlights();
		setOpen(false);
		if (isInteractionScopeEligible(previousFocus.current, controller)) previousFocus.current!.focus({ preventScroll: true });
	}, [controller]);

	useEffect(() => {
		const onFind = () => {
			if (!isInteractionScopeEligible(scopeRef.current, controller)) return;
			if (!open) previousFocus.current = document.activeElement as HTMLElement | null;
			setOpen(true);
			// A second Mod+F focuses/selects the retained query, not a second bar.
			if (open) { inputRef.current?.focus({ preventScroll: true }); inputRef.current?.select(); }
		};
		window.addEventListener(kbdEventForAction("find"), onFind);
		return () => window.removeEventListener(kbdEventForAction("find"), onFind);
	}, [open, controller, scopeRef]);

	useEffect(() => {
		if (!open || !isInteractionScopeEligible(scopeRef.current, controller)) return;
		inputRef.current?.focus({ preventScroll: true });
		inputRef.current?.select();
		const onEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || controller?.isEscapeOwned(event) || !isInteractionScopeEligible(scopeRef.current, controller)) return;
			controller?.claimEscape(event);
			event.preventDefault();
			event.stopPropagation();
			close();
		};
		document.addEventListener("keydown", onEscape);
		return () => document.removeEventListener("keydown", onEscape);
	}, [open, close, controller, scopeRef]);

	useEffect(() => {
		if (!open || !scopeRef.current) return;
		const scope = scopeRef.current;
		let frame: number | null = null;
		const refresh = (selectFirst: boolean) => {
			const ranges = sessionFindRanges(scope, query);
			const pending = pendingCrossJumpRef.current;
			let index: number;
			let shouldScroll = selectFirst;
			let scrollBehavior: ScrollBehavior = "instant";
			if (pending && pending.sectionId === activeSectionId && ranges.length > 0) {
				index = bestSessionRangeIndex(ranges, pending.match.snippet, pending.match.matchStart, pending.match.matchEnd, pending.match.messageId, pending.match.contextOccurrence);
				pendingCrossJumpRef.current = null;
				shouldScroll = true;
				scrollBehavior = "smooth";
			} else {
				index = selectFirst ? 0 : ranges.findIndex((range) => sameSessionRange(range, identityRef.current));
				if (index < 0) index = Math.max(0, Math.min(indexRef.current, ranges.length - 1));
				if (!ranges.length) index = -1;
			}
			rangesRef.current = ranges;
			indexRef.current = index;
			identityRef.current = ranges[index] ? sessionRangeIdentity(ranges[index]!) : null;
			setResult((old) => old.index === index && old.count === ranges.length ? old : { index, count: ranges.length });
			publishHighlights(ranges, index);
			if (shouldScroll && ranges[index]) scrollSessionTarget(ranges[index]!, scope, scrollContextRef.current, scrollBehavior);
		};
		// New queries start at the session's first match. Reopening the retained
		// query or receiving streamed content only refreshes; neither yanks scroll.
		const queryChanged = lastQueryRef.current !== query;
		if (queryChanged) pendingCrossJumpRef.current = null;
		refresh(queryChanged);
		lastQueryRef.current = query;
		const schedule = () => {
			if (frame !== null) return;
			frame = window.requestAnimationFrame(() => { frame = null; refresh(false); });
		};
		const observer = new MutationObserver(schedule);
		observer.observe(scope, { subtree: true, childList: true, characterData: true, attributes: true,
			attributeFilter: ["hidden", "style", "class", "data-state", "aria-expanded"] });
		window.addEventListener("resize", schedule);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", schedule);
			if (frame !== null) window.cancelAnimationFrame(frame);
			clearSessionFindHighlights();
		};
	}, [open, query, scopeRef, scrollContextRef, activeSectionId]);

	// Also clear on a session switch when Find was already closed.
	useEffect(() => clearSessionFindHighlights, []);

	const step = (direction: 1 | -1) => {
		const ranges = rangesRef.current;
		const index = stepSessionMatch(indexRef.current, ranges.length, direction);
		indexRef.current = index;
		identityRef.current = ranges[index] ? sessionRangeIdentity(ranges[index]!) : null;
		setResult({ index, count: ranges.length });
		publishHighlights(ranges, index);
		if (ranges[index] && scopeRef.current) scrollSessionTarget(ranges[index]!, scopeRef.current, scrollContextRef.current);
	};

	const handleSelectCrossMatch = (sectionId: string, match: PaperSectionSearchMatch) => {
		if (!paperSearch) return;
		if (sectionId === paperSearch.activeSectionId) {
			const ranges = rangesRef.current;
			if (!ranges.length) return;
			const index = bestSessionRangeIndex(ranges, match.snippet, match.matchStart, match.matchEnd, match.messageId, match.contextOccurrence);
			indexRef.current = index;
			identityRef.current = ranges[index] ? sessionRangeIdentity(ranges[index]!) : null;
			setResult({ index, count: ranges.length });
			publishHighlights(ranges, index);
			if (ranges[index] && scopeRef.current) {
				scrollSessionTarget(ranges[index]!, scopeRef.current, scrollContextRef.current, "smooth");
			}
			return;
		}
		pendingCrossJumpRef.current = { sectionId, match };
		paperSearch.onSelectSection(sectionId);
	};

	if (!open) return null;
	const buttonClass = "flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40";
	return (
		<div className="shrink-0">
			<div
				role="search"
				aria-label="Session Find"
				data-testid="session-find"
				className="lh-no-drag flex h-10 shrink-0 items-center gap-2 border-b border-border px-6 font-ui text-sm"
				onKeyDown={(event) => {
					if (event.key === "Enter") {
						event.stopPropagation(); // NEVER reach question/global Enter submits.
						if ((event.target as HTMLElement).tagName !== "INPUT" || event.nativeEvent.isComposing) return;
						event.preventDefault();
						step(event.shiftKey ? -1 : 1);
					} else if (event.key === "Escape") {
						if (!isInteractionScopeEligible(inputRef.current, controller)) return;
						controller?.claimEscape(event);
						event.preventDefault();
						event.stopPropagation();
						close();
					}
				}}
			>
				<SearchIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
				<input
					type="text"
					ref={inputRef}
					aria-label="Find in session"
					placeholder={paperSearch ? "在全部分节中查找…" : "Find in session…"}
					value={query}
					onChange={(event) => setQuery(event.target.value)}
					spellCheck={false}
					className="lh-input min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
				/>
				<output aria-live="polite" data-testid="session-find-count" className="shrink-0 text-xs tabular-nums text-muted-foreground">
					{query ? `${result.index + 1}/${result.count}` : ""}
				</output>
				{crossResults && query && (
					<span data-testid="session-find-total-count" className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] tabular-nums text-muted-foreground">
						共 {crossResults.totalMatches} 处
					</span>
				)}
				<button type="button" aria-label="Previous match" title="Previous match (Shift+Enter)" className={buttonClass}
					disabled={!result.count} onMouseDown={(event) => event.preventDefault()} onClick={() => step(-1)}>
					<ChevronUpIcon className="size-4" aria-hidden />
				</button>
				<button type="button" aria-label="Next match" title="Next match (Enter)" className={buttonClass}
					disabled={!result.count} onMouseDown={(event) => event.preventDefault()} onClick={() => step(1)}>
					<ChevronDownIcon className="size-4" aria-hidden />
				</button>
				<button type="button" aria-label="Close Find" title="Close Find (Esc)" className={buttonClass} onClick={close}>
					<XIcon className="size-4" aria-hidden />
				</button>
			</div>
			{crossResults && crossResults.groups.length > 0 && (
				<div
					data-testid="session-find-results"
					className="lh-no-drag max-h-56 overflow-y-auto border-b border-border bg-muted/20 px-6 py-2 text-xs"
				>
					<div className="space-y-2">
						{crossResults.groups.map((group) => (
							<div key={group.sectionId} data-testid={`session-find-group-${group.sectionId}`} className="space-y-1">
								<div className="flex items-center justify-between gap-2 text-[11px] font-medium text-muted-foreground">
									<span className="flex min-w-0 items-center gap-1.5">
										<span className="truncate text-foreground">{group.title}</span>
										{group.source === "appendix" && (
											<span className="rounded bg-amber-500/15 px-1 text-[10px] text-amber-700 dark:text-amber-300">附录</span>
										)}
										{group.kind === "archived" && (
											<span className="rounded bg-muted px-1 text-[10px] text-muted-foreground">已归档</span>
										)}
										{group.sectionId === activeSectionId && (
											<span className="rounded bg-primary/15 px-1 text-[10px] text-primary">当前</span>
										)}
									</span>
									<span className="shrink-0 tabular-nums">{group.matchCount} 处</span>
								</div>
								<div className="space-y-0.5 pl-2">
									{group.matches.map((match) => (
										<button
											key={`${group.sectionId}-${match.matchIndexInSection}`}
											type="button"
											data-testid={`session-find-match-${group.sectionId}-${match.matchIndexInSection}`}
											onClick={() => handleSelectCrossMatch(group.sectionId, match)}
											className="block w-full cursor-pointer truncate rounded px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
										>
											{match.snippet.slice(0, match.matchStart)}
											<mark className="rounded bg-primary/25 px-0.5 font-medium text-foreground">
												{match.snippet.slice(match.matchStart, match.matchEnd, match.messageId, match.contextOccurrence)}
											</mark>
											{match.snippet.slice(match.matchEnd)}
										</button>
									))}
								</div>
							</div>
						))}
					</div>
				</div>
			)}
		</div>
	);
}

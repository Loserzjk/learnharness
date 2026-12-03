"use client";

import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { DownloadIcon, MaximizeIcon, RotateCcwIcon } from "lucide-react";
import { Toggle } from "@/components/settings/controls";
import { InvertDiscIcon } from "@/components/artifacts/invert-disc";
import { ChatActionsContext } from "@/components/chat";
import { downloadFile, slugFilename } from "@/components/artifacts/download";
import { DispatchCard } from "@/components/artifacts/dispatch-card";
import { useDemoThemeSync } from "@/components/artifacts/use-demo-theme-sync";
import { useSessionMermaid } from "@/components/session-overlay";
import {
	assembleDemoDocument,
	DEMO_BRIDGE_SCRIPT,
	normalizeDemoKits,
	type ArtifactPartProps,
	type DemoKitId,
	type DemoKitPayload,
	type DemoResult,
	type RenderedMode,
	type VisualThemePalette,
} from "@/src/core";

export { DEMO_BRIDGE_SCRIPT };

/** Inject the bridge, offline CSP, and any declared kits into a demo HTML document. */
export function buildDemoSrcDoc(
	html: string,
	opts?: {
		kits?: readonly DemoKitId[];
		kitBundles?: Partial<Record<DemoKitId, DemoKitPayload>>;
		initialTheme?: { mode: RenderedMode; palette: VisualThemePalette };
	},
): string {
	return assembleDemoDocument({
		html,
		kits: opts?.kits,
		kitBundles: opts?.kitBundles,
		initialTheme: opts?.initialTheme,
	});
}

export interface DemoBridgeState {
	height: number | null;
	error: string | null;
}

export const INITIAL_DEMO_BRIDGE_STATE: DemoBridgeState = { height: null, error: null };

const MIN_HEIGHT = 80;
const MAX_HEIGHT = 2400;

/** Pure reducer over incoming postMessage data (contracts.ts DemoBridgeMessage). */
export function reduceDemoBridgeState(state: DemoBridgeState, data: unknown): DemoBridgeState {
	if (typeof data !== "object" || data === null) return state;
	const message = data as { type?: unknown; height?: unknown; message?: unknown };
	if (message.type === "demo-resize") {
		if (typeof message.height !== "number" || !Number.isFinite(message.height) || message.height <= 0) return state;
		const height = Math.min(Math.max(Math.round(message.height), MIN_HEIGHT), MAX_HEIGHT);
		return height === state.height ? state : { ...state, height };
	}
	if (message.type === "demo-error") {
		const text = typeof message.message === "string" && message.message.trim() ? message.message : "unknown error";
		return text === state.error ? state : { ...state, error: text };
	}
	return state;
}

// ─── the demo card ──────────────────────────────────────────────────────────

/** The demo tool-call box: the part's output is the dispatch ack — the box
 * is the DispatchCard (live status via the chat view's jobs feed). The demo
 * itself renders from the steer message via DemoOutputCard. */
export function DemoCard({ part }: ArtifactPartProps) {
	if (part.state !== "output-available") return null;
	return <DispatchCard toolCallId={part.toolCallId} kind="demo" />;
}

/** The demo artifact — exported: the steer card renders the delivered
 *  result. `messageId` + `initialInverted` carry the PERSISTED invert
 *  switch (details.ui.inverted via the artifact-ui route, owner 2026-10-07). */
const HEAVY_CLIENT_KITS = new Set<DemoKitId>(["elk", "mermaid", "echarts", "katex"]);
const clientKitCache = new Map<DemoKitId, DemoKitPayload>();

function readCachedBundles(kits: readonly DemoKitId[]): {
	bundles: Partial<Record<DemoKitId, DemoKitPayload>>;
	missing: DemoKitId[];
} {
	const bundles: Partial<Record<DemoKitId, DemoKitPayload>> = {};
	const missing: DemoKitId[] = [];
	for (const id of kits) {
		if (!HEAVY_CLIENT_KITS.has(id)) continue;
		const hit = clientKitCache.get(id);
		if (hit) bundles[id] = hit;
		else missing.push(id);
	}
	return { bundles, missing };
}

export function DemoOutputCard({
	output,
	messageId,
	initialInverted = false,
}: {
	output: unknown;
	messageId?: string;
	initialInverted?: boolean;
}) {
	const result = output as DemoResult | undefined;
	if (!result || typeof result.html !== "string" || typeof result.title !== "string") {
		return (
			<div className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">
				Demo completed, but the result could not be displayed.
			</div>
		);
	}
	const failed = result.html.length === 0;
	if (failed) {
		return (
			<div className="rounded-xl border bg-card p-4 text-card-foreground" data-testid="demo-card-failed">
				<div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
					Interactive demo
					<span className="rounded bg-error/15 px-1.5 py-0.5 text-error">failed</span>
				</div>
				<p className="mt-2 text-sm text-muted-foreground">{result.notes ?? "The demo could not be built."}</p>
			</div>
		);
	}
	return (
		<DemoFrame
			title={result.title}
			html={result.html}
			kits={result.kits}
			themeAware={result.themeAware}
			messageId={messageId}
			initialInverted={initialInverted}
		/>
	);
}

function DemoFrame({
	title,
	html,
	kits,
	themeAware: themeAwareProp,
	messageId,
	initialInverted = false,
}: {
	title: string;
	html: string;
	kits?: readonly DemoKitId[];
	themeAware?: boolean;
	messageId?: string;
	initialInverted?: boolean;
}) {
	const actions = useContext(ChatActionsContext);
	const overlay = useSessionMermaid();

	const iframeRef = useRef<HTMLIFrameElement | null>(null);
	const [state, setState] = useState<DemoBridgeState>(INITIAL_DEMO_BRIDGE_STATE);
	const [resetKey, setResetKey] = useState(0);

	const declaredKits = useMemo(() => normalizeDemoKits(kits), [kits]);
	const themeAware = Boolean(themeAwareProp) || declaredKits.includes("lh-visual-kit");

	const [kitState, setKitState] = useState<{
		bundles: Partial<Record<DemoKitId, DemoKitPayload>>;
		ready: boolean;
		error: string | null;
	}>(() => {
		const { bundles, missing } = readCachedBundles(declaredKits);
		return { bundles, ready: missing.length === 0, error: null };
	});

	const { resolvedMode, palette, syncThemeToIframe } = useDemoThemeSync(iframeRef, resetKey, kitState.ready);
	const initialThemeRef = useRef({ mode: resolvedMode, palette });

	useEffect(() => {
		const { bundles, missing } = readCachedBundles(declaredKits);
		if (missing.length === 0) {
			setKitState({ bundles, ready: true, error: null });
			return;
		}
		if (typeof fetch !== "function") {
			setKitState({ bundles, ready: true, error: null });
			return;
		}
		let cancelled = false;
		setKitState({ bundles, ready: false, error: null });
		fetch(`/api/visual-kits?kits=${encodeURIComponent(missing.join(","))}`)
			.then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
			.then((data: { bundles?: Partial<Record<DemoKitId, DemoKitPayload>> }) => {
				if (data.bundles) {
					for (const [k, v] of Object.entries(data.bundles)) {
						if (v) clientKitCache.set(k as DemoKitId, v);
					}
				}
				if (!cancelled) {
					const next = readCachedBundles(declaredKits);
					if (next.missing.length > 0) {
						setKitState({
							bundles: next.bundles,
							ready: false,
							error: `Missing offline visual kit(s): ${next.missing.join(", ")}`,
						});
					} else {
						setKitState({ bundles: next.bundles, ready: true, error: null });
					}
				}
			})
			.catch((err: unknown) => {
				if (!cancelled) {
					const msg = err instanceof Error && err.message ? err.message : "Failed to load offline visual kits.";
					setKitState({ bundles, ready: false, error: msg });
				}
			});
		return () => {
			cancelled = true;
		};
	}, [declaredKits]);

	const [inverted, setInverted] = useState(initialInverted);
	const toggleInverted = (next: boolean) => {
		setInverted(next);
		if (!actions?.chatId || !messageId) return;
		void fetch(`/api/chats/${actions.chatId}/artifact-ui`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ input: { messageId, inverted: next } }),
		}).catch(() => {});
	};

	const srcDoc = useMemo(
		() =>
			buildDemoSrcDoc(html, {
				kits: declaredKits,
				kitBundles: kitState.bundles,
				initialTheme: initialThemeRef.current,
			}),
		[html, declaredKits, kitState.bundles],
	);

	const handleReset = () => {
		setState(INITIAL_DEMO_BRIDGE_STATE);
		setResetKey((k) => k + 1);
	};

	useEffect(() => {
		const onMessage = (event: MessageEvent) => {
			// Only messages from THIS demo's iframe (the sandbox gives it an
			// opaque origin; the window reference still matches).
			if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return;
			setState((prev) => reduceDemoBridgeState(prev, event.data));
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, []);

	return (
		<div className="rounded-xl border bg-card p-4 text-card-foreground" data-testid="demo-card">
			<div className="flex items-center justify-between gap-2">
				<div className="flex min-w-0 items-baseline gap-2">
					<span className="shrink-0 text-xs font-medium uppercase tracking-wide text-muted-foreground">
						interactive demo
					</span>
					<span className="truncate text-xs font-medium tracking-wide text-foreground">{title}</span>
				</div>
				<div className="flex shrink-0 items-center gap-1.5">
					{!themeAware && (
						<Toggle
							checked={inverted}
							onChange={toggleInverted}
							label="Invert demo brightness"
							title="Invert colors"
							discIcon={<InvertDiscIcon className="size-3" />}
						/>
					)}
					<button
						type="button"
						aria-label="Reset demo"
						title="Reset initial state"
						onClick={handleReset}
						data-testid="demo-reset"
						className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					>
						<RotateCcwIcon className="size-3.5" />
					</button>
					<button
						type="button"
						aria-label="Download demo as HTML"
						title="Download offline HTML"
						disabled={!kitState.ready}
						onClick={() => {
							if (!kitState.ready) return;
							downloadFile(`${slugFilename(title)}.html`, srcDoc, "text/html");
						}}
						data-testid="demo-download"
						className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
					>
						<DownloadIcon className="size-3.5" />
					</button>
					{overlay?.openDemo && (
						<button
							type="button"
							aria-label="Open demo fullscreen"
							title="Open fullscreen"
							disabled={!kitState.ready}
							onClick={() => {
								if (!kitState.ready) return;
								overlay.openDemo?.({
									title,
									srcDoc,
									themeAware,
									inverted: !themeAware && inverted,
								});
							}}
							data-testid="demo-open"
							className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
						>
							<MaximizeIcon className="size-3.5" />
						</button>
					)}
				</div>
			</div>
			{state.error && (
				<DemoErrorChip
					title={title}
					message={state.error}
					onSend={actions ? () => actions.sendText(`The demo "${title}" threw an error: ${state.error}`) : undefined}
				/>
			)}
			{kitState.ready ? (
				<iframe
					key={resetKey}
					ref={iframeRef}
					title={title}
					// allow-scripts ONLY — no allow-same-origin: the demo can run code
					// but never touch the app's storage, cookies, or DOM.
					sandbox="allow-scripts"
					srcDoc={srcDoc}
					onLoad={syncThemeToIframe}
					// scrolling OFF (owner, 2026-10-07): the bridge auto-sizes the
					// iframe to its content, so an internal scrollbar can only appear
					// before the first resize lands — and a scrollable iframe TRAPS
					// the wheel (session scrolling stalls over the demo). With
					// scrolling disabled the wheel chains straight to the session.
					scrolling="no"
					className={themeAware ? "mt-2 w-full rounded-lg border bg-background" : "mt-2 w-full rounded-lg border bg-white"}
					// content-box: the bridge reports the CONTENT height — with the
					// preflight's border-box the 2px border would eat into it and clip
					// the bottom of the demo (smoke finding, 2026-10-07).
					style={{
						height: state.height ?? 360,
						boxSizing: "content-box",
						filter: !themeAware && inverted ? "invert(1) hue-rotate(180deg)" : undefined,
					}}
					data-testid="demo-iframe"
				/>
			) : kitState.error ? (
				<div
					data-testid="demo-kit-error"
					className="mt-2 flex h-[360px] items-center justify-center rounded-lg border border-error/40 bg-error/10 px-4 text-center text-xs text-error"
				>
					Failed to load offline visual kits: {kitState.error}
				</div>
			) : (
				<div className="mt-2 flex h-[360px] items-center justify-center rounded-lg border bg-background text-xs text-muted-foreground">
					Loading offline visual kits…
				</div>
			)}
		</div>
	);
}

export function DemoErrorChip({
	title,
	message,
	onSend,
}: {
	title: string;
	message: string;
	onSend?: () => void;
}) {
	return (
		<div
			className="mt-2 flex flex-wrap items-center gap-2 rounded-lg bg-error/10 px-3 py-2 text-sm text-error"
			data-testid="demo-error-chip"
		>
			<span className="font-medium">This demo threw an error</span>
			<span className="min-w-0 flex-1 truncate font-mono text-xs" title={message}>
				{message}
			</span>
			{onSend && (
				<button
					type="button"
					onClick={onSend}
					className="rounded-md border border-error/40 px-2 py-1 text-xs font-medium hover:bg-error/15"
					data-testid="demo-error-send"
				>
					Send to teacher
				</button>
			)}
		</div>
	);
}

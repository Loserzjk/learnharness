"use client";

import { useCallback, useContext, useRef, useState } from "react";
import { ChatActionsContext } from "@/components/chat";
import { DownloadIcon, ImageIcon, MaximizeIcon } from "lucide-react";
import { InvertDiscIcon } from "@/components/artifacts/invert-disc";
import { Toggle } from "@/components/settings/controls";
import { useAppearance } from "@/components/settings/appearance";
import { useSessionMermaid } from "@/components/session-overlay";
import { downloadFile, slugFilename } from "@/components/artifacts/download";
import { DispatchCard } from "@/components/artifacts/dispatch-card";
import { SvgImage } from "@/components/artifacts/svg-image";
import { useImageSnapshot } from "@/components/artifacts/use-image-snapshot";
import { embedLearnerImage, type ArtifactPartProps, type VisualResult } from "@/src/core";
import { EChartsFigure } from "./echarts-figure";
import { downloadSvgAsPng } from "./export-png";
import { applyVisualThemeToSvg, resolveVisualThemePalette } from "./theme-tokens";

export function svgNaturalWidth(svg: string): number | null {
	const m = /<svg\b[^>]*?\bwidth\s*=\s*["']([^"']+)["'][^>]*>/i.exec(svg);
	if (!m) return null;
	const value = m[1]!.trim();
	const px = /^(\d+(?:\.\d+)?)(?:px)?$/i.exec(value);
	if (!px) return null;
	const n = Number.parseFloat(px[1]!);
	return Number.isFinite(n) && n > 0 ? n : null;
}

export function VisualCard({ part }: ArtifactPartProps) {
	if (part.state !== "output-available") {
		return <DispatchCard toolCallId={part.toolCallId} kind="visual" />;
	}
	const output = part.output as VisualResult | null | undefined;
	if (output && typeof output === "object" && typeof output.svg === "string") {
		return (
			<VisualOutputCard
				output={output}
				messageId={part.sourceMessageId}
				initialInverted={Boolean(output.ui?.inverted)}
			/>
		);
	}
	return <DispatchCard toolCallId={part.toolCallId} kind="visual" />;
}

export function VisualOutputCard({
	output,
	messageId,
	initialInverted = false,
}: {
	output: unknown;
	messageId?: string;
	initialInverted?: boolean;
}) {
	const result = output as VisualResult | undefined;
	const snapshot = useImageSnapshot(result?.image?.snapshotId);
	const rawSvg = result?.image && snapshot.image ? embedLearnerImage(result.svg, snapshot.image) : result?.svg ?? "";
	const overlay = useSessionMermaid();
	const actions = useContext(ChatActionsContext);
	const { resolvedMode, colors } = useAppearance();

	const [inverted, setInverted] = useState(initialInverted);
	const echartsSvgGetterRef = useRef<(() => string) | null>(null);
	const handleEChartsSvgGetterReady = useCallback((getter: (() => string) | null) => {
		echartsSvgGetterRef.current = getter;
	}, []);
	const toggleInverted = (next: boolean) => {
		setInverted(next);
		if (!actions?.chatId || !messageId) return;
		void fetch(`/api/chats/${actions.chatId}/artifact-ui`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ input: { messageId, inverted: next } }),
		}).catch(() => {});
	};

	const natural = result && typeof result.svg === "string" ? svgNaturalWidth(result.svg) : null;
	if (!result || typeof result.svg !== "string") {
		return (
			<div className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">
				Figure completed, but the result could not be displayed.
			</div>
		);
	}
	const failed = result.svg.length === 0;
	const isECharts = result.spec?.kind === "echarts";
	const echartsSpec = isECharts && result.spec?.kind === "echarts" ? result.spec : undefined;
	const themeAware = Boolean(result.renderMeta?.themeAware) || isECharts;
	const invertible = result.image === undefined && !themeAware;
	const shownInverted = invertible && inverted;
	const svg = themeAware ? applyVisualThemeToSvg(rawSvg, resolvedMode, colors) : rawSvg;
	const stem = result.spec?.title ? slugFilename(result.spec.title) : "figure";
	const exportSvg = () => (isECharts ? echartsSvgGetterRef.current?.() ?? svg : svg);

	if (failed) {
		return (
			<div className="rounded-xl border bg-card p-4 text-card-foreground" data-testid="visual-card-failed">
				<div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
					Figure
					<span className="rounded bg-error/15 px-1.5 py-0.5 text-error">failed</span>
				</div>
				<p className="mt-2 text-sm text-muted-foreground">{result.notes ?? "The figure could not be drawn."}</p>
			</div>
		);
	}
	if (result.image && !snapshot.image) {
		return (
			<div className="my-4 text-sm text-muted-foreground" role="status">
				{snapshot.failed ? "Image snapshot could not be loaded." : "Loading image…"}
			</div>
		);
	}

	const bg = themeAware ? resolveVisualThemePalette(resolvedMode, colors).bg : "#ffffff";

	return (
		<div
			className={!invertible || natural !== null ? "my-4 mx-auto w-fit max-w-full" : "my-4 w-full"}
			data-testid="visual-card"
		>
			<div
				className={
					!invertible || natural !== null
						? `w-fit max-w-full overflow-hidden rounded-lg ${themeAware ? "border border-border/60" : "bg-white"}`
						: `w-full overflow-hidden rounded-lg ${themeAware ? "border border-border/60" : "bg-white"}`
				}
				style={{ filter: shownInverted ? "invert(1) hue-rotate(180deg)" : undefined }}
				data-testid="visual-svg"
			>
				{echartsSpec ? (
					<EChartsFigure
						spec={echartsSpec}
						fallbackSvg={svg}
						mode={resolvedMode}
						colors={colors}
						onSvgGetterReady={handleEChartsSvgGetterReady}
					/>
				) : (
					<SvgImage
						svg={svg}
						width={natural ?? undefined}
						className={
							!invertible && !themeAware
								? "block h-auto w-auto max-h-[60vh] max-w-full"
								: natural !== null
									? "block h-auto max-w-full"
									: "block h-auto w-full"
						}
					/>
				)}
			</div>
			<div
				className={
					!invertible && !themeAware
						? "mt-2 flex w-0 min-w-full flex-wrap items-center justify-between gap-2"
						: "mt-2 flex items-center justify-between gap-2"
				}
			>
				<div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Figure</div>
				<div className={!invertible && !themeAware ? "ml-auto flex items-center gap-1.5" : "flex items-center gap-1.5"}>
					{invertible && (
						<Toggle
							checked={inverted}
							onChange={toggleInverted}
							label="Invert figure brightness"
							title="Invert colors"
							discIcon={<InvertDiscIcon className="size-3" />}
						/>
					)}
					<button
						type="button"
						aria-label="Download figure as SVG"
						title="Download as SVG"
						onClick={() => downloadFile(`${stem}.svg`, exportSvg(), "image/svg+xml")}
						data-testid="visual-download"
						className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					>
						<DownloadIcon className="size-3.5" />
					</button>
					<button
						type="button"
						aria-label="Download figure as PNG"
						title="Download as PNG"
						onClick={() => void downloadSvgAsPng(exportSvg(), `${stem}.png`, bg)}
						data-testid="visual-download-png"
						className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					>
						<ImageIcon className="size-3.5" />
					</button>
					{overlay && (
						<button
							type="button"
							aria-label="Open figure fullscreen"
							title="Open fullscreen"
							onClick={() => overlay.openFigure(exportSvg(), shownInverted, echartsSpec)}
							data-testid="visual-open"
							className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						>
							<MaximizeIcon className="size-3.5" />
						</button>
					)}
				</div>
			</div>
		</div>
	);
}

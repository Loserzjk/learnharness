"use client";

import { useEffect, useRef, useState } from "react";
import type { ECharts } from "echarts";
import { SvgImage } from "@/components/artifacts/svg-image";
import { buildEChartsOption, type EChartsVisualSpec, type RenderedMode, type ThemeColors } from "@/src/core";

export function EChartsFigure({
	spec,
	fallbackSvg,
	mode,
	colors,
	fullscreen = false,
	onSvgGetterReady,
}: {
	spec: EChartsVisualSpec;
	fallbackSvg: string;
	mode: RenderedMode;
	colors?: Partial<ThemeColors>;
	fullscreen?: boolean;
	onSvgGetterReady?: (getter: (() => string) | null) => void;
}) {
	const containerRef = useRef<HTMLDivElement | null>(null);
	const [mounted, setMounted] = useState(false);

	useEffect(() => {
		const el = containerRef.current;
		const hasLayoutDom =
			typeof document !== "undefined" &&
			typeof document.defaultView?.getComputedStyle === "function" &&
			el !== null &&
			el.clientWidth > 0 &&
			el.clientHeight > 0;
		if (!el || !hasLayoutDom) {
			setMounted(false);
			onSvgGetterReady?.(null);
			return;
		}
		let cancelled = false;
		let chart: ECharts | undefined;
		let ro: ResizeObserver | undefined;
		setMounted(false);
		void import("echarts").then(echarts => {
			if (cancelled) return;
			const instance = echarts.init(el, undefined, { renderer: "svg" });
			chart = instance;
			instance.setOption(buildEChartsOption(spec, mode, colors));
			setMounted(true);
			onSvgGetterReady?.(() => instance.renderToSVGString());
			if (typeof ResizeObserver !== "undefined") {
				ro = new ResizeObserver(() => instance.resize());
				ro.observe(el);
			}
		}).catch(() => {
			// The persisted SVG remains readable if the interactive engine fails.
			if (!cancelled) { setMounted(false); onSvgGetterReady?.(null); }
		});

		return () => {
			cancelled = true;
			onSvgGetterReady?.(null);
			ro?.disconnect();
			chart?.dispose();
		};
	}, [spec, mode, colors, onSvgGetterReady]);

	const width = spec.width ?? 640;
	const height = spec.height ?? 380;

	return (
		<div
			data-testid="visual-echarts"
			className={fullscreen ? "relative h-full w-full min-h-[360px]" : "relative w-full max-w-full"}
			style={fullscreen ? undefined : { width: `${width}px`, maxWidth: "100%", aspectRatio: `${width} / ${height}` }}
		>
			<div ref={containerRef} className="h-full w-full" />
			{!mounted && (
				<div className="pointer-events-none absolute inset-0 flex items-center justify-center">
					<SvgImage svg={fallbackSvg} className="block h-full w-full object-contain" />
				</div>
			)}
		</div>
	);
}

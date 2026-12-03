"use client";

import { useEffect, useRef, useState } from "react";
import * as echarts from "echarts";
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
		const chart = echarts.init(el, undefined, { renderer: "svg" });
		chart.setOption(buildEChartsOption(spec, mode, colors));
		setMounted(true);
		onSvgGetterReady?.(() => chart.renderToSVGString());

		const ro =
			typeof ResizeObserver !== "undefined"
				? new ResizeObserver(() => {
						chart.resize();
					})
				: null;
		ro?.observe(el);

		return () => {
			onSvgGetterReady?.(null);
			ro?.disconnect();
			chart.dispose();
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

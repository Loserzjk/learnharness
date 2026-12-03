import type { EChartsAxisSpec, EChartsVisualSeries, EChartsVisualSpec } from "./contracts/jobs.ts";
import type { RenderedMode, ThemeColors } from "./themes.ts";
import { resolveVisualThemePalette } from "./visual-theme.ts";

function buildAxis(axis: EChartsAxisSpec | undefined, defaultType: "category" | "value", fg: string, muted: string, border: string) {
	return {
		type: axis?.type ?? defaultType,
		name: axis?.name,
		data: axis?.data,
		min: axis?.min,
		max: axis?.max,
		nameTextStyle: { color: muted, fontSize: 12 },
		axisLabel: { color: muted, fontSize: 11 },
		axisLine: { lineStyle: { color: border } },
		splitLine: { lineStyle: { color: border, type: "dashed", opacity: 0.45 } },
	};
}

function buildErrorBarSeries(series: EChartsVisualSeries, index: number, fg: string): Record<string, unknown> | null {
	if (!series.errorData || series.errorData.length === 0) return null;
	const points: Array<[number, number, number]> = series.errorData.map((entry, idx) => {
		if (Array.isArray(entry)) {
			return [Number(entry[0]), Number(entry[1]), Number(entry[2])];
		}
		const base = Number(series.data[idx] ?? 0);
		const delta = Math.abs(Number(entry));
		return [idx, base - delta, base + delta];
	});

	return {
		type: "custom",
		name: series.name ? `${series.name} (±)` : `Error ${index + 1}`,
		silent: true,
		z: 10,
		data: points,
		renderItem: (_params: unknown, api: { value: (idx: number) => number; coord: (pt: [number, number]) => [number, number] }) => {
			const xVal = api.value(0);
			const lowPoint = api.coord([xVal, api.value(1)]);
			const highPoint = api.coord([xVal, api.value(2)]);
			const capHalf = 5;
			return {
				type: "group",
				children: [
					{
						type: "line",
						shape: { x1: highPoint[0], y1: highPoint[1], x2: lowPoint[0], y2: lowPoint[1] },
						style: { stroke: fg, lineWidth: 1.5 },
					},
					{
						type: "line",
						shape: { x1: highPoint[0] - capHalf, y1: highPoint[1], x2: highPoint[0] + capHalf, y2: highPoint[1] },
						style: { stroke: fg, lineWidth: 1.5 },
					},
					{
						type: "line",
						shape: { x1: lowPoint[0] - capHalf, y1: lowPoint[1], x2: lowPoint[0] + capHalf, y2: lowPoint[1] },
						style: { stroke: fg, lineWidth: 1.5 },
					},
				],
			};
		},
	};
}

/** Build a theme-synchronized ECharts option from a declarative EChartsVisualSpec.
 *  Pure and browser-safe so both SSR SVG compilation and live client charts share the exact same config. */
export function buildEChartsOption(
	spec: EChartsVisualSpec,
	mode: RenderedMode,
	colors?: Partial<ThemeColors>,
): Record<string, unknown> {
	const p = resolveVisualThemePalette(mode, colors);
	const chartPalette = [
		p.accent,
		p.success,
		p.warn,
		mode === "dark" ? "#a78bfa" : "#7c3aed",
		mode === "dark" ? "#f472b6" : "#db2777",
		mode === "dark" ? "#2dd4bf" : "#0d9488",
	];

	const hasCartesian = spec.series.some((s) => s.type === "bar" || s.type === "line" || s.type === "scatter" || s.type === "heatmap" || s.type === "custom");
	const hasHeatmap = spec.series.some((s) => s.type === "heatmap");
	const showLegend = spec.legend ?? spec.series.length > 1;
	const trigger = hasCartesian && !hasHeatmap && spec.series.every((s) => s.type !== "scatter") ? "axis" : "item";

	const builtSeries: Array<Record<string, unknown>> = [];
	for (const [idx, s] of spec.series.entries()) {
		builtSeries.push({
			name: s.name,
			type: s.type,
			data: s.data,
			smooth: s.smooth,
			stack: s.stack,
			...(s.areaStyle ? { areaStyle: { opacity: 0.22 } } : {}),
			...(s.type === "bar" ? { barMaxWidth: 44, itemStyle: { borderRadius: [4, 4, 0, 0] } } : {}),
			...(s.type === "scatter" ? { symbolSize: 9 } : {}),
		});
		const errSeries = buildErrorBarSeries(s, idx, p.fg);
		if (errSeries) builtSeries.push(errSeries);
	}

	const base: Record<string, unknown> = {
		backgroundColor: p.bg,
		color: chartPalette,
		animation: false,
		textStyle: {
			color: p.fg,
			fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif",
		},
		title: spec.title
			? {
					text: spec.title,
					subtext: spec.subtitle,
					left: "center",
					top: 8,
					textStyle: { color: p.fg, fontSize: 15, fontWeight: 600 },
					subtextStyle: { color: p.muted, fontSize: 12 },
				}
			: undefined,
		tooltip:
			spec.tooltip === false
				? { show: false }
				: {
						show: true,
						trigger,
						confine: true,
						backgroundColor: p.surface,
						borderColor: p.border,
						textStyle: { color: p.fg, fontSize: 12 },
					},
		legend: showLegend
			? {
					bottom: 8,
					textStyle: { color: p.muted, fontSize: 11 },
				}
			: undefined,
		grid: hasCartesian
			? {
					top: spec.title ? (spec.subtitle ? 64 : 48) : 28,
					right: 28,
					bottom: showLegend ? 48 : 32,
					left: 52,
					containLabel: true,
				}
			: undefined,
		xAxis: hasCartesian ? buildAxis(spec.xAxis, spec.xAxis?.data ? "category" : "value", p.fg, p.muted, p.border) : undefined,
		yAxis: hasCartesian ? buildAxis(spec.yAxis, spec.yAxis?.data ? "category" : "value", p.fg, p.muted, p.border) : undefined,
		visualMap: spec.visualMap
			? {
					min: spec.visualMap.min,
					max: spec.visualMap.max,
					text: spec.visualMap.text,
					calculable: true,
					orient: "horizontal",
					left: "center",
					bottom: 4,
					textStyle: { color: p.muted, fontSize: 11 },
					inRange: {
						color: mode === "dark" ? ["#1e293b", "#3b82f6", "#f59e0b"] : ["#eff6ff", "#3b82f6", "#1d4ed8"],
					},
				}
			: undefined,
		series: builtSeries,
	};

	if (spec.option && typeof spec.option === "object") {
		return { ...base, ...spec.option };
	}
	return base;
}

import * as echarts from "echarts";
import type { EChartsVisualSpec } from "../core/contracts/jobs.ts";
import { buildEChartsOption } from "../core/visual-echarts.ts";

const ALLOWED_SERIES_TYPES = new Set(["bar", "line", "scatter", "heatmap", "custom", "pie", "radar"]);
const EXTERNAL_URL_RE = /\bhttps?:\/\/[^\s"'<>]+/i;

function scanExternalUrls(value: unknown, errors: string[]): void {
	if (typeof value === "string") {
		if (EXTERNAL_URL_RE.test(value)) {
			errors.push("ECharts spec must not reference external http/https URLs (offline-only policy).");
		}
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) scanExternalUrls(item, errors);
		return;
	}
	if (value && typeof value === "object") {
		for (const v of Object.values(value)) scanExternalUrls(v, errors);
	}
}

export function validateEChartsSpec(spec: Partial<EChartsVisualSpec>): string[] {
	const errors: string[] = [];
	if (spec.width !== undefined && (typeof spec.width !== "number" || !Number.isFinite(spec.width) || spec.width < 120 || spec.width > 2400)) {
		errors.push(`Invalid ECharts width "${String(spec.width)}". Expected a finite number between 120 and 2400.`);
	}
	if (spec.height !== undefined && (typeof spec.height !== "number" || !Number.isFinite(spec.height) || spec.height < 120 || spec.height > 1800)) {
		errors.push(`Invalid ECharts height "${String(spec.height)}". Expected a finite number between 120 and 1800.`);
	}
	if (!Array.isArray(spec.series) || spec.series.length === 0) {
		errors.push("ECharts spec must include a non-empty series array.");
		return errors;
	}
	for (const [idx, s] of spec.series.entries()) {
		if (!s || typeof s !== "object") {
			errors.push(`Series at index ${idx} must be an object with type and data.`);
			continue;
		}
		if (typeof s.type !== "string" || !ALLOWED_SERIES_TYPES.has(s.type)) {
			errors.push(`Series ${idx} has invalid type "${String(s.type)}". Expected one of: ${Array.from(ALLOWED_SERIES_TYPES).join(", ")}.`);
		}
		if (!Array.isArray(s.data) || s.data.length === 0) {
			errors.push(`Series ${idx} must include a non-empty data array.`);
		}
		if (s.errorData !== undefined && !Array.isArray(s.errorData)) {
			errors.push(`Series ${idx} errorData must be an array when provided.`);
		}
	}
	scanExternalUrls(spec, errors);
	return errors;
}

export function compileEChartsToSvg(spec: EChartsVisualSpec): { svg: string; width: number; height: number } {
	const width = Math.round(spec.width ?? 640);
	const height = Math.round(spec.height ?? 380);
	const chart = echarts.init(null, null, {
		renderer: "svg",
		ssr: true,
		width,
		height,
	});
	try {
		const option = buildEChartsOption(spec, "light");
		chart.setOption(option);
		const svg = chart.renderToSVGString();
		return { svg, width, height };
	} finally {
		chart.dispose();
	}
}

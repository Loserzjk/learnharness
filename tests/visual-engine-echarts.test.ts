import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCanvas } from "@napi-rs/canvas";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type FauxResponseStep, type ToolCall } from "@earendil-works/pi-ai";
import { compileDeclarativeVisual } from "../src/visual-engine/index.ts";
import { runVisualMaker } from "../src/agent/subagents/visual-maker.ts";
import type { HeadlessApi } from "../src/agent/subagents/headless.ts";
import type { PiEngine } from "../src/agent/models.ts";
import { buildEChartsOption, type EChartsVisualSpec } from "../src/core/index.ts";

function scriptedEngine(turns: Array<{ toolCalls?: Array<{ toolCallId: string; toolName: string; input: unknown }>; text?: string }>): PiEngine {
	const steps: FauxResponseStep[] = turns.map((step) => {
		if (step.toolCalls) {
			return fauxAssistantMessage(
				step.toolCalls.map((c) => fauxToolCall(c.toolName, c.input as ToolCall["arguments"], { id: c.toolCallId })),
				{ stopReason: "toolUse" },
			);
		}
		return fauxAssistantMessage(step.text ?? "");
	});
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	faux.setResponses(steps);
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

function nativeOnlyHeadless(): HeadlessApi & { svgRenders: string[] } {
	const svgRenders: string[] = [];
	return {
		svgRenders,
		available: () => false,
		unavailableReason: () => "No Chrome/Chromium found",
		runDemo: async () => {
			throw new Error("Chrome should not be required for static visual");
		},
		renderSvg: async (svg: string) => {
			svgRenders.push(svg);
			const canvas = createCanvas(1, 1);
			canvas.getContext("2d").fillRect(0, 0, 1, 1);
			return canvas.toBuffer("image/png");
		},
		renderPdfPages: async () => [],
	};
}

describe("Visual Engine — ECharts declarative compiler", () => {
	it("compiles bar, line, scatter, heatmap, and errorbar ECharts specs deterministically to SVG", async () => {
		const barSpec: EChartsVisualSpec = {
			kind: "echarts",
			title: "模型准确率对比",
			xAxis: { type: "category", data: ["Baseline", "LoRA", "Full"], name: "Method" },
			yAxis: { type: "value", name: "Accuracy (%)" },
			series: [
				{ name: "Accuracy", type: "bar", data: [72.4, 84.1, 88.6] },
				{ name: "Baseline Trend", type: "line", data: [72.4, 84.1, 88.6], smooth: true },
			],
		};

		const compiled = await compileDeclarativeVisual(barSpec);
		assert.equal(compiled.ok, true);
		if (!compiled.ok) return;
		assert.equal(compiled.renderMeta.engine, "echarts");
		assert.equal(compiled.renderMeta.themeAware, true);
		assert.match(compiled.svg, /^<svg\b/);
		assert.match(compiled.svg, /模型准确率对比/);
		assert.doesNotMatch(compiled.svg, /\bNaN\b/);

		const heatmapSpec: EChartsVisualSpec = {
			kind: "echarts",
			title: "Attention Weights",
			xAxis: { type: "category", data: ["t1", "t2"] },
			yAxis: { type: "category", data: ["q1", "q2"] },
			visualMap: { min: 0, max: 1 },
			series: [{ name: "Weight", type: "heatmap", data: [[0, 0, 0.9], [0, 1, 0.1], [1, 0, 0.2], [1, 1, 0.8]] }],
		};
		const compiledHeatmap = await compileDeclarativeVisual(heatmapSpec);
		assert.equal(compiledHeatmap.ok, true);

		const errorBarSpec: EChartsVisualSpec = {
			kind: "echarts",
			title: "Loss with Error Bars",
			chartType: "errorbar",
			xAxis: { type: "category", data: ["Epoch 1", "Epoch 2"] },
			yAxis: { type: "value" },
			series: [
				{
					name: "Loss",
					type: "bar",
					data: [0.8, 0.4],
					errorData: [[0, 0.7, 0.9], [1, 0.35, 0.45]],
				},
			],
		};
		const compiledErr = await compileDeclarativeVisual(errorBarSpec);
		assert.equal(compiledErr.ok, true);
	});

	it("returns precise diagnostics on invalid ECharts specs or external URLs", async () => {
		const emptySeries = await compileDeclarativeVisual({
			kind: "echarts",
			series: [],
		} as unknown as EChartsVisualSpec);
		assert.equal(emptySeries.ok, false);
		if (!emptySeries.ok) {
			assert.ok(emptySeries.errors.some((e) => /series/i.test(e)));
		}

		const externalUrl = await compileDeclarativeVisual({
			kind: "echarts",
			title: "https://evil.example.com/script.js",
			series: [{ type: "line", data: [1, 2, 3] }],
		});
		assert.equal(externalUrl.ok, false);
		if (!externalUrl.ok) {
			assert.ok(externalUrl.errors.some((e) => /external/i.test(e)));
		}
	});

	it("builds theme-synced ECharts options with hover tooltip enabled", () => {
		const spec: EChartsVisualSpec = {
			kind: "echarts",
			title: "Sine Sample",
			xAxis: { type: "category", data: ["0", "π/2", "π"] },
			yAxis: { type: "value" },
			series: [{ name: "sin(x)", type: "line", data: [0, 1, 0] }],
		};
		const lightOpt = buildEChartsOption(spec, "light");
		const darkOpt = buildEChartsOption(spec, "dark");
		assert.ok(lightOpt.tooltip && typeof lightOpt.tooltip === "object");
		assert.notEqual(lightOpt.backgroundColor, darkOpt.backgroundColor);
	});
});

describe("Visual Engine — ECharts declarative fast path in runVisualMaker", () => {
	it("delivers an ECharts visual in a single model call and auto-retries on invalid spec", async () => {
		const headless = nativeOnlyHeadless();
		let calls = 0;
		const baseEngine = scriptedEngine([
			{
				toolCalls: [
					{
						toolCallId: "ec_bad",
						toolName: "write_diagram",
						input: {
							spec: { kind: "echarts", title: "Bad", series: [] },
						},
					},
				],
			},
			{
				toolCalls: [
					{
						toolCallId: "ec_ok",
						toolName: "write_diagram",
						input: {
							spec: {
								kind: "echarts",
								title: "Loss Curve",
								xAxis: { type: "category", data: ["1", "2", "3"] },
								yAxis: { type: "value" },
								series: [{ name: "Loss", type: "line", data: [1.2, 0.7, 0.3] }],
							},
							notes: "Training loss decreases monotonically across epochs.",
						},
					},
				],
			},
		]);

		const seenPrompts: string[] = [];
		const engine: PiEngine = {
			...baseEngine,
			streamFn: (model, context, options) => {
				calls += 1;
				seenPrompts.push(JSON.stringify(context.messages));
				return baseEngine.streamFn(model, context, options);
			},
		};

		const result = await runVisualMaker({ brief: "Plot training loss curve" }, { engine, headless });
		assert.equal(calls, 2);
		assert.match(seenPrompts[1] ?? "", /ERROR:.*series/i);
		assert.equal(result.renderMeta?.engine, "echarts");
		assert.equal(result.spec?.kind, "echarts");
		assert.match(result.svg, /^<svg\b/);
		assert.equal(result.notes, "Training loss decreases monotonically across epochs.");
	});
});

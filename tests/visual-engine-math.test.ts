import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCanvas } from "@napi-rs/canvas";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type FauxResponseStep, type ToolCall } from "@earendil-works/pi-ai";
import { compileDeclarativeVisual, createVisualTools } from "../src/visual-engine/index.ts";
import { runVisualMaker } from "../src/agent/subagents/visual-maker.ts";
import type { HeadlessApi } from "../src/agent/subagents/headless.ts";
import type { PiEngine } from "../src/agent/models.ts";
import type { MathVisualSpec } from "../src/core/index.ts";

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

describe("Visual Engine — math coordinate & KaTeX declarative compiler", () => {
	it("compiles explicit & parametric curves, tangents, shaded areas, vectors, key points, and KaTeX labels to pure vector SVG", async () => {
		const spec: MathVisualSpec = {
			kind: "math",
			title: "Parabola, Tangent & Unit Circle",
			xRange: [-2, 4],
			yRange: [-2, 5],
			xMathLabel: "x",
			yMathLabel: "y",
			grid: true,
			curves: [
				{ expr: "x^2 - 2*x", mathLabel: "f(x) = x^2 - 2x", tone: "accent" },
			],
			parametricCurves: [
				{ xExpr: "cos(t)", yExpr: "sin(t)", tRange: [0, 6.28318], tone: "muted", style: "dashed" },
			],
			tangents: [
				{ curveIndex: 0, x0: 2, mathLabel: "y = 2x - 4", tone: "warn" },
			],
			shadedAreas: [
				{ curveIndex: 0, xRange: [0, 2], mathLabel: "\\int_0^2 f(x)\\,dx", tone: "accent" },
			],
			vectors: [
				{ from: [0, 0], to: [1.5, 2], mathLabel: "\\vec{v}", tone: "success" },
			],
			points: [
				{ x: 1, y: -1, mathLabel: "(1, -1)", tone: "warn" },
			],
		};

		const compiled = await compileDeclarativeVisual(spec);
		assert.equal(compiled.ok, true);
		if (!compiled.ok) return;
		assert.equal(compiled.renderMeta.engine, "math");
		assert.equal(compiled.renderMeta.themeAware, true);
		assert.match(compiled.svg, /^<svg\b/);
		assert.match(compiled.svg, /<path\b/);
		assert.match(compiled.svg, /<line\b/);
		assert.match(compiled.svg, /<circle\b/);
		assert.match(compiled.svg, /data-katex="1"/, "KaTeX-compiled math labels should be marked in the vector SVG");
		assert.doesNotMatch(compiled.svg, /<foreignObject\b/i, "vector SVG must remain pure SVG without foreignObject for resvg & PNG export");
		assert.doesNotMatch(compiled.svg, /\bNaN\b/);

		// Deterministic: compiling the same spec twice yields identical SVG.
		const compiled2 = await compileDeclarativeVisual(spec);
		assert.equal(compiled2.ok, true);
		if (compiled2.ok) {
			assert.equal(compiled2.svg, compiled.svg);
		}
	});

	it("returns precise diagnostics on invalid math expressions, invalid LaTeX, or inverted ranges", async () => {
		const badExpr = await compileDeclarativeVisual({
			kind: "math",
			xRange: [4, -2],
			yRange: [-1, 1],
			curves: [{ expr: "sin(x", mathLabel: "\\frac{1}{" }],
		} as unknown as MathVisualSpec);

		assert.equal(badExpr.ok, false);
		if (badExpr.ok) return;
		assert.ok(badExpr.errors.some((e) => /xRange/i.test(e)));
		assert.ok(badExpr.errors.some((e) => /expr|parenthes/i.test(e)));
		assert.ok(badExpr.errors.some((e) => /LaTeX|KaTeX/i.test(e)));
	});
});

describe("Visual Engine — math declarative fast path in runVisualMaker", () => {
	it("delivers a math coordinate plot in a single call and auto-retries on invalid expression", async () => {
		const headless = nativeOnlyHeadless();
		let calls = 0;
		const baseEngine = scriptedEngine([
			{
				toolCalls: [
					{
						toolCallId: "m_bad",
						toolName: "write_diagram",
						input: {
							spec: {
								kind: "math",
								xRange: [-3, 3],
								yRange: [-2, 2],
								curves: [{ expr: "sin(x" }],
							},
						},
					},
				],
			},
			{
				toolCalls: [
					{
						toolCallId: "m_ok",
						toolName: "write_diagram",
						input: {
							spec: {
								kind: "math",
								title: "Sine and Tangent",
								xRange: [-3.14, 3.14],
								yRange: [-1.5, 1.5],
								curves: [{ expr: "sin(x)", mathLabel: "y = \\sin(x)", tone: "accent" }],
								tangents: [{ curveIndex: 0, x0: 0, mathLabel: "y = x", tone: "warn" }],
								points: [{ x: 0, y: 0, mathLabel: "(0,0)" }],
							},
							notes: "Plots y = sin(x) and its tangent line y = x at the origin.",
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

		const result = await runVisualMaker({ brief: "Plot sin(x) with tangent at x=0" }, { engine, headless });
		assert.equal(calls, 2);
		assert.match(seenPrompts[1] ?? "", /ERROR:/);
		assert.equal(result.renderMeta?.engine, "math");
		assert.equal(result.spec?.kind, "math");
		assert.match(result.svg, /^<svg\b/);
		assert.equal(result.notes, "Plots y = sin(x) and its tangent line y = x at the origin.");
	});

	it("advertises all four declarative engines (elk, mermaid, echarts, math) in write_diagram tool metadata", () => {
		const tools = createVisualTools({ declarative: true });
		const writeDiagram = tools.write_diagram;
		assert.ok(writeDiagram, "write_diagram tool should exist in declarative mode");
		assert.match(writeDiagram.description, /ELK/i);
		assert.match(writeDiagram.description, /Mermaid/i);
		assert.match(writeDiagram.description, /ECharts/i);
		assert.match(writeDiagram.description, /Math/i);
		const specDesc = String((writeDiagram.parameters as { properties?: { spec?: { description?: string } } })?.properties?.spec?.description ?? "");
		assert.match(specDesc, /"elk"/);
		assert.match(specDesc, /"mermaid"/);
		assert.match(specDesc, /"echarts"/);
		assert.match(specDesc, /"math"/);
	});
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCanvas } from "@napi-rs/canvas";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type FauxResponseStep, type ToolCall } from "@earendil-works/pi-ai";
import { compileDeclarativeVisual } from "../src/visual-engine/index.ts";
import { runVisualMaker } from "../src/agent/subagents/visual-maker.ts";
import type { HeadlessApi } from "../src/agent/subagents/headless.ts";
import type { PiEngine } from "../src/agent/models.ts";
import { setSteerUiInverted } from "../src/core/contracts.ts";
import { projectView } from "../src/core/view.ts";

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

describe("Visual Engine — ELK declarative compiler", () => {
	it("compiles a valid ELK architecture spec into a non-overlapping vector SVG", async () => {
		const compiled = await compileDeclarativeVisual({
			kind: "elk",
			title: "Request Pipeline",
			direction: "DOWN",
			nodes: [
				{ id: "client", label: "Client App", sublabel: "Browser UI", tone: "accent" },
				{ id: "api", label: "API Gateway", tone: "neutral" },
				{ id: "db", label: "Database", tone: "muted" },
			],
			edges: [
				{ from: "client", to: "api", label: "HTTP POST" },
				{ from: "api", to: "db", label: "Query", style: "dashed" },
			],
		});

		assert.equal(compiled.ok, true);
		if (!compiled.ok) return;
		assert.equal(compiled.renderMeta.engine, "elk");
		assert.equal(compiled.renderMeta.themeAware, true);
		assert.ok(compiled.renderMeta.width && compiled.renderMeta.width > 0);
		assert.ok(compiled.renderMeta.height && compiled.renderMeta.height > 0);
		assert.match(compiled.svg, /^<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
		assert.match(compiled.svg, /viewBox="0 0 \d+ \d+"/);
		assert.match(compiled.svg, /Client App/);
		assert.match(compiled.svg, /API Gateway/);
		assert.match(compiled.svg, /Database/);
		assert.match(compiled.svg, /HTTP POST/);
		assert.doesNotMatch(compiled.svg, /\bNaN\b/);
	});

	it("returns precise diagnostics when an ELK spec references an unknown node or has duplicate ids", async () => {
		const compiled = await compileDeclarativeVisual({
			kind: "elk",
			nodes: [
				{ id: "a", label: "Node A" },
				{ id: "a", label: "Duplicate A" },
			],
			edges: [{ from: "a", to: "missing" }],
		});

		assert.equal(compiled.ok, false);
		if (compiled.ok) return;
		assert.ok(compiled.errors.some((e) => /Duplicate node id: "a"/.test(e)));
		assert.ok(compiled.errors.some((e) => /unknown target node "missing"/i.test(e)));
	});

	it("compiles a compatible Mermaid flowchart spec deterministically offline", async () => {
		const compiled = await compileDeclarativeVisual({
			kind: "mermaid",
			title: "Control Flow",
			code: "flowchart LR\nA[Input] --> B[Process]\nB -->|ok| C[Output]",
		});

		assert.equal(compiled.ok, true);
		if (!compiled.ok) return;
		assert.equal(compiled.renderMeta.engine, "mermaid");
		assert.match(compiled.svg, /Input/);
		assert.match(compiled.svg, /Process/);
		assert.match(compiled.svg, /Output/);
		assert.match(compiled.svg, /ok/);
	});
});

describe("Visual Engine — declarative fast path & Chrome-free static SVG", () => {
	it("delivers an ELK diagram in a single model call via write_diagram", async () => {
		const headless = nativeOnlyHeadless();
		let calls = 0;
		const baseEngine = scriptedEngine([
			{
				toolCalls: [
					{
						toolCallId: "d1",
						toolName: "write_diagram",
						input: {
							spec: {
								kind: "elk",
								title: "Attention Flow",
								direction: "RIGHT",
								nodes: [
									{ id: "q", label: "Query" },
									{ id: "k", label: "Key" },
									{ id: "score", label: "Dot Product", tone: "accent" },
								],
								edges: [
									{ from: "q", to: "score" },
									{ from: "k", to: "score" },
								],
							},
							notes: "Attention score from Query and Key.",
						},
					},
				],
			},
		]);
		const engine: PiEngine = {
			...baseEngine,
			streamFn: (...args) => {
				calls++;
				return baseEngine.streamFn(...args);
			},
		};

		const result = await runVisualMaker({ brief: "Attention flow" }, { engine, headless });
		assert.equal(calls, 1, "declarative fast path finishes in 1 model call");
		assert.equal(result.notes, "Attention score from Query and Key.");
		assert.equal(result.renderMeta?.engine, "elk");
		assert.equal(result.spec?.kind, "elk");
		assert.match(result.svg, /<svg\b/);
		assert.match(result.svg, /Dot Product/);
	});

	it("auto-retries with precise diagnostics when write_diagram receives an invalid spec", async () => {
		const headless = nativeOnlyHeadless();
		const engine = scriptedEngine([
			{
				toolCalls: [
					{
						toolCallId: "d1",
						toolName: "write_diagram",
						input: {
							spec: {
								kind: "elk",
								nodes: [{ id: "a", label: "Start" }],
								edges: [{ from: "a", to: "nonexistent" }],
							},
						},
					},
				],
			},
			{
				toolCalls: [
					{
						toolCallId: "d2",
						toolName: "write_diagram",
						input: {
							spec: {
								kind: "elk",
								nodes: [
									{ id: "a", label: "Start" },
									{ id: "b", label: "End" },
								],
								edges: [{ from: "a", to: "b" }],
							},
							notes: "Fixed flow.",
						},
					},
				],
			},
		]);

		const result = await runVisualMaker({ brief: "Start to End" }, { engine, headless });
		assert.equal(result.notes, "Fixed flow.");
		assert.equal(result.renderMeta?.engine, "elk");
		assert.match(result.svg, /Start/);
		assert.match(result.svg, /End/);
	});

	it("runs freehand SVG path without Chrome when native renderSvg is available", async () => {
		const headless = nativeOnlyHeadless();
		const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="60" viewBox="0 0 100 60"><circle cx="50" cy="30" r="20"/></svg>';
		const engine = scriptedEngine([
			{ toolCalls: [{ toolCallId: "w1", toolName: "write_svg", input: { svg } }] },
			{ toolCalls: [{ toolCallId: "r1", toolName: "render_svg", input: {} }] },
			{ text: "Circle centered at (50, 30)." },
		]);

		const result = await runVisualMaker({ brief: "Draw a circle" }, { engine, headless });
		assert.equal(result.svg, svg);
		assert.equal(result.notes, "Circle centered at (50, 30).");
		assert.equal(headless.svgRenders.length, 1);
	});

	it("projects sourceMessageId onto inline visual tool parts and persists ui.inverted", () => {
		const rawMessages = [
			{
				id: "a1",
				role: "assistant",
				content: [{ type: "toolCall", id: "vis_1", name: "visual", arguments: { brief: "Draw" } }],
				api: "openai-completions",
				provider: "faux",
				model: "faux",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				stopReason: "toolUse",
				timestamp: 1,
			},
			{
				id: "tr_vis_1",
				role: "toolResult",
				toolCallId: "vis_1",
				toolName: "visual",
				content: [{ type: "text", text: "ok" }],
				details: { svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>' },
				isError: false,
				timestamp: 2,
			},
		] as const;

		const projected = projectView(rawMessages as never);
		const part = projected[0]?.parts.find((p) => p.type === "tool-visual");
		assert.equal(part?.sourceMessageId, "tr_vis_1");

		const updated = setSteerUiInverted(rawMessages as never, "tr_vis_1", true);
		const reprojected = projectView(updated);
		const updatedPart = reprojected[0]?.parts.find((p) => p.type === "tool-visual");
		assert.equal((updatedPart?.output as { ui?: { inverted?: boolean } })?.ui?.inverted, true);
	});
});

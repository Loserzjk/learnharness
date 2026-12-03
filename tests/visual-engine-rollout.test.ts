import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { composeInstructions, createPracticeAgent } from "../src/agent/teacher-agent.ts";

describe("visual-engine rollout across Teach, Paper, and Practice", () => {
	it("Teach prompt guides visual toward declarative fast paths (ELK/ECharts/Math+KaTeX) and demo toward offline LH Visual Kit", () => {
		const prompt = composeInstructions("teacher");
		assert.match(prompt, /ELK/i);
		assert.match(prompt, /ECharts/i);
		assert.match(prompt, /KaTeX/i);
		assert.match(prompt, /LH Visual Kit/);
	});

	it("Paper prompt distinguishes paper figures (show_image -> 图表对照台) from AI-drawn explanatory visuals/demos (visual/demo)", () => {
		const prompt = composeInstructions("paper");
		assert.match(prompt, /show_image/);
		assert.match(prompt, /图表对照台/);
		assert.match(prompt, /ELK/i);
		assert.match(prompt, /ECharts/i);
		assert.match(prompt, /KaTeX/i);
		assert.match(prompt, /LH Visual Kit/);
	});

	it("createPracticeAgent forwards toolToggles to filter visual and demo", () => {
		const jobs = { chatId: "c1", jobStore: null as never, spawn: (() => {}) as never, searchAvailable: () => false };
		const agent = createPracticeAgent(
			{ chatId: "c1", chatStore: { getChat: () => ({ messages: [], kind: "practice" }) }, jobs },
			{
				engine: {
					model: { api: "faux", provider: "faux", id: "faux-model", contextWindow: 8192 } as never,
					streamFn: (async () => {
						throw new Error("not streamed");
					}) as never,
				},
				toolToggles: { visual: false, demo: false },
			},
		);
		const names = ((agent as unknown as { state?: { tools?: Array<{ name: string }> } }).state?.tools ?? []).map((t) => t.name);
		assert.ok(!names.includes("visual"), "visual disabled by toolToggles");
		assert.ok(!names.includes("demo"), "demo disabled by toolToggles");
		assert.ok(names.includes("problem") && names.includes("conclude"));
	});
});

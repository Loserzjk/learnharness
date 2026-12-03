import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { runDemoBuilder } from "../src/agent/subagents/demo-builder.ts";
import { runDemoOnPage, type HeadlessApi } from "../src/agent/subagents/headless.ts";

describe("Visual Engine — offline demo builder & headless external-request diagnostic", () => {
	it("blocks external http/https requests in runDemoOnPage with a diagnostic steering to built-in offline kits", async () => {
		const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
		const emit = (event: string, ...args: unknown[]) => {
			for (const fn of listeners.get(event) ?? []) fn(...args);
		};
		let currentUrl = "about:blank";
		const fakePage = {
			url: () => currentUrl,
			goto: async (u: string) => {
				currentUrl = u;
				return null;
			},
			setRequestInterception: async () => {},
			setContent: async () => {
				const req = {
					url: () => "https://cdn.jsdelivr.net/npm/echarts@5/dist/echarts.min.js",
					continue: async () => {},
					abort: async () => {
						emit("requestfailed", {
							url: () => "https://cdn.jsdelivr.net/npm/echarts@5/dist/echarts.min.js",
							failure: () => ({ errorText: "net::ERR_ACCESS_DENIED" }),
						});
					},
				};
				emit("request", req);
			},
			on: (event: string, fn: (...args: unknown[]) => void) => {
				if (!listeners.has(event)) listeners.set(event, new Set());
				listeners.get(event)!.add(fn);
				return fakePage;
			},
			off: (event: string, fn: (...args: unknown[]) => void) => {
				listeners.get(event)?.delete(fn);
				return fakePage;
			},
			evaluate: async () => undefined,
		};

		const res = await runDemoOnPage(fakePage as unknown as Parameters<typeof runDemoOnPage>[0], "<p>test</p>", {
			settleMs: 1,
		});
		assert.equal(res.ok, false);
		assert.equal(res.failedRequests.length, 1);
		assert.match(res.failedRequests[0]!, /offline/i);
		assert.match(res.failedRequests[0]!, /kits|echarts|lh-visual-kit/i);
	});

	it("injects declared kits during headless verification while persisting only compact source + kits names", async () => {
		const compactHtml = "<!doctype html><html><head></head><body><div id='app'></div><script>if(!window.LHVisualKit||!window.echarts)throw new Error('missing kit');</script></body></html>";
		const seenVerifiedHtml: string[] = [];

		const fakeHeadless: HeadlessApi = {
			available: () => true,
			unavailableReason: () => null,
			runDemo: async (html) => {
				seenVerifiedHtml.push(html);
				return { consoleErrors: [], pageErrors: [], failedRequests: [], ok: true };
			},
			renderSvg: async () => {
				throw new Error("not used");
			},
			renderPdfPages: async () => {
				throw new Error("not used");
			},
		};

		const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"write_demo",
						{
							html: compactHtml,
							kits: ["lh-visual-kit", "echarts"],
							themeAware: true,
						},
						{ id: "c1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxToolCall("run_demo", {}, { id: "c2" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Built an interactive ECharts demo using LH Visual Kit."),
		]);

		const result = await runDemoBuilder(
			{ title: "Sine Wave", brief: "Interactive sine wave with frequency slider." },
			{ engine: { model: faux.getModel(), streamFn: faux.streamSimple }, headless: fakeHeadless },
		);

		assert.equal(result.html, compactHtml, "persisted DemoResult.html must remain compact source");
		assert.deepEqual(result.kits, ["lh-visual-kit", "echarts"]);
		assert.equal(result.themeAware, true);
		assert.doesNotMatch(result.html, /data-lh-kit=/, "persisted html must never inline kit payloads");

		assert.equal(seenVerifiedHtml.length, 1);
		assert.match(seenVerifiedHtml[0]!, /data-lh-kit="lh-visual-kit"/, "headless verification must receive assembled html with lh-visual-kit");
		assert.match(seenVerifiedHtml[0]!, /data-lh-kit="echarts"/, "headless verification must receive assembled html with echarts");
		assert.match(seenVerifiedHtml[0]!, /connect-src 'none'/, "headless verification must receive strict offline CSP");
	});
});

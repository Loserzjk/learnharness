import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { runDemoBuilder } from "../src/agent/subagents/demo-builder.ts";
import { headlessOverride, runDemoOnPage, type DemoRunResult, type HeadlessApi, type RunDemoOptions } from "../src/agent/subagents/headless.ts";
import { createJobRunner, demoModelOverride, visualModelOverride } from "../src/agent/subagents/runner.ts";
import { resolveSettings, sanitizeUserSettings, type SteerMessage } from "../src/core/index.ts";
import { parseAgentSettingsBody } from "../src/server/settings-body.ts";
import { chatStore } from "../src/store/chats.ts";
import { jobStore } from "../src/store/jobs.ts";

// Valid 1x1 transparent PNG so processImage() succeeds offline without external fixtures.
const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
	"base64",
);

function createFakePage(opts: {
	evaluateImpl?: (fnOrExpr: unknown, ...args: unknown[]) => Promise<unknown>;
	screenshotBuffer?: Buffer;
} = {}) {
	const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
	let currentUrl = "about:blank";
	let screenshotCalls = 0;

	const fakePage = {
		url: () => currentUrl,
		goto: async (u: string) => {
			currentUrl = u;
			return null;
		},
		setRequestInterception: async () => {},
		setContent: async () => {},
		on: (event: string, fn: (...args: unknown[]) => void) => {
			if (!listeners.has(event)) listeners.set(event, new Set());
			listeners.get(event)!.add(fn);
			return fakePage;
		},
		off: (event: string, fn: (...args: unknown[]) => void) => {
			listeners.get(event)?.delete(fn);
			return fakePage;
		},
		evaluate: async (fnOrExpr: unknown, ...args: unknown[]) => {
			if (opts.evaluateImpl) return opts.evaluateImpl(fnOrExpr, ...args);
			return undefined;
		},
		screenshot: async () => {
			screenshotCalls++;
			return opts.screenshotBuffer ?? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		},
	};

	return {
		page: fakePage as unknown as Parameters<typeof runDemoOnPage>[0],
		getScreenshotCalls: () => screenshotCalls,
	};
}

describe("Ticket 04 — fast headless verification & event-driven ready detection", () => {
	it("resolves immediately on ready signal without waiting for the fallback settleMs cap", async () => {
		const { page } = createFakePage({
			evaluateImpl: async (fnOrExpr) => {
				if (typeof fnOrExpr === "function") {
					const src = fnOrExpr.toString();
					if (src.includes("__LH_DEMO_READY__")) {
						return { ready: true, reason: "lh-ready" };
					}
					if (src.includes("scrollWidth")) {
						return { issues: [] };
					}
				}
				return undefined;
			},
		});

		const started = Date.now();
		const res = await runDemoOnPage(page, "<!doctype html><html><body><main>Ready</main></body></html>", {
			settleMs: 5000,
		});
		const elapsed = Date.now() - started;

		assert.equal(res.ok, true);
		assert.ok(elapsed < 1000, `expected event-driven ready to finish well under 5000ms cap, took ${elapsed}ms`);
	});
});

describe("Ticket 04 — DOM layout health checks & self-heal", () => {
	it("detects blank screen, zero-height container, and horizontal overflow in runDemoOnPage", async () => {
		const cases: Array<{ name: string; issues: string[]; expectedPattern: RegExp }> = [
			{
				name: "blank screen",
				issues: ["blank screen: no visible text, canvas, SVG, or interactive controls rendered"],
				expectedPattern: /blank screen/i,
			},
			{
				name: "zero-height container",
				issues: ["zero-height container: main container has 0px height"],
				expectedPattern: /zero-height/i,
			},
			{
				name: "horizontal overflow",
				issues: ["horizontal overflow: content width (1280px) exceeds viewport width (800px)"],
				expectedPattern: /horizontal overflow/i,
			},
		];

		for (const c of cases) {
			const { page } = createFakePage({
				evaluateImpl: async (fnOrExpr) => {
					if (typeof fnOrExpr === "function") {
						const src = fnOrExpr.toString();
						if (src.includes("__LH_DEMO_READY__")) return { ready: true, reason: "lh-ready" };
						if (src.includes("scrollWidth")) return { issues: c.issues };
					}
					return undefined;
				},
			});

			const res = await runDemoOnPage(page, "<!doctype html><html><body></body></html>", { settleMs: 100 });
			assert.equal(res.ok, false, `${c.name} must mark DemoRunResult.ok = false`);
			assert.ok((res.layoutIssues?.length ?? 0) >= 1, `${c.name} must populate layoutIssues`);
			assert.match(res.layoutIssues![0]!, c.expectedPattern);
		}
	});

	it("feeds layout diagnostics back to demoBuilder for self-heal retry and blocks unhealed demos", async () => {
		const brokenHtml = "<!doctype html><html><body><main style='width:2000px'></main></body></html>";
		const fixedHtml = "<!doctype html><html><body><main style='width:100%'>Fixed</main></body></html>";
		let runCount = 0;

		const fakeHeadless: HeadlessApi = {
			available: () => true,
			unavailableReason: () => null,
			runDemo: async (html): Promise<DemoRunResult> => {
				runCount++;
				if (html.includes("width:2000px")) {
					return {
						consoleErrors: [],
						pageErrors: [],
						failedRequests: [],
						layoutIssues: ["horizontal overflow: content width (2000px) exceeds viewport width (800px)"],
						ok: false,
					};
				}
				return { consoleErrors: [], pageErrors: [], failedRequests: [], layoutIssues: [], ok: true };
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
			fauxAssistantMessage([fauxToolCall("write_demo", { html: brokenHtml }, { id: "c1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("run_demo", {}, { id: "c2" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("write_demo", { html: fixedHtml }, { id: "c3" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("run_demo", {}, { id: "c4" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Fixed horizontal overflow; ready to use."),
		]);

		const okResult = await runDemoBuilder(
			{ title: "Overflow Fix", brief: "Test self-heal" },
			{ engine: { model: faux.getModel(), streamFn: faux.streamSimple }, headless: fakeHeadless },
		);

		assert.equal(runCount, 2);
		assert.equal(okResult.html, fixedHtml);
		assert.equal(okResult.tested, true);

		// Verify gate blocks unhealed demo when model skips re-testing or layout fails
		const fauxUnhealed = createFauxCore({ tokenSize: { min: 64, max: 64 } });
		fauxUnhealed.setResponses([
			fauxAssistantMessage([fauxToolCall("write_demo", { html: brokenHtml }, { id: "u1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Done!"),
		]);

		const failedResult = await runDemoBuilder(
			{ title: "Unhealed Demo", brief: "Should be blocked" },
			{ engine: { model: fauxUnhealed.getModel(), streamFn: fauxUnhealed.streamSimple }, headless: fakeHeadless },
		);
		assert.equal(failedResult.html, "");
		assert.equal(failedResult.tested, true);
		assert.match(failedResult.notes ?? "", /FAILED:.*horizontal overflow/i);
	});
});

describe("Ticket 04 — AgentSettings.demoVisionReview (default off)", () => {
	it("defaults demoVisionReview to false and validates boolean values in settings + API parser", () => {
		const defaults = resolveSettings(null);
		assert.equal(defaults.agent.demoVisionReview, false);

		const sanitizedOn = sanitizeUserSettings({ version: 1, agent: { demoVisionReview: true } });
		assert.equal(sanitizedOn?.agent?.demoVisionReview, true);
		assert.equal(resolveSettings(sanitizedOn).agent.demoVisionReview, true);

		const parsedOk = parseAgentSettingsBody({ demoVisionReview: true });
		assert.equal(parsedOk.ok, true);
		if (parsedOk.ok) assert.equal(parsedOk.settings.demoVisionReview, true);

		const parsedBad = parseAgentSettingsBody({ demoVisionReview: "yes" });
		assert.equal(parsedBad.ok, false);
	});
});

describe("Ticket 04 — optional demo screenshot vision review", () => {
	it("captures screenshot in runDemoOnPage only when opts.screenshot is true", async () => {
		const { page, getScreenshotCalls } = createFakePage({
			screenshotBuffer: TINY_PNG,
			evaluateImpl: async (fnOrExpr) => {
				if (typeof fnOrExpr === "function") {
					const src = fnOrExpr.toString();
					if (src.includes("__LH_DEMO_READY__")) return { ready: true, reason: "lh-ready" };
					if (src.includes("scrollWidth")) return { issues: [] };
				}
				return undefined;
			},
		});

		const withoutShot = await runDemoOnPage(page, "<main>Ok</main>", { settleMs: 50 });
		assert.equal(withoutShot.ok, true);
		assert.equal(withoutShot.screenshot, undefined);
		assert.equal(getScreenshotCalls(), 0);

		const withShot = await runDemoOnPage(page, "<main>Ok</main>", { settleMs: 50, screenshot: true });
		assert.equal(withShot.ok, true);
		assert.ok(Buffer.isBuffer(withShot.screenshot));
		assert.equal(getScreenshotCalls(), 1);
	});

	it("skips vision review when demoVisionReview is false (default) in createJobRunner", async () => {
		const html = "<!doctype html><html><body><main>Fast Demo</main></body></html>";
		const seenOpts: Array<RunDemoOptions | undefined> = [];
		let visionCalls = 0;

		const chat = chatStore.createChat("Demo Vision Off");
		const job = jobStore.createJob({ kind: "demo", chatId: chat.id, toolCallId: "call-vision-off" });
		const steers: SteerMessage[] = [];

		const builderFaux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
		builderFaux.setResponses([
			fauxAssistantMessage([fauxToolCall("write_demo", { html }, { id: "w1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("run_demo", {}, { id: "r1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Ready."),
		]);

		const visionFaux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
		visionFaux.setResponses([fauxAssistantMessage("PASS")]);

		headlessOverride.current = {
			available: () => true,
			unavailableReason: () => null,
			runDemo: async (_h, opts) => {
				seenOpts.push(opts);
				return { consoleErrors: [], pageErrors: [], failedRequests: [], ok: true };
			},
			renderSvg: async () => {
				throw new Error("not used");
			},
			renderPdfPages: async () => {
				throw new Error("not used");
			},
		};
		demoModelOverride.current = { model: builderFaux.getModel(), streamFn: builderFaux.streamSimple };
		visualModelOverride.current = {
			model: visionFaux.getModel(),
			streamFn: (...args) => {
				visionCalls++;
				return visionFaux.streamSimple(...args);
			},
		};

		try {
			const runner = createJobRunner({
				chatStore,
				jobStore,
				deliver: async (steer) => {
					steers.push(steer);
				},
				demoVisionReview: () => false,
			});
			await runner.runJob(job.id, { title: "Fast Demo", brief: "Build fast demo" });
		} finally {
			headlessOverride.current = undefined;
			demoModelOverride.current = undefined;
			visualModelOverride.current = undefined;
			chatStore.deleteChat(chat.id);
		}

		assert.equal(seenOpts.length, 1);
		assert.notEqual(seenOpts[0]?.screenshot, true);
		assert.equal(visionCalls, 0);
		assert.equal(steers.length, 1);
	});

	it("runs vision review when demoVisionReview is true, feeds issues back to fix, and blocks unapproved demos", async () => {
		const badLayoutHtml = "<!doctype html><html><body><main>Overlapping labels</main></body></html>";
		const goodLayoutHtml = "<!doctype html><html><body><main>Clean layout</main></body></html>";
		const seenOpts: Array<RunDemoOptions | undefined> = [];
		let visionCalls = 0;

		const chat = chatStore.createChat("Demo Vision On");
		const job = jobStore.createJob({ kind: "demo", chatId: chat.id, toolCallId: "call-vision-on" });
		const steers: SteerMessage[] = [];

		const builderFaux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
		builderFaux.setResponses([
			fauxAssistantMessage([fauxToolCall("write_demo", { html: badLayoutHtml }, { id: "w1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("run_demo", {}, { id: "r1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("write_demo", { html: goodLayoutHtml }, { id: "w2" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("run_demo", {}, { id: "r2" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Fixed spacing and verified visually."),
		]);

		const visionFaux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
		visionFaux.setResponses([
			fauxAssistantMessage("ISSUES: Slider label overlaps the chart title; add 16px top margin."),
			fauxAssistantMessage("PASS: Layout is clean and legible."),
		]);

		headlessOverride.current = {
			available: () => true,
			unavailableReason: () => null,
			runDemo: async (_h, opts) => {
				seenOpts.push(opts);
				return {
					consoleErrors: [],
					pageErrors: [],
					failedRequests: [],
					screenshot: opts?.screenshot ? TINY_PNG : undefined,
					ok: true,
				};
			},
			renderSvg: async () => {
				throw new Error("not used");
			},
			renderPdfPages: async () => {
				throw new Error("not used");
			},
		};
		demoModelOverride.current = { model: builderFaux.getModel(), streamFn: builderFaux.streamSimple };
		visualModelOverride.current = {
			model: visionFaux.getModel(),
			streamFn: (...args) => {
				visionCalls++;
				return visionFaux.streamSimple(...args);
			},
		};

		try {
			const runner = createJobRunner({
				chatStore,
				jobStore,
				deliver: async (steer) => {
					steers.push(steer);
				},
				demoVisionReview: () => true,
			});
			await runner.runJob(job.id, { title: "Reviewed Demo", brief: "Build reviewed demo" });

			const done = jobStore.getJob(job.id)!;
			assert.equal(done.status, "done");
			assert.equal(seenOpts.length, 2);
			assert.equal(seenOpts[0]?.screenshot, true);
			assert.equal(seenOpts[1]?.screenshot, true);
			assert.equal(visionCalls, 2);
			assert.equal(steers.length, 1);
			assert.match(steers[0]?.content ?? "", /Reviewed Demo/);
		} finally {
			headlessOverride.current = undefined;
			demoModelOverride.current = undefined;
			visualModelOverride.current = undefined;
			chatStore.deleteChat(chat.id);
		}

		// Verify gate blocks delivery if vision review still rejects at the end
		const rejectedBuilder = createFauxCore({ tokenSize: { min: 64, max: 64 } });
		rejectedBuilder.setResponses([
			fauxAssistantMessage([fauxToolCall("write_demo", { html: badLayoutHtml }, { id: "u1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Done."),
		]);
		const rejectingVision = createFauxCore({ tokenSize: { min: 64, max: 64 } });
		rejectingVision.setResponses([fauxAssistantMessage("ISSUES: Chart text is clipped off-screen.")]);

		const blocked = await runDemoBuilder(
			{ title: "Blocked Demo", brief: "Should fail vision gate" },
			{
				engine: { model: rejectedBuilder.getModel(), streamFn: rejectedBuilder.streamSimple },
				visionEngine: { model: rejectingVision.getModel(), streamFn: rejectingVision.streamSimple },
				visionReview: true,
				headless: {
					available: () => true,
					unavailableReason: () => null,
					runDemo: async (_h, opts) => ({
						consoleErrors: [],
						pageErrors: [],
						failedRequests: [],
						screenshot: opts?.screenshot ? TINY_PNG : undefined,
						ok: true,
					}),
					renderSvg: async () => {
						throw new Error("not used");
					},
					renderPdfPages: async () => {
						throw new Error("not used");
					},
				},
			},
		);
		assert.equal(blocked.html, "");
		assert.equal(blocked.tested, true);
		assert.match(blocked.notes ?? "", /FAILED:.*vision/i);
	});
});

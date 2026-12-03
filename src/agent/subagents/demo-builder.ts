import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import { serverExecute } from "../tool-execute.ts";
import type { PiEngine } from "../models.ts";
import { processImage } from "../image-processing/index.ts";
import { runSubagent } from "./pi-run.ts";
import {
	assembleDemoDocument,
	normalizeDemoKits,
	resolveVisualThemePalette,
	type DemoKitId,
	type DemoResult,
} from "../../core/index.ts";
import { resolveOfflineKitBundles } from "../../visual-engine/kits.ts";
import { getHeadless, type DemoRunResult, type HeadlessApi } from "./headless.ts";
import { healToolRecord } from "../tools/heal.ts";

/**
 * The demo-builder sub-agent (vision §2 interactive demos + §2.5 "sub-agents
 * verify; they never one-shot"): given a brief it writes a self-contained
 * single-file HTML/JS demo, TESTS IT HEADLESSLY (run_demo), and iterates
 * fix → re-run until clean — before anything reaches the lesson.
 *
 * Shape: a ToolLoopAgent with two executable tools (write_demo / run_demo) —
 * the engine is injectable (tests use a scripted faux engine) and the headless
 * API is injectable (tests use a fake; production uses the app's own
 * Chromium browser service, system Chrome as fallback).
 *
 * Failure semantics (decided in the W6 brief): `tested: true` means "the
 * verify loop ran"; on failure the result is { title, html: "", tested: true,
 * notes: "FAILED: <reason>" } — the card renders the failure note, no iframe.
 * The job wrapper treats html === "" as failure and marks the job error.
 */

export interface DemoBuilderInput {
	title: string;
	brief: string;
}

export interface DemoBuilderOptions {
	/** Test seam: scripted engine; production uses the demoBuilder role. */
	engine?: PiEngine;
	headless?: HeadlessApi;
	/** Optional assistant-turn cap; omitted = no turn-count limit. */
	maxSteps?: number;
	/** Live activity-line callback (updates the job record). */
	onActivity?: (line: string) => void;
	/** Kills the run mid-model-call (2026-09 real-kill abort semantics). */
	abortSignal?: AbortSignal;
	/** Money channel: one call per agent step, folded into JobRecord.usage. */
	onUsage?: (usage: Usage) => void;
	/** Debug: raw provider-event recording key (LH_PROVIDER_EVENTS=1). */
	chatId?: string;
	/** Optional first-screen screenshot vision review (default false). */
	visionReview?: boolean;
	/** Engine for vision review (defaults to visualMaker/vision slot when wired by runner). */
	visionEngine?: PiEngine;
}

const INSTRUCTIONS = `You are a demo builder — a specialist sub-agent inside a learning application. You
receive a brief for ONE interactive teaching instrument and deliver a single self-contained HTML document
that runs it. You never see the lesson; the brief is everything you know.

Runtime contract (the document runs in a strict OFFLINE sandboxed iframe, sandbox="allow-scripts", opaque origin, connect-src 'none'):
- NEVER use external CDN URLs (https:// or http://) — all external network requests are blocked by CSP and headless verification.
- Declare built-in offline kits in write_demo's \`kits\` array instead, and the runtime injects them for you:
  * "lh-visual-kit": lightweight UI & canvas/SVG shell (window.LHVisualKit / window.LH: shell, slider, toggle, stepper, playPause, legend, canvas, svg, coords, theme, onTheme, ready) + semantic theme CSS vars (--lh-bg, --lh-surface, --lh-border, --lh-fg, --lh-muted, --lh-accent, etc.).
  * "echarts": window.echarts for interactive charts.
  * "elk": window.ELK for layered graph/architecture layout.
  * "mermaid": window.mermaid for flowcharts/sequence/state diagrams.
  * "katex": window.katex (+ offline fonts/CSS) for LaTeX math.
  * "math-plot": standalone coordinate & plotting helpers (window.LHMathPlot / window.LH.coords: coords, setupHiDPICanvas, drawGrid, drawAxes, drawCurve, drawParametric, drawTangent, drawVector, drawPoint, shadeArea).
- Set \`themeAware: true\` when your demo uses semantic --lh-* CSS vars or LHVisualKit.onTheme(...) so it natively adapts to LearnHarness light/dark themes.
- NO localStorage, sessionStorage, or document.cookie — the sandbox makes them throw.
- The parent sizes the iframe to the document height automatically; just build normal flowing layout.
  Make the demo fill the width and size its own height sensibly.

Build quality:
- The demo must directly serve the brief: every control named in the brief must exist and do the thing.
- Controls need labels; sliders/inputs need current-value readouts. A learner should operate it unguided.
- Smooth enough interaction; requestAnimationFrame for animation, not setInterval when it matters.
- Native theme adaptation: style backgrounds, surfaces, borders, and text using semantic \`--lh-*\` CSS variables (\`--lh-bg\`, \`--lh-surface\`, \`--lh-border\`, \`--lh-fg\`, \`--lh-muted\`, \`--lh-accent\`) or \`LHVisualKit.theme()\` / \`LHVisualKit.onTheme(...)\` so the demo adapts natively to both light and dark modes (never hardcode a fixed light background).

THE HOUSE RULE — never deliver untested:
1. Call write_demo with the complete HTML document.
2. Call run_demo. It loads the file in a headless browser, waits for LHVisualKit.ready() or DOM stability (capped at ~2s), and reports console errors, uncaught
   errors (window.onerror), failed requests, and DOM layout issues (blank screen, zero-height container, horizontal overflow). Optionally pass a probe: a JS expression evaluated in
   the page (e.g. "typeof window.simulate === 'function'" or a state assertion) to check deeper.
3. If run_demo reports problems, FIX the document and call write_demo again, then run_demo again.
   Iterate until run_demo reports PASSED.
4. Only then finish. Your final message is 1-3 sentences of NOTES for the teacher (what the demo shows,
   its controls, what to try) — NEVER the HTML itself.

Never claim success you did not see: a PASSED run_demo is the only definition of done.`;

interface BuilderState {
	html: string | null;
	kits: DemoKitId[];
	themeAware: boolean | undefined;
	/** The html that the last run_demo tested (null = never tested). */
	testedHtml: string | null;
	lastResult: DemoRunResult | null;
	visionApproved: boolean;
	visionFeedback: string | null;
}

const VISION_REVIEW_PROMPT = `You are a visual QA reviewer for an interactive teaching demo.
Inspect the attached first-screen screenshot for obvious visual or layout defects:
- overlapping text or controls
- clipped/truncated labels or charts
- unreadable contrast or illegible layout
- broken/collapsed UI or empty chart area

If the layout and readability look clean, reply starting with "PASS" (e.g. "PASS: clean layout").
If there are clear visual/layout problems, reply starting with "ISSUES:" followed by concrete, actionable fixes.`;

interface VisionReviewContext {
	engine: PiEngine;
	title: string;
	brief: string;
	abortSignal?: AbortSignal;
	onUsage?: (usage: Usage) => void;
	chatId?: string;
}

async function reviewDemoScreenshot(
	ctx: VisionReviewContext,
	screenshot: Buffer,
): Promise<{ approved: true } | { approved: false; feedback: string }> {
	const processed = await processImage(screenshot, "image/png", {
		resizeOptions: ctx.engine.model.inputLimits?.images?.resize,
	});
	if (!processed.ok) {
		return { approved: false, feedback: `screenshot processing failed: ${processed.message}` };
	}
	const reviewResult = await runSubagent([], {
		role: "visualMaker",
		engine: ctx.engine,
		systemPrompt: VISION_REVIEW_PROMPT,
		messages: [
			{
				role: "user",
				content: [
					{
						type: "text",
						text: [
							`Demo title: ${ctx.title}`,
							`Brief: ${ctx.brief}`,
							...processed.hints,
							"Review this first-screen screenshot. Reply with PASS or ISSUES: <concrete fixes>.",
						].join("\n"),
					},
					{ type: "image", data: processed.data, mimeType: processed.mimeType },
				],
				timestamp: Date.now(),
			},
		],
		maxTurns: 1,
		abortSignal: ctx.abortSignal,
		onUsage: ctx.onUsage,
		chatId: ctx.chatId,
	});
	const verdict = reviewResult.text.trim();
	if (/^PASS\b/i.test(verdict)) {
		return { approved: true };
	}
	const feedback = verdict.replace(/^ISSUES:\s*/i, "").trim() || "Visual review reported layout or readability issues.";
	return { approved: false, feedback };
}

const writeDemoInput = Type.Object({
	html: Type.String({ description: "The compact HTML document: <!doctype html>…</html>, domain logic inline (never paste third-party library source)." }),
	kits: Type.Optional(
		Type.Array(Type.String(), {
			description: "Optional offline kits to inject on demand: 'lh-visual-kit', 'echarts', 'elk', 'mermaid', 'katex', 'math-plot'.",
		}),
	),
	themeAware: Type.Optional(
		Type.Boolean({
			description: "Set true when the demo uses semantic --lh-* CSS vars or LHVisualKit.onTheme for native light/dark theme sync.",
		}),
	),
});

const runDemoInput = Type.Object({
	probe: Type.Optional(
		Type.String({
			description:
				"Optional JS expression evaluated in the page after settling, e.g. \"document.querySelectorAll('input').length\".",

		}),
	),
});

export function createDemoBuilderTools(
	state: BuilderState,
	headless: HeadlessApi,
	onActivity?: (line: string) => void,
	visionCtx?: VisionReviewContext,
): Record<string, AgentTool<any>> {
	return healToolRecord({
		write_demo: {
			name: "write_demo",
			label: "write_demo",
			description:
				"Write the complete self-contained HTML document for the demo (overwrites any previous version). " +
				"Always follow with run_demo to test it headlessly.",
			parameters: writeDemoInput,
			execute: serverExecute("write_demo", writeDemoInput, async ({ html, kits, themeAware }) => {
				if (!html || html.trim().length === 0) return "ERROR: empty document — write the full HTML.";
				state.html = html;
				state.kits = normalizeDemoKits(kits);
				state.themeAware = themeAware ?? (state.kits.includes("lh-visual-kit") ? true : undefined);
				state.visionApproved = false;
				state.visionFeedback = null;
				onActivity?.(`write_demo: ${(html.length / 1024).toFixed(1)} KB`);
				return `Saved (${html.length} bytes). Now call run_demo to test it — never deliver untested.`;
			}),
		},
		run_demo: {
			name: "run_demo",
			label: "run_demo",
			description:
				"Headlessly execute the current demo in a browser and report console errors, uncaught errors, and failed requests. " +
				"Optionally pass a probe expression to assert on page state.",
			parameters: runDemoInput,
			execute: serverExecute("run_demo", runDemoInput, async ({ probe }) => {
				if (!state.html) return "ERROR: nothing to run — call write_demo first.";
				const reason = headless.unavailableReason();
				if (reason) return `HEADLESS UNAVAILABLE: ${reason}`;
				let result: DemoRunResult;
				const runOpts = {
					...(probe ? { probe } : {}),
					...(visionCtx ? { screenshot: true } : {}),
				};
				try {
					const assembled = assembleDemoForVerification(state);
					result = await headless.runDemo(assembled, Object.keys(runOpts).length > 0 ? runOpts : undefined);
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					onActivity?.("run_demo: browser error");
					return `HEADLESS ERROR (retrying may help): ${msg}`;
				}
				state.testedHtml = state.html;
				state.lastResult = result;
				if (result.ok && visionCtx && result.screenshot) {
					onActivity?.("run_demo: vision review");
					const review = await reviewDemoScreenshot(visionCtx, result.screenshot);
					if (!review.approved) {
						state.visionApproved = false;
						state.visionFeedback = review.feedback;
						onActivity?.("run_demo: vision issues");
						return [
							`FAILED: Vision review found layout/readability issues:`,
							`- ${review.feedback}`,
							"Fix the document (write_demo) and re-test (run_demo).",
						].join("\n");
					}
					state.visionApproved = true;
					state.visionFeedback = null;
				} else {
					state.visionApproved = !visionCtx;
					state.visionFeedback = null;
				}
				onActivity?.(
					result.ok ? "run_demo: clean" : `run_demo: ${summarizeCounts(result)}`,
				);
				return formatRunResult(result);
			}),
		},
	});
}

function summarizeCounts(result: DemoRunResult): string {
	const layoutCount = result.layoutIssues?.length ?? 0;
	const counts = [
		result.consoleErrors.length > 0 ? `${result.consoleErrors.length} console error${result.consoleErrors.length === 1 ? "" : "s"}` : null,
		result.pageErrors.length > 0 ? `${result.pageErrors.length} page error${result.pageErrors.length === 1 ? "" : "s"}` : null,
		result.failedRequests.length > 0 ? `${result.failedRequests.length} failed request${result.failedRequests.length === 1 ? "" : "s"}` : null,
		layoutCount > 0 ? `${layoutCount} layout issue${layoutCount === 1 ? "" : "s"}` : null,
	].filter(Boolean);
	return counts.length > 0 ? counts.join(", ") : "ok";
}

function formatRunResult(result: DemoRunResult): string {
	if (result.ok) {
		const probe =
			result.probeResult !== undefined
				? ` Probe result: ${JSON.stringify(result.probeResult) ?? "undefined"}.`
				: "";
		return `PASSED: no console errors, no uncaught errors, no failed requests, no layout issues.${probe} If you are satisfied, finish with your notes; otherwise keep improving and re-test.`;
	}
	const sections: string[] = [`FAILED: ${summarizeCounts(result)}.`];
	if (result.consoleErrors.length > 0)
		sections.push(`Console errors:\n${result.consoleErrors.slice(0, 10).map((e) => `- ${e}`).join("\n")}`);
	if (result.pageErrors.length > 0)
		sections.push(`Uncaught errors:\n${result.pageErrors.slice(0, 10).map((e) => `- ${e}`).join("\n")}`);
	if (result.failedRequests.length > 0)
		sections.push(`Failed requests:\n${result.failedRequests.slice(0, 10).map((r) => `- ${r}`).join("\n")}`);
	if ((result.layoutIssues?.length ?? 0) > 0)
		sections.push(`Layout issues:\n${result.layoutIssues!.slice(0, 10).map((issue) => `- ${issue}`).join("\n")}`);
	sections.push("Fix the document (write_demo) and re-test (run_demo).");
	return sections.join("\n");
}

/** Short summary of a run for failure notes. */
function failureSummary(result: DemoRunResult | null): string {
	if (!result) return "never tested";
	const details = [...result.consoleErrors, ...result.pageErrors, ...result.failedRequests, ...(result.layoutIssues ?? [])].slice(0, 5);
	return details.length > 0 ? `${summarizeCounts(result)} — ${details.join(" | ")}` : summarizeCounts(result);
}

function assembleDemoForVerification(state: BuilderState): string {
	const raw = state.html ?? "";
	if (state.kits.length === 0 && !state.themeAware) {
		return raw;
	}
	return assembleDemoDocument({
		html: raw,
		kits: state.kits,
		kitBundles: resolveOfflineKitBundles(state.kits),
		initialTheme: { mode: "light", palette: resolveVisualThemePalette("light") },
	});
}

export async function runDemoBuilder(input: DemoBuilderInput, opts: DemoBuilderOptions = {}): Promise<DemoResult> {
	const headless = opts.headless ?? getHeadless();
	const title = input.title.trim() || "Interactive demo";
	const brief = input.brief.trim() || "(no brief)";
	const notes = (text: string) => (text.trim() ? text.trim() : undefined);

	const reason = headless.unavailableReason();
	if (reason) {
		return { title, html: "", tested: true, notes: `FAILED: ${reason}` };
	}

	const state: BuilderState = {
		html: null,
		kits: [],
		themeAware: undefined,
		testedHtml: null,
		lastResult: null,
		visionApproved: false,
		visionFeedback: null,
	};
	const visionCtx: VisionReviewContext | undefined =
		opts.visionReview && opts.visionEngine
			? {
					engine: opts.visionEngine,
					title,
					brief,
					abortSignal: opts.abortSignal,
					onUsage: opts.onUsage,
					chatId: opts.chatId,
				}
			: undefined;

	const prompt = [
		`Demo title: ${title}`,
		`Brief (all you know about the lesson — this comes from the teacher, verbatim):`,
		brief,
		"",
		"Build the demo, test it with run_demo, iterate until PASSED, then finish with your notes.",
	].join("\n");

	let finalText = "";
	try {
		const result = await runSubagent(Object.values(createDemoBuilderTools(state, headless, opts.onActivity, visionCtx)), {
			role: "demoBuilder",
			engine: opts.engine,
			systemPrompt: INSTRUCTIONS,
			prompt,
			maxTurns: opts.maxSteps,
			abortSignal: opts.abortSignal,
			onUsage: (usage) => opts.onUsage?.(usage),
			onToolStart: (toolName) => opts.onActivity?.(toolName),
			chatId: opts.chatId,
		});
		finalText = result.text;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { title, html: "", tested: true, notes: `FAILED: the builder crashed — ${msg}` };
	}

	// The model produced nothing.
	if (!state.html) {
		return {
			title,
			html: "",
			tested: true,
			notes: `FAILED: the builder never wrote a demo.${finalText ? ` (${finalText.slice(0, 300)})` : ""}`,
		};
	}

	// The verify gate: the delivered html must have a clean headless run —
	// even when the model claims success or forgets the final run_demo.
	if (state.testedHtml !== state.html || !state.lastResult?.ok || (visionCtx && !state.visionApproved)) {
		opts.onActivity?.("final verification");
		let verify: DemoRunResult;
		try {
			verify = await headless.runDemo(assembleDemoForVerification(state), visionCtx ? { screenshot: true } : undefined);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return { title, html: "", tested: true, notes: `FAILED: final verification crashed — ${msg}` };
		}
		state.lastResult = verify;
		if (!verify.ok) {
			return {
				title,
				html: "",
				tested: true,
				notes: `FAILED: the demo never passed headless verification (${failureSummary(verify)}).`,
			};
		}
		if (visionCtx && verify.screenshot) {
			opts.onActivity?.("final vision review");
			const review = await reviewDemoScreenshot(visionCtx, verify.screenshot);
			if (!review.approved) {
				return {
					title,
					html: "",
					tested: true,
					notes: `FAILED: vision review rejected the demo — ${review.feedback}`,
				};
			}
		}
	}

	return {
		title,
		html: state.html,
		tested: true,
		notes: notes(finalText),
		...(state.kits.length > 0 ? { kits: state.kits } : {}),
		...(state.themeAware !== undefined ? { themeAware: state.themeAware } : {}),
	};
}

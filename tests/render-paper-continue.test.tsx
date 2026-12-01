/**
 * Paper one-click continue button & empty-Enter UI tests (Ticket 05):
 * - Composer renders "继续 / 下一节" (`data-testid="paper-continue-button"`) when paperContinueReady is true
 * - Clicking the button or pressing Enter on an empty composer triggers onNext
 * - Typing free-form text switches back to Send and triggers onSend
 * - Pending check, busy turn, non-ready paper, or completed outline hides/blocks the continue button
 * - `questionNeedsReveal` collapses `check` questions in `paper` mode
 */

import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderWithInteractionLayers as renderToStaticMarkup } from "./interaction-layer-render.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { Composer, enterAction } from "../components/composer.tsx";
import { createPaperOutline, isPaperContinueReady } from "../src/core/paper-outline.ts";
import { questionNeedsReveal } from "../src/core/question-core.ts";

function installDom() {
	const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
	const g = globalThis as Record<string, unknown>;
	const prev = {
		window: g.window,
		document: g.document,
		HTMLElement: g.HTMLElement,
		Node: g.Node,
		IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
	};
	g.window = window;
	g.document = window.document;
	g.HTMLElement = window.HTMLElement;
	g.Node = window.Node;
	g.IS_REACT_ACT_ENVIRONMENT = true;
	return {
		rootEl: window.document.getElementById("root")!,
		cleanup: () => {
			g.window = prev.window;
			g.document = prev.document;
			g.HTMLElement = prev.HTMLElement;
			g.Node = prev.Node;
			g.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
		},
	};
}

describe("Paper one-click continue UI & gating (Ticket 05)", () => {
	it("computes isPaperContinueReady across idle, pending-check, busy, not-ready, and completed states", () => {
		const outline = createPaperOutline([
			{ id: "intro", title: "1. Intro", depth: 1 },
			{ id: "method", title: "2. Method", depth: 1 },
		]);
		const inProgress = { current: "intro", visited: new Set<string>() };
		const finished = { current: null, visited: new Set(["intro", "method"]) };

		assert.equal(
			isPaperContinueReady({
				kind: "paper",
				paperStatus: "ready",
				hasPendingQuestion: false,
				busy: false,
				compacting: false,
				hasAssistantTurn: true,
				outline,
				statuses: inProgress,
			}),
			true,
		);
		assert.equal(
			isPaperContinueReady({
				kind: "paper",
				paperStatus: "ready",
				hasPendingQuestion: true,
				busy: false,
				compacting: false,
				hasAssistantTurn: true,
				outline,
				statuses: inProgress,
			}),
			false,
		);
		assert.equal(
			isPaperContinueReady({
				kind: "paper",
				paperStatus: "ready",
				hasPendingQuestion: false,
				busy: true,
				compacting: false,
				hasAssistantTurn: true,
				outline,
				statuses: inProgress,
			}),
			false,
		);
		assert.equal(
			isPaperContinueReady({
				kind: "paper",
				paperStatus: "parsing",
				hasPendingQuestion: false,
				busy: false,
				compacting: false,
				hasAssistantTurn: true,
				outline,
				statuses: inProgress,
			}),
			false,
		);
		assert.equal(
			isPaperContinueReady({
				kind: "paper",
				paperStatus: "ready",
				hasPendingQuestion: false,
				busy: false,
				compacting: false,
				hasAssistantTurn: true,
				outline,
				statuses: finished,
			}),
			false,
		);
	});

	it("renders 继续 / 下一节 button when ready and hides it when busy, typing, or blocked", () => {
		const readyHtml = renderToStaticMarkup(
			<Composer
				busy={false}
				value=""
				onChange={() => {}}
				onSend={() => {}}
				onStop={() => {}}
				canSend={false}
				nextProblem={true}
				onNext={() => {}}
				nextLabel="继续 / 下一节"
				nextTestId="paper-continue-button"
			/>,
		);
		assert.match(readyHtml, /data-testid="paper-continue-button"/);
		assert.match(readyHtml, /继续 \/ 下一节/);

		// Busy hides continue button
		const busyHtml = renderToStaticMarkup(
			<Composer
				busy={true}
				value=""
				onChange={() => {}}
				onStop={() => {}}
				onSend={() => {}}
				canSend={false}
				nextProblem={true}
				onNext={() => {}}
				nextLabel="继续 / 下一节"
				nextTestId="paper-continue-button"
			/>,
		);
		assert.doesNotMatch(busyHtml, /data-testid="paper-continue-button"/);

		// Typing free-form text switches to Send
		const typingHtml = renderToStaticMarkup(
			<Composer
				busy={false}
				value="What does alpha mean?"
				onChange={() => {}}
				onSend={() => {}}
				onStop={() => {}}
				canSend={true}
				nextProblem={true}
				onNext={() => {}}
				nextLabel="继续 / 下一节"
				nextTestId="paper-continue-button"
			/>,
		);
		assert.doesNotMatch(typingHtml, /data-testid="paper-continue-button"/);
		assert.match(typingHtml, /aria-label="Send"/);

		// enterAction precedence
		assert.equal(enterAction({ busy: false, canSend: false, nextProblem: true }), "next");
		assert.equal(enterAction({ busy: false, canSend: true, nextProblem: true }), "send");
		assert.equal(enterAction({ busy: true, canSend: false, nextProblem: true }), "stop");
	});

	it("fires onNext when clicking 继续 / 下一节 or pressing Enter on empty composer, and fires onSend when text is entered", async () => {
		const dom = installDom();
		try {
			let nextCount = 0;
			let sendCount = 0;
			const root = createRoot(dom.rootEl);

			await act(async () => {
				root.render(
					<InteractionLayersProvider>
						<Composer
							busy={false}
							value=""
							onChange={() => {}}
							onSend={() => {
								sendCount += 1;
							}}
							onStop={() => {}}
							canSend={false}
							nextProblem={true}
							onNext={() => {
								nextCount += 1;
							}}
							nextLabel="继续 / 下一节"
							nextTestId="paper-continue-button"
						/>
					</InteractionLayersProvider>,
				);
			});

			const btn = dom.rootEl.querySelector('[data-testid="paper-continue-button"]') as HTMLButtonElement;
			assert.ok(btn);
			assert.equal(btn.type, "submit");

			// Submit form (same lane as clicking the submit button in browser)
			const form = dom.rootEl.querySelector('[data-testid="composer"]') as HTMLFormElement;
			await act(async () => {
				form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
			});
			assert.equal(nextCount, 1);
			assert.equal(sendCount, 0);

			// Pressing Enter on the empty editor triggers onNext
			const editor = dom.rootEl.querySelector('[role="textbox"]') as HTMLElement;
			assert.ok(editor);
			await act(async () => {
				editor.dispatchEvent(Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" }));
			});
			assert.equal(nextCount, 2);

			// When user has typed text (canSend=true), submit fires onSend
			await act(async () => {
				root.render(
					<InteractionLayersProvider>
						<Composer
							busy={false}
							value="Explain equation 3"
							onChange={() => {}}
							onSend={() => {
								sendCount += 1;
							}}
							onStop={() => {}}
							canSend={true}
							nextProblem={true}
							onNext={() => {
								nextCount += 1;
							}}
							nextLabel="继续 / 下一节"
							nextTestId="paper-continue-button"
						/>
					</InteractionLayersProvider>,
				);
			});
			await act(async () => {
				form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
			});
			assert.equal(sendCount, 1);
			assert.equal(nextCount, 2);
		} finally {
			dom.cleanup();
		}
	});

	it("collapses check-type quiz/explain behind reveal in paper mode", () => {
		assert.equal(questionNeedsReveal("quiz", { type: "check" }, "teach"), true);
		assert.equal(questionNeedsReveal("explain", { type: "check" }, "teach"), true);
		assert.equal(questionNeedsReveal("quiz", { type: "predict" }, "teach"), false);
	});
});

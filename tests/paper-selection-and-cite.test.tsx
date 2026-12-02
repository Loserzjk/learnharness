/**
 * Frontend seam tests for Ticket 06:
 * - Selection capture (Cite & Ask) on unread paragraphs in StructuredBilingualReader and PDF text layer
 * - Multi-pane SelectionToolbar across left paper pane and right transcript pane
 */

import React from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { collectCitations, type TutorCitation } from "../src/core/citations.ts";
import { revealCitationSource } from "../components/citation-source.ts";
import { captureSelection } from "../components/selection-text.ts";
import { createCiteAction } from "../components/citation-actions.ts";
import { createSideQuestionActions } from "../components/side-thread.tsx";
import type { SideThreadOpenArgs } from "../components/use-side-thread.ts";
import { SelectionToolbar } from "../components/selection-toolbar.tsx";
import { INSERT_CITATION_EVENT, type InsertCitationDetail } from "../components/path-input.tsx";

function installDom() {
	const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
	const prev = {
		window: globalThis.window,
		document: globalThis.document,
		Node: globalThis.Node,
		Element: globalThis.Element,
		HTMLElement: globalThis.HTMLElement,
		Range: globalThis.Range,
		getComputedStyle: globalThis.getComputedStyle,
		CustomEvent: globalThis.CustomEvent,
		requestAnimationFrame: globalThis.requestAnimationFrame,
		cancelAnimationFrame: globalThis.cancelAnimationFrame,
	};

	const mockRect = () => ({
		left: 10,
		top: 10,
		right: 300,
		bottom: 40,
		width: 290,
		height: 30,
		x: 10,
		y: 10,
		toJSON: () => ({}),
	});
	(dom.HTMLElement.prototype as unknown as { getBoundingClientRect?: () => unknown }).getBoundingClientRect = mockRect;
	(dom.document as unknown as { createRange: () => Range }).createRange = () => makeRange(dom.document.body, 0, 0);

	Object.assign(dom.window, {
		innerWidth: 1280,
		innerHeight: 800,
		requestAnimationFrame: (cb: FrameRequestCallback) => {
			cb(0);
			return 1;
		},
		cancelAnimationFrame: () => {},
		getComputedStyle: () => ({ userSelect: "text", overflowX: "visible", overflowY: "visible" }),
	});

	Object.assign(globalThis, {
		window: dom.window,
		document: dom.document,
		Node: dom.Node,
		Element: dom.Element,
		HTMLElement: dom.HTMLElement,
		Range: dom.Range,
		NodeFilter: dom.window.NodeFilter ?? { SHOW_TEXT: 4 },
		CustomEvent: dom.window.CustomEvent,
		getComputedStyle: () => ({ userSelect: "text", overflowX: "visible", overflowY: "visible" }),
		requestAnimationFrame: dom.window.requestAnimationFrame,
		cancelAnimationFrame: dom.window.cancelAnimationFrame,
	});

	return {
		dom,
		restore: () => Object.assign(globalThis, prev),
	};
}

function makeRange(node: Node, startOffset: number, endOffset: number): Range {
	const rect = () => ({ left: 10, top: 10, right: 200, bottom: 30, width: 190, height: 20, x: 10, y: 10, toJSON: () => ({}) });
	const range = {
		startContainer: node,
		startOffset,
		endContainer: node,
		endOffset,
		commonAncestorContainer: node,
		collapsed: startOffset === endOffset,
		setStart(n: Node, o: number) {
			this.startContainer = n;
			this.startOffset = o;
		},
		setEnd(n: Node, o: number) {
			this.endContainer = n;
			this.endOffset = o;
		},
		setStartBefore(n: Node) {
			this.startContainer = n.parentNode ?? n;
			this.startOffset = 0;
		},
		setEndAfter(n: Node) {
			this.endContainer = n.parentNode ?? n;
			this.endOffset = 1;
		},
		selectNodeContents(n: Node) {
			this.startContainer = n;
			this.startOffset = 0;
			this.endContainer = n;
			this.endOffset = n.textContent?.length ?? 0;
		},
		intersectsNode(n: Node) {
			return n === this.startContainer || n === this.endContainer || n.contains?.(this.startContainer) || this.startContainer.contains?.(n);
		},
		cloneRange() {
			return makeRange(this.startContainer, this.startOffset, this.endOffset);
		},
		getBoundingClientRect: rect,
		getClientRects: () => [rect()],
		toString() {
			return (this.startContainer.textContent ?? "").slice(this.startOffset, this.endOffset);
		},
	};
	return range as unknown as Range;
}

function makeSelection(range: Range): Selection {
	return {
		isCollapsed: false,
		rangeCount: 1,
		getRangeAt: () => range,
		removeAllRanges: () => {},
	} as unknown as Selection;
}

describe("Paper selection capture (Ticket 06)", () => {
	it("captures unread structured paper paragraph provenance while excluding metadata header", () => {
		const env = installDom();
		try {
			const container = env.dom.document.createElement("div");
			container.innerHTML = `
				<article id="paper-p-p34" data-paper-paragraph-id="p34" data-paper-paragraph-index="34" data-paper-page="4">
					<div data-paper-paragraph-meta="true"><span>¶34 · p. 4</span><button type="button">译此段</button></div>
					<div data-paper-original-id="p34"><p>Self-attention connects all positions with O(1) sequential operations.</p></div>
				</article>
			`;
			env.dom.document.body.appendChild(container);

			const textNode = container.querySelector("[data-paper-original-id='p34'] p")!.firstChild!;
			const range = makeRange(textNode, 0, 14); // "Self-attention"

			const captured = captureSelection(container, makeSelection(range));
			assert.ok(captured, "expected captured selection on unread paper paragraph");
			assert.equal(captured.sourceType, "paper");
			assert.equal(captured.messageId, "paper_p34");
			assert.equal(captured.paragraphId, "p34");
			assert.equal(captured.paragraphIndex, 34);
			assert.equal(captured.page, 4);
			assert.equal(captured.selector.text, "Self-attention");
			assert.equal(captured.selector.start, 0, "meta header ¶34 · p. 4 must be excluded from offsets");

			const composer = env.dom.document.createElement("div");
			let insertedLink = "";
			composer.addEventListener(INSERT_CITATION_EVENT, ((e: CustomEvent<InsertCitationDetail>) => {
				insertedLink = e.detail.link;
			}) as EventListener);

			const cite = createCiteAction({ chatId: "chat_1", composer: () => composer, openEditor: () => {} });
			assert.equal(cite.onSelect(captured), true);
			const parsed = collectCitations(insertedLink);
			assert.equal(parsed.length, 1);
			assert.equal(parsed[0]!.citation.sourceType, "paper");
			assert.equal(parsed[0]!.citation.paragraphIndex, 34);
			assert.equal(parsed[0]!.citation.page, 4);

			let opened: SideThreadOpenArgs | null = null;
			const [ask] = createSideQuestionActions({ open: (args) => { opened = args; } });
			assert.equal(ask!.onSelect(captured), true);
			const openedArgs = opened as SideThreadOpenArgs | null;
			assert.equal(openedArgs?.passage?.sourceType, "paper");
			assert.equal(openedArgs?.passage?.paragraphId, "p34");
			assert.equal(openedArgs?.passage?.paragraphIndex, 34);
			assert.equal(openedArgs?.passage?.page, 4);
		} finally {
			env.restore();
		}
	});

	it("captures selection inside the original PDF text layer with page provenance", () => {
		const env = installDom();
		try {
			const container = env.dom.document.createElement("div");
			container.innerHTML = `
				<section data-testid="paper-pdf-page" data-page-number="4">
					<div data-testid="paper-pdf-text-layer" data-page-number="4">
						<span>Attention Is All You Need</span>
					</div>
				</section>
			`;
			env.dom.document.body.appendChild(container);

			const textNode = container.querySelector("[data-testid='paper-pdf-text-layer'] span")!.firstChild!;
			const range = makeRange(textNode, 0, 9); // "Attention"

			const captured = captureSelection(container, makeSelection(range));
			assert.ok(captured, "expected captured selection on PDF text layer");
			assert.equal(captured.sourceType, "paper");
			assert.equal(captured.messageId, "paper_page_4");
			assert.equal(captured.page, 4);
			assert.equal(captured.selector.text, "Attention");
		} finally {
			env.restore();
		}
	});

	it("renders SelectionToolbar when selecting inside left paper pane via extraViewports", async () => {
		const env = installDom();
		try {
			const leftPane = env.dom.document.createElement("div");
			leftPane.innerHTML = `
				<article id="paper-p-p5" data-paper-paragraph-id="p5" data-paper-paragraph-index="5" data-paper-page="2">
					<div data-paper-original-id="p5"><p>Unread future paragraph text.</p></div>
				</article>
			`;
			const rightTranscript = env.dom.document.createElement("div");
			env.dom.document.body.appendChild(leftPane);
			env.dom.document.body.appendChild(rightTranscript);

			const textNode = leftPane.querySelector("p")!.firstChild!;
			const range = makeRange(textNode, 0, 6); // "Unread"
			Object.assign(env.dom.window, {
				getSelection: () => makeSelection(range),
			});

			const rootEl = env.dom.document.getElementById("root")!;
			const root = createRoot(rootEl);
			const composer = env.dom.document.createElement("div");
			const actions = [
				createCiteAction({ chatId: "chat_1", composer: () => composer, openEditor: () => {} }),
				...createSideQuestionActions({ open: () => {} }),
			];

			await act(async () => {
				root.render(
					<SelectionToolbar
						viewport={rightTranscript}
						extraViewports={[leftPane]}
						actions={actions}
					/>,
				);
			});

			await act(async () => {
				const pd = Object.assign(new env.dom.window.Event("pointerdown", { bubbles: true }), { button: 0 });
				const mu = Object.assign(new env.dom.window.Event("mouseup", { bubbles: true }), { button: 0, detail: 1, clientX: 50, clientY: 20 });
				leftPane.dispatchEvent(pd);
				env.dom.document.dispatchEvent(mu);
				await new Promise((r) => setTimeout(r, 20));
			});

			const toolbar = env.dom.document.querySelector('[data-testid="selection-toolbar"]');
			assert.ok(toolbar, "SelectionToolbar should appear for left-pane paper selection");
			assert.match(toolbar.textContent ?? "", /Cite/);
			assert.match(toolbar.textContent ?? "", /Ask/);

			await act(async () => {
				root.unmount();
			});
		} finally {
			env.restore();
		}
	});

	it("revealCitationSource routes paper citations to left-pane locatePaper callback", () => {
		const env = installDom();
		try {
			const paperCitation: TutorCitation = {
				version: 1,
				chatId: "chat_1",
				messageId: "paper_p34",
				text: "Self-attention connects all positions.",
				start: 0,
				end: 37,
				prefix: "",
				suffix: "",
				sourceType: "paper",
				paragraphIndex: 34,
				page: 4,
			};
			let located: TutorCitation | null = null;
			const plan = revealCitationSource({
				transcript: env.dom.document.createElement("div"),
				scroll: null,
				citation: paperCitation,
				currentChatId: "chat_1",
				navigate: () => {
					throw new Error("should not navigate for same-chat paper citation");
				},
				locatePaper: (c) => {
					located = c;
					return true;
				},
			});
			assert.equal(plan, "highlight");
			assert.deepEqual(located, paperCitation);
		} finally {
			env.restore();
		}
	});
});

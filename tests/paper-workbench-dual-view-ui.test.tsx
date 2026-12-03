/**
 * Frontend integration tests for Ticket 03:
 * Dual-source view (`双源对照`) and Markdown -> PDF text-layer paragraph highlight.
 */

import React from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { parseHTML } from "linkedom";
import type { LhViewMessage } from "../src/core/view.ts";
import type { PdfDocumentLoader } from "../components/paper-pdf-reader.tsx";

function installDom(opts?: { innerWidth?: number }) {
	const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
	const storageMap = new Map<string, string>();
	const localStorageMock = {
		getItem: (k: string) => storageMap.get(k) ?? null,
		setItem: (k: string, v: string) => {
			storageMap.set(k, v);
		},
		removeItem: (k: string) => {
			storageMap.delete(k);
		},
		clear: () => storageMap.clear(),
	};

	const prev = {
		window: globalThis.window,
		document: globalThis.document,
		Node: globalThis.Node,
		Element: globalThis.Element,
		HTMLElement: globalThis.HTMLElement,
		HTMLInputElement: globalThis.HTMLInputElement,
		localStorage: globalThis.localStorage,
		ResizeObserver: globalThis.ResizeObserver,
		fetch: globalThis.fetch,
		getComputedStyle: globalThis.getComputedStyle,
	};

	const resizeObservers: Array<{ el: Element; cb: ResizeObserverCallback }> = [];
	class MockResizeObserver {
		private cb: ResizeObserverCallback;
		constructor(cb: ResizeObserverCallback) {
			this.cb = cb;
		}
		observe(el: Element) {
			resizeObservers.push({ el, cb: this.cb });
		}
		unobserve() {}
		disconnect() {}
	}

	(dom.HTMLElement.prototype as unknown as { getAnimations?: () => unknown[] }).getAnimations = () => [];
	(dom.HTMLElement.prototype as unknown as { oninput?: unknown }).oninput = null;
	let activeEl: Element = dom.document.body;
	Object.defineProperty(dom.document, "activeElement", { configurable: true, get: () => activeEl });
	Object.defineProperty(dom.window.HTMLElement.prototype, "focus", {
		configurable: true,
		writable: true,
		value(this: HTMLElement) {
			activeEl = this;
		},
	});
	Object.defineProperty(dom.window.HTMLElement.prototype, "blur", {
		configurable: true,
		writable: true,
		value(this: HTMLElement) {
			activeEl = dom.document.body;
			this.dispatchEvent(new dom.window.Event("focusout", { bubbles: true }));
		},
	});

	const mockLocation = { hash: "", pathname: "/c/test", search: "", href: "http://localhost/c/test" };
	(globalThis as Record<string, unknown>).location = mockLocation;
	Object.assign(dom.window, {
		location: mockLocation,
		innerWidth: opts?.innerWidth ?? 1280,
		localStorage: localStorageMock,
		ResizeObserver: MockResizeObserver,
		oninput: null,
	});

	Object.assign(globalThis, {
		window: dom.window,
		document: dom.document,
		Node: dom.Node,
		Element: dom.Element,
		HTMLElement: dom.HTMLElement,
		HTMLInputElement: dom.window.HTMLInputElement,
		localStorage: localStorageMock,
		ResizeObserver: MockResizeObserver,
		getComputedStyle: () => ({ userSelect: "text" }),
	});

	return {
		dom,
		storageMap,
		triggerResize: (el: Element, width: number, height = 800) => {
			for (const entry of resizeObservers) {
				if (entry.el === el) {
					entry.cb(
						[{ target: el, contentRect: { width, height } as DOMRectReadOnly } as ResizeObserverEntry],
						{} as ResizeObserver,
					);
				}
			}
		},
		restore: () => Object.assign(globalThis, prev),
	};
}

const SAMPLE_DOC = {
	title: "Dual Source Sync Paper",
	pageCount: 2,
	hasPdf: true,
	bilingual: true,
	sections: [
		{ id: "sec-1", title: "1 Introduction", depth: 2, pageStart: 1, pageEnd: 2, paragraphStart: 1, paragraphEnd: 5, images: [] },
	],
	paragraphs: [
		{ index: 1, id: "p1", page: 1, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "## 1 Introduction", images: [] },
		{
			index: 2,
			id: "p2",
			page: 1,
			sectionId: "sec-1",
			sectionTitle: "1 Introduction",
			text: "Transformers rely on **self-attention** mechanisms to model long-range dependencies across tokens.",
			images: [],
		},
		{
			index: 3,
			id: "p3",
			page: 1,
			sectionId: "sec-1",
			sectionTitle: "1 Introduction",
			text: "$$E = mc^2 + \\sum_{i=1}^{n} \\alpha_i$$",
			images: [],
		},
		{
			index: 4,
			id: "p4",
			page: 2,
			sectionId: "sec-1",
			sectionTitle: "1 Introduction",
			text: "Repeated summary phrase appears here. First occurrence on page two.",
			images: [],
		},
		{
			index: 5,
			id: "p5",
			page: 2,
			sectionId: "sec-1",
			sectionTitle: "1 Introduction",
			text: "Repeated summary phrase appears here. Second occurrence at the bottom of page two.",
			images: [],
		},
	],
	figures: [],
	translations: {
		p2: "Transformer 依赖自注意力机制来建模跨词元的长程依赖。",
		p3: "公式块。",
		p4: "第二页第一次出现重复短语。",
		p5: "第二页第二次出现重复短语。",
	},
};

function createSpanPdfLoader(pageSpans: Record<number, string[]>): PdfDocumentLoader {
	return () => ({
		pageCount: Object.keys(pageSpans).length,
		getPageSize: () => ({ width: 600, height: 800 }),
		renderPage: (pageNumber, { textLayer }) => {
			textLayer.replaceChildren();
			const doc = textLayer.ownerDocument;
			for (const text of pageSpans[pageNumber] ?? []) {
				const span = doc.createElement("span");
				span.textContent = text;
				textLayer.appendChild(span);
			}
		},
	});
}

describe("Dual-Source View & Markdown -> PDF Paragraph Highlight (Ticket 03)", () => {
	it("supports 精排正文 | 双源对照 | 原版 PDF three-way toggle, forces single-column stacked reader in dual mode, persists dual resizer, and degrades on narrow/no-PDF", async () => {
		const env = installDom({ innerWidth: 1280 });
		try {
			const { createRoot } = await import("react-dom/client");
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");

			const loader = createSpanPdfLoader({
				1: ["1 Introduction", "Transformers rely on self-", "attention mechanisms to model long-range dependencies across tokens."],
				2: ["Repeated summary phrase appears here.", "First occurrence on page two.", "Repeated summary phrase appears here.", "Second occurrence at the bottom of page two."],
			});

			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/paper/document")) {
					return new Response(JSON.stringify(SAMPLE_DOC), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				return new Response("Not found", { status: 404 });
			}) as typeof fetch;

			const rootEl = env.dom.document.getElementById("root")!;
			const root = createRoot(rootEl);

			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="chat-dual"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: `${"a".repeat(64)}_standard`, label: "paper.pdf" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/markdown.md", pdfPath: "/tmp/original.pdf" },
						}}
						messages={[]}
						pdfLoader={loader}
					>
						<div>right-pane</div>
					</PaperWorkbench>,
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 15));
			});

			// Three-way view toggle is visible
			assert.ok(rootEl.querySelector('[data-testid="paper-view-structured"]'));
			const dualBtn = rootEl.querySelector('[data-testid="paper-view-dual"]') as HTMLButtonElement;
			assert.ok(dualBtn, "Expected 双源对照 button in view mode toggle");
			assert.ok(rootEl.querySelector('[data-testid="paper-view-pdf"]'));

			// Switch to 双源对照
			await act(async () => {
				dualBtn.click();
				await new Promise((r) => setTimeout(r, 15));
			});

			assert.ok(rootEl.querySelector('[data-testid="paper-dual-view"]'), "Expected dual-source container");
			assert.ok(rootEl.querySelector('[data-testid="paper-pdf-reader"]'), "Expected PDF reader on left of dual view");
			const structuredReader = rootEl.querySelector('[data-testid="paper-structured-reader"]');
			assert.ok(structuredReader, "Expected structured reader on right of dual view");
			assert.equal(
				structuredReader.getAttribute("data-bilingual-layout"),
				"stacked",
				"Dual-source view must force single-column stacked layout",
			);
			// Bilingual display mode toggle (双语/仅原文/仅译文) remains available, while 左右/上下 layout toggle is hidden in dual mode
			assert.ok(rootEl.querySelector('[data-testid="paper-bilingual-mode-toggle"]'));
			assert.equal(rootEl.querySelector('[data-testid="paper-bilingual-layout-toggle"]'), null);

			// Drag dual resizer and verify persistence in localStorage
			const dualContainer = rootEl.querySelector('[data-testid="paper-dual-view"]') as HTMLElement;
			dualContainer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 800, right: 1000, bottom: 800, x: 0, y: 0, toJSON: () => {} });
			const dualResizer = rootEl.querySelector('[data-testid="paper-dual-resizer"]') as HTMLElement;
			assert.ok(dualResizer, "Expected draggable dual resizer");

			await act(async () => {
				const down = Object.assign(new env.dom.window.Event("pointerdown", { bubbles: true }), { clientX: 500 });
				const move = Object.assign(new env.dom.window.Event("pointermove", { bubbles: true }), { clientX: 600 });
				const up = Object.assign(new env.dom.window.Event("pointerup", { bubbles: true }), { clientX: 600 });
				dualResizer.dispatchEvent(down);
				env.dom.window.dispatchEvent(move);
				env.dom.window.dispatchEvent(up);
			});
			assert.equal(env.storageMap.get("lh-paper-dual-split"), "60");

			// Narrow (< 960px) hides 双源对照 and falls back to single view
			const workbench = rootEl.querySelector('[data-testid="paper-workbench"]') as HTMLElement;
			await act(async () => {
				env.triggerResize(workbench, 800, 800);
			});
			assert.equal(rootEl.querySelector('[data-testid="paper-view-dual"]'), null, "双源对照 should be hidden on < 960px");
			assert.equal(rootEl.querySelector('[data-testid="paper-dual-view"]'), null, "Dual view should fall back to single view on < 960px");
			assert.ok(rootEl.querySelector('[data-testid="paper-structured-reader"]'));

			await act(async () => {
				root.unmount();
			});
		} finally {
			env.restore();
		}
	});

	it("locates and persistently highlights PDF text-layer spans when clicking paragraph page badge, preserves highlight across zoom, clears on blank click, and switches to pdf on narrow", async () => {
		const env = installDom({ innerWidth: 1280 });
		try {
			const { createRoot } = await import("react-dom/client");
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");

			const loader = createSpanPdfLoader({
				1: [
					"1 Introduction",
					"Transformers rely on self-",
					"attention mechanisms to model long-range dependencies across tokens.",
					"Other unrelated text.",
				],
				2: [
					"Repeated summary phrase appears here.",
					"First occurrence on page two.",
					"Repeated summary phrase appears here.",
					"Second occurrence at the bottom of page two.",
				],
			});

			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/paper/document")) {
					return new Response(JSON.stringify(SAMPLE_DOC), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				return new Response("Not found", { status: 404 });
			}) as typeof fetch;

			const rootEl = env.dom.document.getElementById("root")!;
			const root = createRoot(rootEl);

			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="chat-dual-jump"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: `${"a".repeat(64)}_standard`, label: "paper.pdf" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/markdown.md", pdfPath: "/tmp/original.pdf" },
						}}
						messages={[]}
						pdfLoader={loader}
					>
						<div>right-pane</div>
					</PaperWorkbench>,
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 15));
			});

			// Click ¶2 · p. 1 in standalone 精排正文 -> switches to 双源对照 and highlights p2 spans on page 1
			const jumpBtn = rootEl.querySelector('[data-testid="paper-paragraph-pdf-jump-p2"]') as HTMLButtonElement;
			assert.ok(jumpBtn, "Expected clickable paragraph page badge for p2");
			await act(async () => {
				jumpBtn.click();
				await new Promise((r) => setTimeout(r, 25));
			});

			assert.ok(rootEl.querySelector('[data-testid="paper-dual-view"]'), "Desktop click should enter dual view");
			const getHighlightedTexts = () =>
				Array.from(rootEl.querySelectorAll('[data-testid="paper-pdf-text-layer"] span[data-paper-pdf-highlight="true"]')).map(
					(el) => el.textContent,
				);
			const matched = getHighlightedTexts();
			assert.deepEqual(matched, [
				"Transformers rely on self-",
				"attention mechanisms to model long-range dependencies across tokens.",
			]);

			// Zooming re-renders textLayer and preserves the persistent highlight
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-pdf-zoom-in"]') as HTMLButtonElement).click();
				await new Promise((r) => setTimeout(r, 25));
			});
			assert.deepEqual(getHighlightedTexts(), [
				"Transformers rely on self-",
				"attention mechanisms to model long-range dependencies across tokens.",
			]);

			// Clicking blank area on PDF page clears the highlight
			const page1 = rootEl.querySelector('[data-testid="paper-pdf-page"][data-page-number="1"]') as HTMLElement;
			await act(async () => {
				page1.click();
			});
			assert.equal(getHighlightedTexts().length, 0, "Blank page click should clear persistent highlight");

			// Narrow (< 960px): clicking paragraph page badge from structured view switches to single 原版 PDF view and highlights
			const workbench = rootEl.querySelector('[data-testid="paper-workbench"]') as HTMLElement;
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-view-structured"]') as HTMLButtonElement).click();
				env.triggerResize(workbench, 800, 800);
			});
			const jumpBtnNarrow = rootEl.querySelector('[data-testid="paper-paragraph-pdf-jump-p2"]') as HTMLButtonElement;
			await act(async () => {
				jumpBtnNarrow.click();
				await new Promise((r) => setTimeout(r, 25));
			});
			assert.equal(rootEl.querySelector('[data-testid="paper-dual-view"]'), null);
			assert.ok(rootEl.querySelector('[data-testid="paper-pdf-reader"]'));
			assert.deepEqual(getHighlightedTexts(), [
				"Transformers rely on self-",
				"attention mechanisms to model long-range dependencies across tokens.",
			]);

			await act(async () => {
				root.unmount();
			});
		} finally {
			env.restore();
		}
	});

	it("disambiguates repeated phrases by page order and falls back honestly to page-level notice for pure math blocks", async () => {
		const env = installDom({ innerWidth: 1280 });
		try {
			const { createRoot } = await import("react-dom/client");
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");

			const loader = createSpanPdfLoader({
				1: ["1 Introduction", "Transformers rely on self-attention."],
				2: [
					"Repeated summary phrase appears here.",
					"First occurrence on page two.",
					"Middle filler text.",
					"Repeated summary phrase appears here.",
					"Second occurrence at the bottom of page two.",
				],
			});

			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/paper/document")) {
					return new Response(JSON.stringify(SAMPLE_DOC), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				return new Response("Not found", { status: 404 });
			}) as typeof fetch;

			const rootEl = env.dom.document.getElementById("root")!;
			const root = createRoot(rootEl);

			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="chat-disambig"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: `${"a".repeat(64)}_standard`, label: "paper.pdf" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/markdown.md", pdfPath: "/tmp/original.pdf" },
						}}
						messages={[]}
						pdfLoader={loader}
					>
						<div>right-pane</div>
					</PaperWorkbench>,
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 15));
			});

			// Click p5 (second occurrence on page 2) -> must highlight the second occurrence, not the first
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-paragraph-pdf-jump-p5"]') as HTMLButtonElement).click();
				await new Promise((r) => setTimeout(r, 25));
			});
			const highlighted = Array.from(
				rootEl.querySelectorAll('[data-testid="paper-pdf-text-layer"] span[data-paper-pdf-highlight="true"]'),
			).map((el) => el.textContent);
			assert.deepEqual(highlighted, [
				"Repeated summary phrase appears here.",
				"Second occurrence at the bottom of page two.",
			]);

			// Click p3 (pure display math $$...$$) -> must clear span highlights and show honest page-level fallback notice
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-paragraph-pdf-jump-p3"]') as HTMLButtonElement).click();
				await new Promise((r) => setTimeout(r, 25));
			});
			assert.equal(
				rootEl.querySelectorAll('[data-testid="paper-pdf-text-layer"] span[data-paper-pdf-highlight="true"]').length,
				0,
				"Pure math block must not fabricate span highlights",
			);
			assert.equal(
				rootEl.querySelector('[data-testid="paper-pdf-page-header"][data-page-number="1"]')?.getAttribute("data-located"),
				"true",
			);
			const notice = rootEl.querySelector('[data-testid="paper-pdf-page-fallback-notice"]');
			assert.ok(notice?.textContent?.includes("已定位至第 1 页"), "Expected lightweight page-level fallback notice");

			await act(async () => {
				root.unmount();
			});
		} finally {
			env.restore();
		}
	});

	it("syncs right-pane [¶N] anchor and excerpt locator across both panes in dual view and paragraph-highlights in pdf view", async () => {
		const env = installDom({ innerWidth: 1280 });
		try {
			const { createRoot } = await import("react-dom/client");
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const { PaperInlineAnchorChip } = await import("../components/paper-inline-anchor-chip.tsx");

			const loader = createSpanPdfLoader({
				1: ["1 Introduction", "Transformers rely on self-attention mechanisms to model long-range dependencies across tokens."],
				2: ["Repeated summary phrase appears here.", "First occurrence on page two."],
			});

			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/paper/document")) {
					return new Response(JSON.stringify(SAMPLE_DOC), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				return new Response("Not found", { status: 404 });
			}) as typeof fetch;

			const messages: LhViewMessage[] = [];
			const rootEl = env.dom.document.getElementById("root")!;
			const root = createRoot(rootEl);

			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="chat-anchor-sync"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: `${"a".repeat(64)}_standard`, label: "paper.pdf" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/markdown.md", pdfPath: "/tmp/original.pdf" },
						}}
						messages={messages}
						pdfLoader={loader}
					>
						<PaperInlineAnchorChip data-paper-anchor="paragraph" data-anchor-start="2" data-anchor-end="2" data-anchor-label="[¶2]" />
					</PaperWorkbench>,
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 15));
			});

			// Switch to dual view and click [¶2] anchor -> both structured p2 and PDF p2 span are active/highlighted
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-view-dual"]') as HTMLButtonElement).click();
				await new Promise((r) => setTimeout(r, 15));
			});
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-inline-anchor"]') as HTMLButtonElement).click();
				await new Promise((r) => setTimeout(r, 25));
			});

			assert.equal(
				rootEl.querySelector('[data-paper-paragraph-id="p2"]')?.getAttribute("data-paper-active"),
				"true",
				"Structured reader should highlight p2 in dual view",
			);
			const pdfHighlights = rootEl.querySelectorAll('[data-testid="paper-pdf-text-layer"] span[data-paper-pdf-highlight="true"]');
			assert.equal(pdfHighlights.length, 1);
			assert.ok(pdfHighlights[0]!.textContent?.includes("Transformers rely on self-attention"));

			// Switch to single 原版 PDF view and click [¶2] anchor -> paragraph-level highlight in PDF
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-view-pdf"]') as HTMLButtonElement).click();
				await new Promise((r) => setTimeout(r, 15));
			});
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-inline-anchor"]') as HTMLButtonElement).click();
				await new Promise((r) => setTimeout(r, 25));
			});
			assert.equal(
				rootEl.querySelectorAll('[data-testid="paper-pdf-text-layer"] span[data-paper-pdf-highlight="true"]').length,
				1,
				"Single PDF view should upgrade anchor click to paragraph-level highlight",
			);

			await act(async () => {
				root.unmount();
			});
		} finally {
			env.restore();
		}
	});
});

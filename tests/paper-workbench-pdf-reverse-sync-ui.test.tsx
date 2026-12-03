/**
 * Frontend integration tests for Ticket 04:
 * PDF -> Markdown reverse locate, selection zero-conflict guard,
 * single-view PDF pill/double-click return, and dual-source non-fighting scroll sync.
 */

import React from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { parseHTML } from "linkedom";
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

	class MockResizeObserver {
		observe() {}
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
		restore: () => Object.assign(globalThis, prev),
	};
}

const SAMPLE_DOC = {
	title: "Bidirectional PDF Sync Paper",
	pageCount: 2,
	hasPdf: true,
	bilingual: true,
	sections: [
		{ id: "sec-1", title: "1 Introduction", depth: 2, pageStart: 1, pageEnd: 2, paragraphStart: 1, paragraphEnd: 4, images: [] },
	],
	paragraphs: [
		{
			index: 1,
			id: "p1",
			page: 1,
			sectionId: "sec-1",
			sectionTitle: "1 Introduction",
			text: "## 1 Introduction",
			images: [],
		},
		{
			index: 2,
			id: "p2",
			page: 1,
			sectionId: "sec-1",
			sectionTitle: "1 Introduction",
			text: "Neural networks learn hierarchical representations from raw sensory inputs.",
			images: [],
		},
		{
			index: 3,
			id: "p3",
			page: 1,
			sectionId: "sec-1",
			sectionTitle: "1 Introduction",
			text: "Attention mechanisms allow models to focus on relevant context tokens.",
			images: [],
		},
		{
			index: 4,
			id: "p4",
			page: 2,
			sectionId: "sec-1",
			sectionTitle: "1 Introduction",
			text: "Experimental evaluations demonstrate strong generalization across benchmarks.",
			images: [],
		},
	],
	figures: [],
	translations: {
		p2: "神经网络从原始感官输入中学习分层表征。",
		p3: "注意力机制使模型能够聚焦于相关上下文词元。",
		p4: "实验评估展示了跨基准的强大泛化能力。",
	},
};

function createTextLayerPdfLoader(): PdfDocumentLoader {
	const pageSpans: Record<number, string[]> = {
		1: [
			"1 Introduction",
			"Neural networks learn hierarchical",
			"representations from raw sensory inputs.",
			"Attention mechanisms allow models to",
			"focus on relevant context tokens.",
		],
		2: [
			"Experimental evaluations demonstrate",
			"strong generalization across benchmarks.",
		],
	};

	return () => ({
		pageCount: 2,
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

function stubDocFetch(doc = SAMPLE_DOC) {
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.includes("/paper/document")) {
			return new Response(JSON.stringify(doc), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}
		return new Response("Not found", { status: 404 });
	}) as typeof fetch;
}

describe("PaperWorkbench PDF -> Markdown reverse locate & dual scroll sync (Ticket 04)", () => {
	it("in dual view, clicking a PDF paragraph span scrolls & pulses the right structured paragraph and keeps PDF highlight", async () => {
		const env = installDom({ innerWidth: 1280 });
		try {
			const { createRoot } = await import("react-dom/client");
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			stubDocFetch();

			const scrolledParagraphIds: string[] = [];
			const scrolledPdfSpans: HTMLElement[] = [];
			const origScrollIntoView = env.dom.HTMLElement.prototype.scrollIntoView;
			env.dom.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
				const pid = this.getAttribute("data-paper-paragraph-id");
				if (pid) scrolledParagraphIds.push(pid);
				if (this.closest('[data-testid="paper-pdf-text-layer"]')) {
					scrolledPdfSpans.push(this);
				}
			};

			const rootEl = env.dom.document.getElementById("root")!;
			const root = createRoot(rootEl);

			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="chat-reverse-dual"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: `${"a".repeat(64)}_standard`, label: "paper.pdf" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/markdown.md", pdfPath: "/tmp/original.pdf" },
						}}
						messages={[]}
						pdfLoader={createTextLayerPdfLoader()}
					>
						<div>right-pane</div>
					</PaperWorkbench>,
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});

			// Switch to 双源对照
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-view-dual"]') as HTMLButtonElement).click();
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 30));
			});

			// Click span belonging to p3 ("Attention mechanisms allow models to") on page 1
			const page1Layer = rootEl.querySelector('[data-testid="paper-pdf-text-layer"][data-page-number="1"]')!;
			const spans = Array.from(page1Layer.querySelectorAll("span")) as HTMLElement[];
			assert.equal(spans.length, 5);

			scrolledParagraphIds.length = 0;
			await act(async () => {
				spans[3]!.click();
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 30));
			});

			// Right structured reader scrolled & pulsed p3
			assert.ok(scrolledParagraphIds.includes("p3"), `Expected p3 scrollIntoView, got: ${scrolledParagraphIds.join(",")}`);
			const p3Block = rootEl.querySelector('[data-paper-paragraph-id="p3"]');
			assert.equal(p3Block?.getAttribute("data-paper-active"), "true");
			assert.equal(p3Block?.getAttribute("data-paper-pulse"), "true");

			// Left PDF keeps persistent highlight on p3 spans (indices 3 and 4) without self-scrolling or pulsing
			assert.equal(scrolledPdfSpans.length, 0, "Clicking PDF paragraph should not self-scroll PDF");
			assert.equal(spans[3]!.getAttribute("data-paper-pdf-highlight"), "true");
			assert.equal(spans[4]!.getAttribute("data-paper-pdf-highlight"), "true");
			assert.equal(spans[3]!.getAttribute("data-paper-pdf-highlight-pulse"), null);
			assert.equal(spans[4]!.getAttribute("data-paper-pdf-highlight-pulse"), null);
			assert.equal(spans[1]!.getAttribute("data-paper-pdf-highlight"), null);

			env.dom.HTMLElement.prototype.scrollIntoView = origScrollIntoView;
			await act(async () => {
				root.unmount();
			});
		} finally {
			env.restore();
		}
	});

	it("aborts PDF reverse-locate without clearing selection when a non-empty text selection exists (Cite/Ask protection)", async () => {
		const env = installDom({ innerWidth: 1280 });
		try {
			const { createRoot } = await import("react-dom/client");
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			stubDocFetch();

			const scrolledParagraphIds: string[] = [];
			const scrolledPdfSpans: HTMLElement[] = [];
			const origScrollIntoView = env.dom.HTMLElement.prototype.scrollIntoView;
			env.dom.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
				const pid = this.getAttribute("data-paper-paragraph-id");
				if (pid) scrolledParagraphIds.push(pid);
				if (this.closest('[data-testid="paper-pdf-text-layer"]')) {
					scrolledPdfSpans.push(this);
				}
			};

			const rootEl = env.dom.document.getElementById("root")!;
			const root = createRoot(rootEl);

			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="chat-selection-guard"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: `${"a".repeat(64)}_standard`, label: "paper.pdf" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/markdown.md", pdfPath: "/tmp/original.pdf" },
						}}
						messages={[]}
						pdfLoader={createTextLayerPdfLoader()}
					>
						<div>right-pane</div>
					</PaperWorkbench>,
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});

			// Switch to 双源对照
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-view-dual"]') as HTMLButtonElement).click();
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 30));
			});

			let clearedSelection = false;
			const origGetSelection = env.dom.window.getSelection;
			(env.dom.window as unknown as { getSelection: () => unknown }).getSelection = () => ({
				isCollapsed: false,
				rangeCount: 1,
				toString: () => "Attention mechanisms",
				removeAllRanges: () => {
					clearedSelection = true;
				},
			});

			const page1Layer = rootEl.querySelector('[data-testid="paper-pdf-text-layer"][data-page-number="1"]')!;
			const spans = Array.from(page1Layer.querySelectorAll("span")) as HTMLElement[];

			scrolledParagraphIds.length = 0;
			await act(async () => {
				spans[3]!.click();
				spans[3]!.dispatchEvent(new env.dom.window.Event("dblclick", { bubbles: true }));
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});

			assert.equal(scrolledParagraphIds.length, 0, "Expected no reverse-locate scroll when text is selected");
			assert.equal(clearedSelection, false, "Expected text selection not to be cleared");
			assert.equal(
				rootEl.querySelector('[data-paper-paragraph-id="p3"]')?.getAttribute("data-paper-active"),
				null,
			);

			// Also verify in single 原版 PDF view
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-view-pdf"]') as HTMLButtonElement).click();
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});

			const pdfSpans = Array.from(
				rootEl.querySelectorAll('[data-testid="paper-pdf-text-layer"][data-page-number="1"] span'),
			) as HTMLElement[];
			await act(async () => {
				pdfSpans[3]!.click();
				pdfSpans[3]!.dispatchEvent(new env.dom.window.Event("dblclick", { bubbles: true }));
			});

			assert.ok(rootEl.querySelector('[data-testid="paper-pdf-reader"]'), "Expected to remain in PDF view");
			assert.equal(rootEl.querySelector('[data-testid="paper-pdf-reverse-locate-pill"]'), null);
			assert.equal(clearedSelection, false);

			(env.dom.window as unknown as { getSelection: typeof origGetSelection }).getSelection = origGetSelection;
			env.dom.HTMLElement.prototype.scrollIntoView = origScrollIntoView;
			await act(async () => {
				root.unmount();
			});
		} finally {
			env.restore();
		}
	});

	it("in single PDF view, single-click shows 「定位到精排 ¶N」 pill without switching view, and clicking pill or double-clicking switches to structured reader", async () => {
		const env = installDom({ innerWidth: 1280 });
		try {
			const { createRoot } = await import("react-dom/client");
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			stubDocFetch();

			const scrolledParagraphIds: string[] = [];
			const scrolledPdfSpans: HTMLElement[] = [];
			const origScrollIntoView = env.dom.HTMLElement.prototype.scrollIntoView;
			env.dom.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
				const pid = this.getAttribute("data-paper-paragraph-id");
				if (pid) scrolledParagraphIds.push(pid);
				if (this.closest('[data-testid="paper-pdf-text-layer"]')) {
					scrolledPdfSpans.push(this);
				}
			};

			const rootEl = env.dom.document.getElementById("root")!;
			const root = createRoot(rootEl);

			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="chat-single-pdf-reverse"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: `${"a".repeat(64)}_standard`, label: "paper.pdf" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/markdown.md", pdfPath: "/tmp/original.pdf" },
						}}
						messages={[]}
						pdfLoader={createTextLayerPdfLoader()}
					>
						<div>right-pane</div>
					</PaperWorkbench>,
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});

			// Switch to single 原版 PDF view
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-view-pdf"]') as HTMLButtonElement).click();
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 30));
			});

			const page1Spans = Array.from(
				rootEl.querySelectorAll('[data-testid="paper-pdf-text-layer"][data-page-number="1"] span'),
			) as HTMLElement[];

			// Single click p3 span -> stays in PDF view, shows floating pill
			scrolledParagraphIds.length = 0;
			await act(async () => {
				page1Spans[3]!.click();
			});

			assert.ok(rootEl.querySelector('[data-testid="paper-pdf-reader"]'), "Should stay in PDF view on single click");
			assert.equal(rootEl.querySelector('[data-testid="paper-structured-reader"]'), null);
			assert.equal(page1Spans[3]!.getAttribute("data-paper-pdf-highlight"), "true");

			const pill = rootEl.querySelector('[data-testid="paper-pdf-reverse-locate-pill"]') as HTMLButtonElement | null;
			assert.ok(pill, "Expected 「定位到精排 ¶3」 pill on single click in PDF view");
			assert.ok(pill.textContent?.includes("定位到精排"));
			assert.ok(pill.textContent?.includes("¶3"));

			// Click pill -> switches to 精排正文 and scrolls/pulses p3
			await act(async () => {
				pill.click();
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 30));
			});

			assert.ok(rootEl.querySelector('[data-testid="paper-structured-reader"]'), "Expected switch to structured view");
			assert.equal(rootEl.querySelector('[data-testid="paper-pdf-reader"]'), null);
			assert.ok(scrolledParagraphIds.includes("p3"));
			assert.equal(rootEl.querySelector('[data-paper-paragraph-id="p3"]')?.getAttribute("data-paper-active"), "true");
			assert.equal(rootEl.querySelector('[data-paper-paragraph-id="p3"]')?.getAttribute("data-paper-pulse"), "true");

			// Switch back to 原版 PDF and double-click p4 on page 2
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-view-pdf"]') as HTMLButtonElement).click();
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 30));
			});

			const page2Spans = Array.from(
				rootEl.querySelectorAll('[data-testid="paper-pdf-text-layer"][data-page-number="2"] span'),
			) as HTMLElement[];
			scrolledParagraphIds.length = 0;
			await act(async () => {
				page2Spans[0]!.dispatchEvent(new env.dom.window.Event("dblclick", { bubbles: true }));
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 30));
			});

			assert.ok(rootEl.querySelector('[data-testid="paper-structured-reader"]'), "Expected double-click to switch to structured view");
			assert.ok(scrolledParagraphIds.includes("p4"));
			assert.equal(rootEl.querySelector('[data-paper-paragraph-id="p4"]')?.getAttribute("data-paper-active"), "true");
			assert.equal(rootEl.querySelector('[data-paper-paragraph-id="p4"]')?.getAttribute("data-paper-pulse"), "true");

			env.dom.HTMLElement.prototype.scrollIntoView = origScrollIntoView;
			await act(async () => {
				root.unmount();
			});
		} finally {
			env.restore();
		}
	});

	it("in dual view, 「同步滚动」 defaults to on, persists off-state to localStorage, syncs both directions without fighting, and stops syncing when off", async () => {
		const env = installDom({ innerWidth: 1280 });
		try {
			const { createRoot } = await import("react-dom/client");
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			stubDocFetch();

			const scrolledTargets: Array<{ kind: "paragraph" | "pdf-span" | "pdf-page"; id: string }> = [];
			const origScrollIntoView = env.dom.HTMLElement.prototype.scrollIntoView;
			env.dom.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
				const pid = this.getAttribute("data-paper-paragraph-id");
				if (pid) {
					scrolledTargets.push({ kind: "paragraph", id: pid });
					return;
				}
				if (this.tagName === "SPAN" && this.closest('[data-testid="paper-pdf-text-layer"]')) {
					scrolledTargets.push({ kind: "pdf-span", id: this.textContent ?? "" });
					return;
				}
				const page = this.getAttribute("data-page-number");
				if (page && this.getAttribute("data-testid") === "paper-pdf-page") {
					scrolledTargets.push({ kind: "pdf-page", id: page });
				}
			};

			const rootEl = env.dom.document.getElementById("root")!;
			const root = createRoot(rootEl);

			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="chat-dual-sync"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: `${"a".repeat(64)}_standard`, label: "paper.pdf" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/markdown.md", pdfPath: "/tmp/original.pdf" },
						}}
						messages={[]}
						pdfLoader={createTextLayerPdfLoader()}
					>
						<div>right-pane</div>
					</PaperWorkbench>,
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});

			// Switch to 双源对照
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-view-dual"]') as HTMLButtonElement).click();
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 30));
			});

			const syncToggle = rootEl.querySelector('[data-testid="paper-dual-scroll-sync-toggle"]') as HTMLButtonElement | null;
			assert.ok(syncToggle, "Expected 「同步滚动」 toggle in dual view");
			assert.equal(syncToggle.getAttribute("aria-pressed"), "true", "Expected 「同步滚动」 on by default");

			const structuredScroller = rootEl.querySelector('[data-testid="paper-structured-reader"]') as HTMLElement;
			const pdfScroller = rootEl.querySelector('[data-testid="paper-pdf-reader"]') as HTMLElement;
			assert.ok(structuredScroller);
			assert.ok(pdfScroller);

			// Mock bounding rects so p3 is at top of structuredScroller, and page 2 is at top of pdfScroller
			structuredScroller.getBoundingClientRect = () => ({ top: 100, bottom: 700, left: 0, right: 400, width: 400, height: 600, x: 0, y: 100, toJSON: () => ({}) });
			pdfScroller.getBoundingClientRect = () => ({ top: 100, bottom: 700, left: 0, right: 400, width: 400, height: 600, x: 0, y: 100, toJSON: () => ({}) });

			const p1 = rootEl.querySelector('[data-paper-paragraph-id="p1"]') as HTMLElement;
			const p2 = rootEl.querySelector('[data-paper-paragraph-id="p2"]') as HTMLElement;
			const p3 = rootEl.querySelector('[data-paper-paragraph-id="p3"]') as HTMLElement;
			const p4 = rootEl.querySelector('[data-paper-paragraph-id="p4"]') as HTMLElement;
			p1.getBoundingClientRect = () => ({ top: -200, bottom: -100, left: 0, right: 400, width: 400, height: 100, x: 0, y: -200, toJSON: () => ({}) });
			p2.getBoundingClientRect = () => ({ top: -90, bottom: 50, left: 0, right: 400, width: 400, height: 140, x: 0, y: -90, toJSON: () => ({}) });
			p3.getBoundingClientRect = () => ({ top: 105, bottom: 260, left: 0, right: 400, width: 400, height: 155, x: 0, y: 105, toJSON: () => ({}) });
			p4.getBoundingClientRect = () => ({ top: 270, bottom: 420, left: 0, right: 400, width: 400, height: 150, x: 0, y: 270, toJSON: () => ({}) });

			const pdfPage1 = rootEl.querySelector('[data-testid="paper-pdf-page"][data-page-number="1"]') as HTMLElement;
			const pdfPage2 = rootEl.querySelector('[data-testid="paper-pdf-page"][data-page-number="2"]') as HTMLElement;
			pdfPage1.getBoundingClientRect = () => ({ top: -700, bottom: 50, left: 0, right: 400, width: 400, height: 750, x: 0, y: -700, toJSON: () => ({}) });
			pdfPage2.getBoundingClientRect = () => ({ top: 110, bottom: 860, left: 0, right: 400, width: 400, height: 750, x: 0, y: 110, toJSON: () => ({}) });

			// 1) Structured scroll -> drives PDF to p3 span, and immediate PDF scroll event during cooldown does NOT bounce back!
			scrolledTargets.length = 0;
			await act(async () => {
				structuredScroller.dispatchEvent(new env.dom.window.Event("scroll"));
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});
			assert.ok(
				scrolledTargets.some((t) => t.kind === "pdf-span" && t.id.includes("Attention mechanisms")),
				`Expected structured scroll to drive PDF to p3 span, got: ${JSON.stringify(scrolledTargets)}`,
			);

			// Simulate PDF programmatic scroll feedback firing immediately during cooldown
			scrolledTargets.length = 0;
			await act(async () => {
				pdfScroller.dispatchEvent(new env.dom.window.Event("scroll"));
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});
			assert.equal(scrolledTargets.length, 0, "Expected anti-fighting lock to block PDF feedback scroll during cooldown");

			// Wait for cooldown to expire, then user scrolls PDF -> drives structured reader to p4
			await act(async () => {
				await new Promise((r) => setTimeout(r, 380));
			});
			scrolledTargets.length = 0;
			await act(async () => {
				pdfScroller.dispatchEvent(new env.dom.window.Event("scroll"));
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});
			assert.ok(
				scrolledTargets.some((t) => t.kind === "paragraph" && t.id === "p4"),
				`Expected PDF scroll to drive structured reader to p4, got: ${JSON.stringify(scrolledTargets)}`,
			);

			// 2) Turn off 「同步滚动」 -> persists to localStorage and stops syncing
			await act(async () => {
				syncToggle.click();
			});
			assert.equal(syncToggle.getAttribute("aria-pressed"), "false");
			assert.equal(env.storageMap.get("lh-paper-dual-scroll-sync"), "false");

			await act(async () => {
				await new Promise((r) => setTimeout(r, 380));
			});
			scrolledTargets.length = 0;
			await act(async () => {
				structuredScroller.dispatchEvent(new env.dom.window.Event("scroll"));
				pdfScroller.dispatchEvent(new env.dom.window.Event("scroll"));
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});
			assert.equal(scrolledTargets.length, 0, "Expected no sync scrolling when toggle is off");

			await act(async () => {
				root.unmount();
			});

			// 3) Remount -> persists off state from localStorage
			const root2 = createRoot(rootEl);
			await act(async () => {
				root2.render(
					<PaperWorkbench
						chatId="chat-dual-sync"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: `${"a".repeat(64)}_standard`, label: "paper.pdf" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/markdown.md", pdfPath: "/tmp/original.pdf" },
						}}
						messages={[]}
						pdfLoader={createTextLayerPdfLoader()}
					>
						<div>right-pane</div>
					</PaperWorkbench>,
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-view-dual"]') as HTMLButtonElement).click();
			});
			const remountToggle = rootEl.querySelector('[data-testid="paper-dual-scroll-sync-toggle"]') as HTMLButtonElement | null;
			assert.equal(remountToggle?.getAttribute("aria-pressed"), "false");

			env.dom.HTMLElement.prototype.scrollIntoView = origScrollIntoView;
			await act(async () => {
				root2.unmount();
			});
		} finally {
			env.restore();
		}
	});
});

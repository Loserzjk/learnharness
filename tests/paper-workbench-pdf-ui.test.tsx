/**
 * Frontend seam tests for PaperPdfReader, dual-view toggle, and cross-view page jumps (Ticket 03).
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

const SAMPLE_DOC_WITH_PDF = {
	title: "Original PDF Workbench Paper",
	pageCount: 3,
	hasPdf: true,
	bilingual: true,
	sections: [
		{ id: "sec-1", title: "1 Introduction", depth: 2, pageStart: 1, pageEnd: 2, paragraphStart: 1, paragraphEnd: 3, images: [] },
	],
	paragraphs: [
		{ index: 1, id: "p1", page: 1, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "## 1 Introduction", images: [] },
		{ index: 2, id: "p2", page: 1, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "Page one paragraph.", images: [] },
		{ index: 3, id: "p3", page: 2, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "Page two paragraph.", images: [] },
	],
	figures: [
		{
			page: 1,
			items: [
				{
					id: "fig-1",
					page: 1,
					path: "images/fig1a.png",
					assetUrl: "/api/chats/chat-pdf/paper/asset?kind=image&path=images%2Ffig1a.png",
					caption: "Fig. 1a: Overview diagram.",
					label: "Fig. 1a",
					paragraphId: "p2",
				},
			],
		},
		{
			page: 3,
			items: [
				{
					id: "fig-2",
					page: 3,
					path: "images/fig2.png",
					assetUrl: "/api/chats/chat-pdf/paper/asset?kind=image&path=images%2Ffig2.png",
					caption: "Fig. 2: Spectral comparison.",
					label: "Fig. 2",
					paragraphId: "p3",
				},
			],
		},
	],
	translations: {
		p2: "第一页段落译文。",
		p3: "第二页段落译文。",
	},
};

function createFakePdfLoader() {
	const loadedUrls: string[] = [];
	const renderCalls: Array<{ pageNumber: number; scale: number }> = [];

	const loader: PdfDocumentLoader = (url: string) => {
		loadedUrls.push(url);
		return {
			pageCount: 3,
			getPageSize: () => ({ width: 600, height: 800 }),
			renderPage: (pageNumber, { textLayer, scale }) => {
				renderCalls.push({ pageNumber, scale });
				textLayer.textContent = `Selectable text on page ${pageNumber} (scale ${scale.toFixed(2)})`;
			},
		};
	};

	return { loader, loadedUrls, renderCalls };
}

describe("PaperPdfReader & Cross-View Page Jump (Ticket 03)", () => {
	it("toggles between 精排正文 and 原版 PDF with continuous selectable pages, and hides toggle when hasPdf is false", async () => {
		const env = installDom();
		try {
			const { createRoot } = await import("react-dom/client");
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const { loader, loadedUrls, renderCalls } = createFakePdfLoader();

			let currentDoc = SAMPLE_DOC_WITH_PDF;
			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/paper/document")) {
					return new Response(JSON.stringify(currentDoc), {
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
						chatId="chat-pdf"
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
				await new Promise((r) => setTimeout(r, 10));
			});

			// Toggle is visible when hasPdf === true, and default view is 精排正文
			const toggle = rootEl.querySelector('[data-testid="paper-view-mode-toggle"]');
			assert.ok(toggle, "Expected 精排正文 / 原版 PDF toggle when hasPdf is true");
			assert.ok(rootEl.querySelector('[data-testid="paper-structured-reader"]'), "Default view should be 精排正文");
			assert.equal(rootEl.querySelector('[data-testid="paper-pdf-reader"]'), null);

			// Click 原版 PDF
			const pdfBtn = rootEl.querySelector('[data-testid="paper-view-pdf"]') as HTMLButtonElement;
			assert.ok(pdfBtn);
			await act(async () => {
				pdfBtn.click();
				await new Promise((r) => setTimeout(r, 10));
			});

			assert.equal(loadedUrls.length, 1);
			assert.ok(loadedUrls[0]!.includes("/api/chats/chat-pdf/paper/asset?kind=pdf"));
			assert.equal(rootEl.querySelector('[data-testid="paper-structured-reader"]'), null);

			const pdfReader = rootEl.querySelector('[data-testid="paper-pdf-reader"]');
			assert.ok(pdfReader, "Expected continuous PDF reader after switching to 原版 PDF");

			const pages = rootEl.querySelectorAll('[data-testid="paper-pdf-page"]');
			assert.equal(pages.length, 3, "Should render all 3 continuous PDF pages");
			const textLayers = rootEl.querySelectorAll('[data-testid="paper-pdf-text-layer"]');
			assert.equal(textLayers.length, 3);
			assert.ok(textLayers[1]!.textContent?.includes("Selectable text on page 2"));
			assert.ok(renderCalls.length >= 3);

			// Switch back to 精排正文
			const structuredBtn = rootEl.querySelector('[data-testid="paper-view-structured"]') as HTMLButtonElement;
			await act(async () => {
				structuredBtn.click();
			});
			assert.ok(rootEl.querySelector('[data-testid="paper-structured-reader"]'));

			await act(async () => {
				root.unmount();
			});

			// Now mount with hasPdf: false -> toggle should be hidden and no error
			currentDoc = { ...SAMPLE_DOC_WITH_PDF, hasPdf: false };
			const root2 = createRoot(rootEl);
			await act(async () => {
				root2.render(
					<PaperWorkbench
						chatId="chat-nopdf"
						paperState={{
							source: { kind: "mineru-md", sourcePath: "/tmp/markdown.md", label: "paper.md" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/markdown.md" },
						}}
						messages={[]}
						pdfLoader={loader}
					>
						<div>right-pane</div>
					</PaperWorkbench>,
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 10));
			});

			assert.equal(rootEl.querySelector('[data-testid="paper-view-mode-toggle"]'), null);
			assert.ok(rootEl.querySelector('[data-testid="paper-structured-reader"]'));

			await act(async () => {
				root2.unmount();
			});
		} finally {
			env.restore();
		}
	});

	it("supports PDF zoom, fit-width, page jump controls, and right-pane locator-bar page jump with soft header highlight", async () => {
		const env = installDom();
		try {
			const { createRoot } = await import("react-dom/client");
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const { BilingualExcerptCard } = await import("../components/artifacts/bilingual-excerpt-card.tsx");
			const { loader, renderCalls } = createFakePdfLoader();

			const scrolledPages: number[] = [];
			const origScrollIntoView = env.dom.HTMLElement.prototype.scrollIntoView;
			env.dom.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
				const pageAttr = this.getAttribute("data-page-number");
				if (pageAttr) scrolledPages.push(Number(pageAttr));
			};

			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/paper/document")) {
					return new Response(JSON.stringify(SAMPLE_DOC_WITH_PDF), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				return new Response("Not found", { status: 404 });
			}) as typeof fetch;

			const excerptPart = {
				type: "tool-paper_bilingual_excerpt" as const,
				toolCallId: "tc-1",
				state: "output-available" as const,
				input: {},
				output: {
					paragraphStart: 3,
					paragraphEnd: 3,
					pageStart: 2,
					pageEnd: 2,
					sectionTitle: "1 Introduction",
					bilingual: true,
					items: [
						{ id: "p3", page: 2, original: "Page two paragraph.", translation: "第二页段落译文。" },
					],
				},
			};

			const rootEl = env.dom.document.getElementById("root")!;
			const root = createRoot(rootEl);

			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="chat-pdf"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: `${"a".repeat(64)}_standard`, label: "paper.pdf" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/markdown.md", pdfPath: "/tmp/original.pdf" },
						}}
						messages={[]}
						pdfLoader={loader}
					>
						<BilingualExcerptCard part={excerptPart as never} />
					</PaperWorkbench>,
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 10));
			});

			// Switch to 原版 PDF
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-view-pdf"]') as HTMLButtonElement).click();
				await new Promise((r) => setTimeout(r, 10));
			});

			// Zoom in & zoom out
			const zoomLabel = () => rootEl.querySelector('[data-testid="paper-pdf-zoom-label"]')?.textContent;
			assert.equal(zoomLabel(), "100%");
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-pdf-zoom-in"]') as HTMLButtonElement).click();
			});
			assert.equal(zoomLabel(), "120%");
			assert.ok(renderCalls.some((c) => Math.abs(c.scale - 1.2) < 0.01));

			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-pdf-zoom-out"]') as HTMLButtonElement).click();
			});
			assert.equal(zoomLabel(), "100%");

			// Next page button -> jumps to page 2 with soft header highlight
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-pdf-next-page"]') as HTMLButtonElement).click();
				await new Promise((r) => setTimeout(r, 20));
			});
			const pageInput = rootEl.querySelector('[data-testid="paper-pdf-page-input"]') as HTMLInputElement;
			assert.equal(pageInput.value, "2");
			assert.ok(scrolledPages.includes(2));
			assert.equal(
				rootEl.querySelector('[data-testid="paper-pdf-page-header"][data-page-number="2"]')?.getAttribute("data-located"),
				"true",
			);

			// Page input jump to page 3
			await act(async () => {
				pageInput.focus();
				const setter = Object.getOwnPropertyDescriptor(env.dom.HTMLInputElement.prototype, "value")?.set;
				setter?.call(pageInput, "3");
				pageInput.dispatchEvent(new env.dom.Event("change", { bubbles: true }));
			});
			await act(async () => {
				pageInput.blur();
				await new Promise((r) => setTimeout(r, 20));
			});
			assert.equal(pageInput.value, "3");
			assert.equal(
				rootEl.querySelector('[data-testid="paper-pdf-page-header"][data-page-number="3"]')?.getAttribute("data-located"),
				"true",
			);

			// Clicking right-pane locator bar (¶3 · p. 2) in PDF view jumps to page 2 & highlights page 2 header
			scrolledPages.length = 0;
			const locator = rootEl.querySelector('[data-testid="paper-excerpt-locator"]') as HTMLButtonElement;
			assert.ok(locator);
			await act(async () => {
				locator.click();
				await new Promise((r) => setTimeout(r, 20));
			});
			assert.ok(scrolledPages.includes(2), "Expected locator bar click to scroll PDF to page 2");
			assert.equal(
				rootEl.querySelector('[data-testid="paper-pdf-page-header"][data-page-number="2"]')?.getAttribute("data-located"),
				"true",
			);
			assert.equal(
				rootEl.querySelector('[data-testid="paper-pdf-page-header"][data-page-number="3"]')?.getAttribute("data-located"),
				null,
			);

			env.dom.HTMLElement.prototype.scrollIntoView = origScrollIntoView;
			await act(async () => {
				root.unmount();
			});
		} finally {
			env.restore();
		}
	});

	it("jumps from 图表对照台 and 「全部图表」 catalog to original PDF page N, and hides quick button when hasPdf is false", async () => {
		const env = installDom();
		try {
			const { createRoot } = await import("react-dom/client");
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const { loader } = createFakePdfLoader();

			const scrolledPages: number[] = [];
			const origScrollIntoView = env.dom.HTMLElement.prototype.scrollIntoView;
			env.dom.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
				const pageAttr = this.getAttribute("data-page-number");
				if (pageAttr) scrolledPages.push(Number(pageAttr));
			};

			const SNAP_2 = "b".repeat(64);
			const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
			let currentDoc = SAMPLE_DOC_WITH_PDF;

			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/paper/document")) {
					return new Response(JSON.stringify(currentDoc), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url.includes(`/images/${SNAP_2}`)) {
					return new Response(JSON.stringify({ mimeType: "image/png", data: PNG_B64, width: 100, height: 100 }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				return new Response("Not found", { status: 404 });
			}) as typeof fetch;

			const messages: LhViewMessage[] = [
				{
					id: "m-fig",
					role: "assistant",
					parts: [
						{
							type: "tool-show_image",
							toolCallId: "tc-fig2",
							state: "output-available",
							input: { path: "images/fig2.png", caption: "Fig. 2: Spectral comparison." },
							output: {
								path: "images/fig2.png",
								caption: "Fig. 2: Spectral comparison.",
								mimeType: "image/png",
								snapshotId: SNAP_2,
								width: 100,
								height: 100,
							},
						} as never,
					],
				},
			];

			const rootEl = env.dom.document.getElementById("root")!;
			const root = createRoot(rootEl);

			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="chat-pdf"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: `${"a".repeat(64)}_standard`, label: "paper.pdf" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/markdown.md", pdfPath: "/tmp/original.pdf" },
						}}
						messages={messages}
						pdfLoader={loader}
					>
						<div>right-pane</div>
					</PaperWorkbench>,
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 15));
			});

			// Figure stage should show 「查看原版 PDF 第 3 页」 (enriched from doc.figures)
			const stageJumpBtn = rootEl.querySelector('[data-testid="paper-figure-view-pdf-page"]') as HTMLButtonElement;
			assert.ok(stageJumpBtn, "Expected 查看原版 PDF 第 3 页 button on PaperFigureStage");
			assert.ok(stageJumpBtn.textContent?.includes("查看原版 PDF 第 3 页"));

			await act(async () => {
				stageJumpBtn.click();
				await new Promise((r) => setTimeout(r, 20));
			});

			// Left pane switched to 原版 PDF and jumped to page 3
			assert.ok(rootEl.querySelector('[data-testid="paper-pdf-reader"]'));
			assert.ok(scrolledPages.includes(3));
			assert.equal(
				rootEl.querySelector('[data-testid="paper-pdf-page-header"][data-page-number="3"]')?.getAttribute("data-located"),
				"true",
			);

			// Open 「全部图表」 catalog and click 「查看原版 PDF 第 1 页」 on Fig. 1a
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-all-figures-button"]') as HTMLButtonElement).click();
			});
			const catalogJumpBtns = rootEl.querySelectorAll('[data-testid="paper-catalog-view-pdf-page"]');
			assert.equal(catalogJumpBtns.length, 2);
			assert.ok(catalogJumpBtns[0]!.textContent?.includes("查看原版 PDF 第 1 页"));

			scrolledPages.length = 0;
			await act(async () => {
				(catalogJumpBtns[0] as HTMLButtonElement).click();
				await new Promise((r) => setTimeout(r, 20));
			});
			assert.equal(rootEl.querySelector('[data-testid="paper-all-figures-catalog"]'), null);
			assert.ok(scrolledPages.includes(1));
			assert.equal(
				rootEl.querySelector('[data-testid="paper-pdf-page-header"][data-page-number="1"]')?.getAttribute("data-located"),
				"true",
			);

			await act(async () => {
				root.unmount();
			});

			// When hasPdf === false, quick buttons are hidden in both FigureStage and Catalog
			currentDoc = { ...SAMPLE_DOC_WITH_PDF, hasPdf: false };
			const root2 = createRoot(rootEl);
			await act(async () => {
				root2.render(
					<PaperWorkbench
						chatId="chat-nopdf"
						paperState={{
							source: { kind: "mineru-md", sourcePath: "/tmp/markdown.md", label: "paper.md" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/markdown.md" },
						}}
						messages={messages}
						pdfLoader={loader}
					>
						<div>right-pane</div>
					</PaperWorkbench>,
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 15));
			});
			assert.equal(rootEl.querySelector('[data-testid="paper-figure-view-pdf-page"]'), null);
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-all-figures-button"]') as HTMLButtonElement).click();
			});
			assert.equal(rootEl.querySelector('[data-testid="paper-catalog-view-pdf-page"]'), null);

			env.dom.HTMLElement.prototype.scrollIntoView = origScrollIntoView;
			await act(async () => {
				root2.unmount();
			});
		} finally {
			env.restore();
		}
	});

	it("cancels in-flight canvas render and never overlaps renderPage on the same canvas when scale changes mid-render", async () => {
		const env = installDom();
		try {
			const { createRoot } = await import("react-dom/client");
			const { PaperPdfReader } = await import("../components/paper-pdf-reader.tsx");

			const activeCanvases = new Set<HTMLCanvasElement>();
			let maxConcurrentOnSameCanvas = 0;
			let abortedCount = 0;

			const slowLoader: PdfDocumentLoader = async () => ({
				pageCount: 1,
				async getPageSize() {
					return { width: 600, height: 800 };
				},
				async renderPage(_pageNumber, { canvas, textLayer, signal }) {
					if (activeCanvases.has(canvas)) {
						maxConcurrentOnSameCanvas = 2;
						throw new Error("Cannot use the same canvas during multiple render() operations.");
					}
					activeCanvases.add(canvas);
					maxConcurrentOnSameCanvas = Math.max(maxConcurrentOnSameCanvas, 1);

					let settled = false;
					await new Promise<void>((resolve) => {
						const timer = setTimeout(() => {
							settled = true;
							resolve();
						}, 40);
						signal?.addEventListener(
							"abort",
							() => {
								abortedCount++;
								if (!settled) {
									settled = true;
									clearTimeout(timer);
									resolve();
								}
							},
							{ once: true },
						);
					});

					activeCanvases.delete(canvas);
					textLayer.textContent = "rendered";
				},
			});

			const rootEl = env.dom.document.getElementById("root")!;
			const root = createRoot(rootEl);

			await act(async () => {
				root.render(<PaperPdfReader pdfUrl="/api/test.pdf" pdfLoader={slowLoader} />);
			});
			// Trigger rapid zoom while the first renderPage is still in flight (< 40ms)
			await act(async () => {
				await new Promise((r) => setTimeout(r, 10));
				const zoomIn = rootEl.querySelector('[data-testid="paper-pdf-zoom-in"]') as HTMLButtonElement;
				zoomIn.click();
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 70));
			});

			assert.equal(maxConcurrentOnSameCanvas, 1, "Expected at most one active render per canvas at a time");
			assert.ok(abortedCount >= 1, "Expected in-flight render to be aborted via signal when scale changed");

			await act(async () => {
				root.unmount();
			});
		} finally {
			env.restore();
		}
	});
});

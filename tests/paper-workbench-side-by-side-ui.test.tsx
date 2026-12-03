/**
 * Frontend seam tests for Ticket 02:
 * - Side-by-side bilingual layout by default in StructuredBilingualReader
 * - Manual 「左右 / 上下」 toggle & localStorage persistence
 * - Narrow width auto-fallback without overwriting persisted preference
 * - Untranslated paragraph 2-column skeleton & in-place 「译此段」
 * - Full-span section headings & inline figure bars
 * - Mono-lingual / same-language single-column restoration
 * - Main split 80% max & session-only right-pane collapse/expand
 */

import React from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";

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
	const mockLocation = { hash: "", pathname: "/c/test", search: "", href: "http://localhost/c/test" };

	const resizeCallbacks = new Map<Element, ResizeObserverCallback>();
	class MockResizeObserver {
		private cb: ResizeObserverCallback;
		constructor(cb: ResizeObserverCallback) {
			this.cb = cb;
		}
		observe(target: Element) {
			resizeCallbacks.set(target, this.cb);
		}
		unobserve(target: Element) {
			resizeCallbacks.delete(target);
		}
		disconnect() {
			resizeCallbacks.clear();
		}
	}

	const triggerResize = (target: Element, width: number) => {
		const cb = resizeCallbacks.get(target);
		if (!cb) return;
		cb(
			[
				{
					target,
					contentRect: { width, height: 800, top: 0, left: 0, bottom: 800, right: width, x: 0, y: 0, toJSON: () => ({}) },
				} as ResizeObserverEntry,
			],
			{} as ResizeObserver,
		);
	};

	(dom.HTMLElement.prototype as unknown as { getAnimations?: () => unknown[] }).getAnimations = () => [];
	(dom.HTMLElement.prototype as unknown as { scrollIntoView?: () => void }).scrollIntoView = () => {};
	(globalThis as Record<string, unknown>).location = mockLocation;
	Object.assign(dom.window, {
		location: mockLocation,
		innerWidth: opts?.innerWidth ?? 1280,
		localStorage: localStorageMock,
		ResizeObserver: MockResizeObserver,
	});

	const prev = {
		window: globalThis.window,
		document: globalThis.document,
		Node: globalThis.Node,
		Element: globalThis.Element,
		HTMLElement: globalThis.HTMLElement,
		localStorage: globalThis.localStorage,
		ResizeObserver: globalThis.ResizeObserver,
		fetch: globalThis.fetch,
		getComputedStyle: globalThis.getComputedStyle,
	};

	Object.assign(globalThis, {
		window: dom.window,
		document: dom.document,
		Node: dom.Node,
		Element: dom.Element,
		HTMLElement: dom.HTMLElement,
		localStorage: localStorageMock,
		ResizeObserver: MockResizeObserver,
		getComputedStyle: () => ({ userSelect: "text" }),
	});

	return {
		dom,
		storageMap,
		triggerResize,
		restore: () => Object.assign(globalThis, prev),
	};
}

const SAMPLE_DOC = {
	title: "Side-by-Side Paper",
	pageCount: 2,
	hasPdf: true,
	bilingual: true,
	sections: [
		{ id: "sec-1", title: "1 Introduction", depth: 2, pageStart: 1, pageEnd: 2, paragraphStart: 1, paragraphEnd: 4, images: [] },
	],
	paragraphs: [
		{ index: 1, id: "p1", page: 1, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "## 1 Introduction", images: [] },
		{ index: 2, id: "p2", page: 1, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "First English paragraph.", images: [] },
		{ index: 3, id: "p3", page: 1, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "Untranslated English paragraph.", images: [] },
		{ index: 4, id: "p4", page: 2, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "![Fig. 1](images/fig1.png)", images: ["images/fig1.png"] },
	],
	translations: {
		p2: "第一段中文译文。",
	},
	figures: [
		{
			page: 2,
			items: [
				{
					id: "fig-1",
					path: "images/fig1.png",
					page: 2,
					label: "Fig. 1",
					caption: "Architecture overview",
					summary: "Architecture overview",
					status: "verified",
					assetUrl: "/api/chats/c1/paper/asset?kind=image&path=images/fig1.png",
				},
			],
		},
	],
};

describe("PaperWorkbench side-by-side bilingual layout & right-pane collapse (Ticket 02)", () => {
	it("defaults to side-by-side bilingual layout and restores single-column in mono-lingual modes", async () => {
		const { dom, restore } = installDom({ innerWidth: 1280 });
		globalThis.fetch = (async () =>
			new Response(JSON.stringify(SAMPLE_DOC), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})) as typeof fetch;

		let root: ReturnType<typeof createRoot> | null = null;
		try {
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const container = dom.document.getElementById("root")!;
			root = createRoot(container);

			await act(async () => {
				root!.render(
					<PaperWorkbench
						chatId="chat_sbs_1"
						paperState={{ source: { kind: "pdf", sourcePath: "/tmp/a.pdf", label: "a.pdf" }, status: "ready" }}
						messages={[]}
					>
						<div data-testid="right-chat">Chat content</div>
					</PaperWorkbench>,
				);
			});

			const reader = container.querySelector('[data-testid="paper-structured-reader"]') as HTMLElement | null;
			assert.ok(reader, "StructuredBilingualReader should mount");
			assert.equal(reader.getAttribute("data-bilingual-layout"), "side-by-side");

			// Translated paragraph p2 has both original and translation in side-by-side grid
			const p2 = reader.querySelector('[data-paper-paragraph-id="p2"]') as HTMLElement | null;
			assert.ok(p2);
			assert.ok(p2.querySelector('[data-paper-original-id="p2"]'));
			assert.ok(p2.querySelector('[data-paper-translation-id="p2"]'));

			// Switch to 仅原文 -> effective layout returns to single-column (stacked/single)
			const origBtn = container.querySelector('[data-testid="paper-mode-original"]') as HTMLButtonElement | null;
			assert.ok(origBtn);
			await act(async () => {
				origBtn.click();
			});
			assert.equal(reader.getAttribute("data-bilingual-layout"), "single");
			assert.equal(container.querySelector('[data-testid="paper-bilingual-layout-toggle"]'), null);

			// Switch back to 双语 -> side-by-side restored
			const biBtn = container.querySelector('[data-testid="paper-mode-bilingual"]') as HTMLButtonElement | null;
			assert.ok(biBtn);
			await act(async () => {
				biBtn.click();
			});
			assert.equal(reader.getAttribute("data-bilingual-layout"), "side-by-side");
		} finally {
			if (root) {
				await act(async () => {
					root!.unmount();
				});
			}
			restore();
		}
	});

	it("toggles between 左右 and 上下 in toolbar, persists preference to localStorage, and hides toggle for same-language papers", async () => {
		const { dom, storageMap, restore } = installDom({ innerWidth: 1280 });
		globalThis.fetch = (async () =>
			new Response(JSON.stringify(SAMPLE_DOC), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})) as typeof fetch;

		let root: ReturnType<typeof createRoot> | null = null;
		try {
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const container = dom.document.getElementById("root")!;
			root = createRoot(container);

			await act(async () => {
				root!.render(
					<PaperWorkbench
						chatId="chat_sbs_2"
						paperState={{ source: { kind: "pdf", sourcePath: "/tmp/a.pdf", label: "a.pdf" }, status: "ready" }}
						messages={[]}
					>
						<div>Right chat</div>
					</PaperWorkbench>,
				);
			});

			const layoutToggle = container.querySelector('[data-testid="paper-bilingual-layout-toggle"]');
			assert.ok(layoutToggle, "Layout toggle should be visible in bilingual structured mode");
			const sideBtn = container.querySelector('[data-testid="paper-layout-side-by-side"]') as HTMLButtonElement | null;
			const stackedBtn = container.querySelector('[data-testid="paper-layout-stacked"]') as HTMLButtonElement | null;
			assert.ok(sideBtn && stackedBtn);
			assert.equal(sideBtn.getAttribute("aria-pressed"), "true");

			await act(async () => {
				stackedBtn.click();
			});
			assert.equal(storageMap.get("lh-paper-bilingual-layout"), "stacked");
			assert.equal(
				container.querySelector('[data-testid="paper-structured-reader"]')?.getAttribute("data-bilingual-layout"),
				"stacked",
			);
			assert.equal(stackedBtn.getAttribute("aria-pressed"), "true");

			// Remount and verify persisted "stacked" preference is restored
			await act(async () => {
				root!.unmount();
			});
			root = createRoot(container);
			await act(async () => {
				root!.render(
					<PaperWorkbench
						chatId="chat_sbs_2b"
						paperState={{ source: { kind: "pdf", sourcePath: "/tmp/a.pdf", label: "a.pdf" }, status: "ready" }}
						messages={[]}
					>
						<div>Right chat</div>
					</PaperWorkbench>,
				);
			});
			assert.equal(
				container.querySelector('[data-testid="paper-structured-reader"]')?.getAttribute("data-bilingual-layout"),
				"stacked",
			);

			// Same-language paper hides layout toggle and uses single column
			globalThis.fetch = (async () =>
				new Response(JSON.stringify({ ...SAMPLE_DOC, bilingual: false, translations: {} }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				})) as typeof fetch;
			await act(async () => {
				root!.render(
					<PaperWorkbench
						chatId="chat_sbs_zh"
						paperState={{ source: { kind: "pdf", sourcePath: "/tmp/zh.pdf", label: "zh.pdf" }, status: "ready" }}
						messages={[]}
					>
						<div>Right chat</div>
					</PaperWorkbench>,
				);
			});
			assert.equal(container.querySelector('[data-testid="paper-bilingual-layout-toggle"]'), null);
			assert.equal(
				container.querySelector('[data-testid="paper-structured-reader"]')?.getAttribute("data-bilingual-layout"),
				"single",
			);
		} finally {
			if (root) {
				await act(async () => {
					root!.unmount();
				});
			}
			restore();
		}
	});

	it("auto-falls back to stacked when reader width is below threshold without overwriting persisted preference, and restores on widen", async () => {
		const { dom, storageMap, triggerResize, restore } = installDom({ innerWidth: 1280 });
		globalThis.fetch = (async () =>
			new Response(JSON.stringify(SAMPLE_DOC), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})) as typeof fetch;

		let root: ReturnType<typeof createRoot> | null = null;
		try {
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const container = dom.document.getElementById("root")!;
			root = createRoot(container);

			await act(async () => {
				root!.render(
					<PaperWorkbench
						chatId="chat_sbs_3"
						paperState={{ source: { kind: "pdf", sourcePath: "/tmp/a.pdf", label: "a.pdf" }, status: "ready" }}
						messages={[]}
					>
						<div>Right chat</div>
					</PaperWorkbench>,
				);
			});

			const reader = container.querySelector('[data-testid="paper-structured-reader"]') as HTMLElement | null;
			assert.ok(reader);
			assert.equal(reader.getAttribute("data-bilingual-layout"), "side-by-side");

			// Shrink reader below 560px -> temporary fallback to stacked, preference NOT overwritten
			await act(async () => {
				triggerResize(reader, 480);
			});
			assert.equal(reader.getAttribute("data-bilingual-layout"), "stacked");
			assert.notEqual(storageMap.get("lh-paper-bilingual-layout"), "stacked");

			// Widen reader back >= 560px -> restores side-by-side automatically
			await act(async () => {
				triggerResize(reader, 640);
			});
			assert.equal(reader.getAttribute("data-bilingual-layout"), "side-by-side");
		} finally {
			if (root) {
				await act(async () => {
					root!.unmount();
				});
			}
			restore();
		}
	});

	it("keeps 2-column skeleton for untranslated paragraphs, translates in-place, and spans headings & inline figures full-width", async () => {
		const { dom, restore } = installDom({ innerWidth: 1280 });
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/paper/document")) {
				return new Response(JSON.stringify(SAMPLE_DOC), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url.endsWith("/paper/translate")) {
				return new Response(
					JSON.stringify({
						translations: { p3: "第三段按需译文。" },
						cached: false,
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response("Not found", { status: 404 });
		}) as typeof fetch;

		let root: ReturnType<typeof createRoot> | null = null;
		try {
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const container = dom.document.getElementById("root")!;
			root = createRoot(container);

			await act(async () => {
				root!.render(
					<PaperWorkbench
						chatId="chat_sbs_4"
						paperState={{ source: { kind: "pdf", sourcePath: "/tmp/a.pdf", label: "a.pdf" }, status: "ready" }}
						messages={[]}
					>
						<div>Right chat</div>
					</PaperWorkbench>,
				);
			});

			// Heading p1 (with 译本节) and inline figure p4 span full width (no 2-column wrapper)
			const p1 = container.querySelector('[data-paper-paragraph-id="p1"]') as HTMLElement;
			assert.equal(p1.querySelector('[data-paper-bilingual-columns="p1"]'), null);
			assert.ok(p1.querySelector('[data-testid="paper-translate-section-sec-1"]'));

			const p4 = container.querySelector('[data-paper-paragraph-id="p4"]') as HTMLElement;
			assert.equal(p4.querySelector('[data-paper-bilingual-columns="p4"]'), null);
			assert.ok(p4.querySelector('[data-testid="paper-inline-figure-bar"]'));

			// Untranslated p3 keeps 2-column skeleton with placeholder & 「译此段」
			const p3 = container.querySelector('[data-paper-paragraph-id="p3"]') as HTMLElement;
			assert.ok(p3.querySelector('[data-paper-bilingual-columns="p3"]'));
			assert.ok(p3.querySelector('[data-paper-translation-placeholder="p3"]'));
			const translateBtn = p3.querySelector('[data-testid="paper-translate-paragraph-p3"]') as HTMLButtonElement;
			assert.ok(translateBtn);

			// Click 「译此段」 -> placeholder replaced in-place by translation in right column
			await act(async () => {
				translateBtn.click();
			});
			assert.equal(p3.querySelector('[data-paper-translation-placeholder="p3"]'), null);
			const p3Trans = p3.querySelector('[data-paper-translation-id="p3"]');
			assert.ok(p3Trans);
			assert.match(p3Trans.textContent ?? "", /第三段按需译文/);
		} finally {
			if (root) {
				await act(async () => {
					root!.unmount();
				});
			}
			restore();
		}
	});

	it("allows dragging main split up to 80% and supports session-only right-pane collapse/expand with mutual exclusion", async () => {
		const { dom, storageMap, restore } = installDom({ innerWidth: 1280 });
		globalThis.fetch = (async () =>
			new Response(JSON.stringify(SAMPLE_DOC), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})) as typeof fetch;

		let root: ReturnType<typeof createRoot> | null = null;
		try {
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const container = dom.document.getElementById("root")!;
			root = createRoot(container);

			await act(async () => {
				root!.render(
					<PaperWorkbench
						chatId="chat_sbs_5"
						paperState={{ source: { kind: "pdf", sourcePath: "/tmp/a.pdf", label: "a.pdf" }, status: "ready" }}
						messages={[]}
					>
						<div data-testid="right-chat-inner">Right chat</div>
					</PaperWorkbench>,
				);
			});

			// 1. Resizer allows dragging up to 80%
			const wb = container.querySelector('[data-testid="paper-workbench"]') as HTMLElement;
			wb.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 800, right: 1000, bottom: 800, x: 0, y: 0, toJSON: () => ({}) });
			const resizer = container.querySelector('[data-testid="paper-workbench-resizer"]') as HTMLElement;
			assert.equal(resizer.getAttribute("aria-valuemax"), "80");

			await act(async () => {
				resizer.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
				const moveEv = new dom.window.Event("pointermove", { bubbles: true }) as unknown as { clientX: number };
				moveEv.clientX = 850;
				dom.window.dispatchEvent(moveEv as unknown as Event);
				dom.window.dispatchEvent(new dom.window.Event("pointerup", { bubbles: true }));
			});
			assert.equal(storageMap.get("lh-paper-workbench-split"), "80");
			assert.equal((container.querySelector('[data-testid="paper-workbench-left"]') as HTMLElement).style.width, "80%");

			// 2. Collapse right pane -> left takes full width, 「展开精读」 button appears, not persisted to localStorage
			const collapseRightBtn = container.querySelector('[data-testid="paper-workbench-collapse-right"]') as HTMLButtonElement | null;
			assert.ok(collapseRightBtn, "Right-pane collapse button should exist");
			const storageSizeBefore = storageMap.size;
			await act(async () => {
				collapseRightBtn.click();
			});
			assert.equal(storageMap.size, storageSizeBefore, "Right-pane collapse must NOT persist to localStorage");
			const rightPane = container.querySelector('[data-testid="paper-workbench-right"]') as HTMLElement;
			assert.ok(rightPane.className.includes("hidden"), "Right pane should be hidden when collapsed");
			const leftPane = container.querySelector('[data-testid="paper-workbench-left"]') as HTMLElement;
			assert.equal(leftPane.style.width, "100%");
			const expandRightBtn = container.querySelector('[data-testid="paper-workbench-expand-right"]') as HTMLButtonElement | null;
			assert.ok(expandRightBtn, "Expand right button should appear");

			// 3. Mutual exclusion: collapsing left while right is collapsed automatically expands right
			const collapseLeftBtn = container.querySelector('[data-testid="paper-workbench-collapse-left"]') as HTMLButtonElement;
			await act(async () => {
				collapseLeftBtn.click();
			});
			const rightPaneAfterLeftCollapse = container.querySelector('[data-testid="paper-workbench-right"]') as HTMLElement;
			assert.ok(!rightPaneAfterLeftCollapse.className.includes("hidden"), "Right pane must expand when left is collapsed");

			// Expand left back, collapse right, then remount -> right defaults to expanded
			const expandLeftBtn = container.querySelector('[data-testid="paper-workbench-expand-left"]') as HTMLButtonElement;
			await act(async () => {
				expandLeftBtn.click();
			});
			await act(async () => {
				(container.querySelector('[data-testid="paper-workbench-collapse-right"]') as HTMLButtonElement).click();
			});
			await act(async () => {
				root!.unmount();
			});
			root = createRoot(container);
			await act(async () => {
				root!.render(
					<PaperWorkbench
						chatId="chat_sbs_5"
						paperState={{ source: { kind: "pdf", sourcePath: "/tmp/a.pdf", label: "a.pdf" }, status: "ready" }}
						messages={[]}
					>
						<div data-testid="right-chat-inner">Right chat</div>
					</PaperWorkbench>,
				);
			});
			const remountedRight = container.querySelector('[data-testid="paper-workbench-right"]') as HTMLElement;
			assert.ok(!remountedRight.className.includes("hidden"), "Right pane must default to expanded after remount");
		} finally {
			if (root) {
				await act(async () => {
					root!.unmount();
				});
			}
			restore();
		}
	});
});

import React, { act } from "react";
import assert from "node:assert/strict";
import { it } from "node:test";
import { parseHTML } from "linkedom";
import type { PdfDocumentLoader, PdfPageRenderOptions } from "../components/paper-pdf-reader.tsx";

(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function installDom() {
	const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
	const keys = ["window", "document", "Node", "Element", "HTMLElement", "HTMLInputElement", "localStorage", "location", "ResizeObserver", "IntersectionObserver", "fetch", "getComputedStyle"];
	const globals = globalThis as Record<string, unknown>;
	const previous = new Map(keys.map((key) => [key, globals[key]]));
	const storage = new Map<string, string>();
	const intersections: FakeIntersectionObserver[] = [];
	const resizes: FakeResizeObserver[] = [];
	let width = 648;
	class FakeIntersectionObserver {
		targets = new Set<Element>();
		constructor(public callback: IntersectionObserverCallback, public options: IntersectionObserverInit) { intersections.push(this); }
		observe(target: Element) { this.targets.add(target); }
		unobserve(target: Element) { this.targets.delete(target); }
		disconnect() { this.targets.clear(); }
		show(pages: number[]) {
			this.callback([...this.targets].map((target) => ({
				target, isIntersecting: pages.includes(Number(target.getAttribute("data-page-number"))),
			})) as IntersectionObserverEntry[], this as unknown as IntersectionObserver);
		}
	}
	class FakeResizeObserver {
		targets = new Set<Element>();
		constructor(public callback: ResizeObserverCallback) { resizes.push(this); }
		observe(target: Element) { this.targets.add(target); }
		unobserve(target: Element) { this.targets.delete(target); }
		disconnect() { this.targets.clear(); }
	}
	Object.defineProperty(dom.HTMLElement.prototype, "clientWidth", { configurable: true, get() { return width; } });
	Object.assign(dom.HTMLElement.prototype, { getAnimations: () => [], scrollIntoView: () => {}, oninput: null });
	Object.assign(dom.window, { innerWidth: 1280, oninput: null });
	Object.assign(globals, {
		window: dom.window, document: dom.document, Node: dom.Node, Element: dom.Element,
		HTMLElement: dom.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement,
		localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
		location: { hash: "", pathname: "/c/test", search: "" },
		IntersectionObserver: FakeIntersectionObserver, ResizeObserver: FakeResizeObserver,
		getComputedStyle: () => ({ userSelect: "text" }),
		fetch: async () => new Response(JSON.stringify({
			title: "Long paper", pageCount: 12, hasPdf: true, bilingual: false, figures: [], translations: {},
			sections: [{ id: "s1", title: "Introduction", depth: 1, pageStart: 1, pageEnd: 12, paragraphStart: 1, paragraphEnd: 1, images: [] }],
			paragraphs: [{ id: "p1", index: 1, page: 1, text: "Introduction", sectionId: "s1", sectionTitle: "Introduction", images: [] }],
		}), { headers: { "Content-Type": "application/json" } }),
	});
	return {
		dom, intersections, resizes,
		resize(nextWidth: number) {
			width = nextWidth;
			for (const observer of [...resizes]) {
				if (!observer.targets.size) continue;
				observer.callback([...observer.targets].map((target) => ({ target, contentRect: { width, height: 800 } })) as ResizeObserverEntry[], observer as unknown as ResizeObserver);
			}
		},
		restore() { for (const [key, value] of previous) globals[key] = value; },
	};
}

async function mountWorkbench(env: ReturnType<typeof installDom>, loader: PdfDocumentLoader) {
	const { createRoot } = await import("react-dom/client");
	const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
	const element = env.dom.document.getElementById("root")!;
	const root = createRoot(element);
	await act(async () => {
		root.render(<PaperWorkbench chatId="windowed-paper" paperState={{
			source: { kind: "mineru-cache", cacheKey: `${"a".repeat(64)}_standard`, label: "paper.pdf" },
			status: "ready", artifacts: { markdownPath: "/test/markdown.md", pdfPath: "/test/original.pdf" },
		}} messages={[]} pdfLoader={loader}><div>Discussion</div></PaperWorkbench>);
	});
	await act(async () => { (element.querySelector('[data-testid="paper-view-pdf"]') as HTMLElement).click(); });
	return { root, element };
}

it("keeps real-size page skeletons while rendering only visible pages and a two-page buffer", async () => {
	const env = installDom();
	let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
	try {
		const renders: Array<{ page: number; options: PdfPageRenderOptions }> = [];
		const loader: PdfDocumentLoader = () => ({
			pageCount: 12,
			getPageSize: (page) => page === 8 ? { width: 800, height: 600 } : { width: 600, height: 800 },
			renderPage: (page, options) => { renders.push({ page, options }); options.textLayer.textContent = `Page ${page}`; },
		});
		const mounted = await mountWorkbench(env, loader);
		root = mounted.root;
		const { element } = mounted;
		assert.deepEqual(renders.map((render) => render.page), [1, 2, 3]);
		assert.equal(element.querySelectorAll('[data-testid="paper-pdf-page"]').length, 12);
		const page8 = element.querySelector('[data-testid="paper-pdf-page"][data-page-number="8"]')!;
		assert.equal((page8.lastElementChild as HTMLElement).style.width, "800px");
		assert.equal((page8.lastElementChild as HTMLElement).style.height, "600px");
		assert.equal(page8.querySelector("canvas"), null);
		const observer = env.intersections.find((item) => item.targets.has(page8))!;
		assert.ok(observer, "The PDF viewport must observe every page skeleton");
		assert.equal(observer.options.root, element.querySelector('[data-testid="paper-pdf-reader"]'));
		await act(async () => { observer.show([7, 8]); });
		assert.deepEqual(renders.slice(3).map((render) => render.page), [5, 6, 7, 8, 9, 10]);
		assert.equal(element.querySelectorAll('[data-testid="paper-pdf-canvas"]').length, 6);
		assert.ok(renders.slice(0, 3).every((render) => render.options.signal?.aborted));
		assert.ok(renders.slice(0, 3).every((render) => render.options.canvas.width === 0 && render.options.textLayer.childNodes.length === 0));
		assert.equal((page8.lastElementChild as HTMLElement).style.height, "600px");
		await act(async () => { (element.querySelector('[data-testid="paper-pdf-zoom-in"]') as HTMLElement).click(); });
		assert.deepEqual(renders.slice(9).map((render) => render.page), [5, 6, 7, 8, 9, 10]);
		assert.equal((page8.lastElementChild as HTMLElement).style.height, "720px");
	} finally {
		await act(async () => { root?.unmount(); });
		env.restore();
	}
});

it("scales the selectable pdfjs text layer together with the rendered page", async () => {
	const env = installDom();
	let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
	try {
		const loader: PdfDocumentLoader = () => ({
			pageCount: 1, getPageSize: () => ({ width: 600, height: 800 }),
			renderPage: (_page, { textLayer }) => { textLayer.innerHTML = '<span role="presentation">Selectable passage</span>'; },
		});
		const mounted = await mountWorkbench(env, loader);
		root = mounted.root;
		const layer = mounted.element.querySelector('[data-testid="paper-pdf-text-layer"]') as HTMLElement;
		assert.ok(layer.classList.contains("textLayer"));
		assert.equal(layer.style.getPropertyValue("--total-scale-factor"), "1");
		assert.equal(layer.style.getPropertyValue("--scale-round-x"), "1px");
		assert.equal(layer.textContent, "Selectable passage");
		await act(async () => { (mounted.element.querySelector('[data-testid="paper-pdf-zoom-in"]') as HTMLElement).click(); });
		assert.equal(layer.style.getPropertyValue("--scale-factor"), "1.2");
		assert.equal(layer.style.getPropertyValue("--total-scale-factor"), "1.2");
		assert.equal((layer.parentElement as HTMLElement).style.width, "720px");
	} finally {
		await act(async () => { root?.unmount(); });
		env.restore();
	}
});

it("refits on viewport resize only while fit-width mode is enabled", async () => {
	const env = installDom();
	let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
	try {
		const loader: PdfDocumentLoader = () => ({ pageCount: 1, getPageSize: () => ({ width: 600, height: 800 }), renderPage: () => {} });
		const mounted = await mountWorkbench(env, loader);
		root = mounted.root;
		const { element } = mounted;
		const label = () => element.querySelector('[data-testid="paper-pdf-zoom-label"]')!.textContent;
		assert.equal(label(), "100%");
		await act(async () => { env.resize(948); });
		assert.equal(label(), "150%");
		await act(async () => { (element.querySelector('[data-testid="paper-pdf-zoom-in"]') as HTMLElement).click(); });
		assert.equal(label(), "170%");
		await act(async () => { env.resize(348); });
		assert.equal(label(), "170%", "Manual zoom must survive a pane resize");
		await act(async () => { (element.querySelector('[data-testid="paper-pdf-fit-width"]') as HTMLElement).click(); });
		assert.equal(label(), "50%");
		await act(async () => { env.resize(648); });
		assert.equal(label(), "100%");
	} finally {
		await act(async () => { root?.unmount(); });
		env.restore();
	}
});

it("zooms with Ctrl or Meta wheel, preserves ordinary scrolling, and clamps zoom", async () => {
	const env = installDom();
	let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
	try {
		const loader: PdfDocumentLoader = () => ({ pageCount: 1, getPageSize: () => ({ width: 600, height: 800 }), renderPage: () => {} });
		const mounted = await mountWorkbench(env, loader);
		root = mounted.root;
		const { element } = mounted;
		const scroller = element.querySelector('[data-testid="paper-pdf-reader"]')!;
		const label = () => element.querySelector('[data-testid="paper-pdf-zoom-label"]')!.textContent;
		const wheel = async (deltaY: number, modifier?: "ctrlKey" | "metaKey") => {
			const event = new env.dom.window.Event("wheel", { bubbles: true, cancelable: true });
			Object.assign(event, { deltaY, ctrlKey: modifier === "ctrlKey", metaKey: modifier === "metaKey" });
			await act(async () => { scroller.dispatchEvent(event); });
			return event;
		};
		assert.equal((await wheel(-100)).defaultPrevented, false);
		assert.equal(label(), "100%");
		assert.equal((await wheel(-100, "ctrlKey")).defaultPrevented, true);
		assert.equal(label(), "120%");
		assert.equal(element.querySelector('[data-testid="paper-pdf-fit-width"]')!.getAttribute("aria-pressed"), "false");
		await act(async () => { env.resize(948); });
		assert.equal(label(), "120%");
		await wheel(100, "metaKey");
		assert.equal(label(), "100%");
		for (let i = 0; i < 16; i++) await wheel(-100, "metaKey");
		assert.equal(label(), "300%");
		for (let i = 0; i < 16; i++) await wheel(100, "ctrlKey");
		assert.equal(label(), "50%");
	} finally {
		await act(async () => { root?.unmount(); });
		env.restore();
	}
});

it("renders a distant page jump before observer delivery and cancels pending pages left behind", async () => {
	const env = installDom();
	let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
	try {
		const pending = new Map<number, () => void>();
		const aborted: number[] = [];
		const disposed: number[] = [];
		const loader: PdfDocumentLoader = () => ({
			pageCount: 12, getPageSize: () => ({ width: 600, height: 800 }),
			async renderPage(page, { textLayer, signal }) {
				await new Promise<void>((resolve) => {
					pending.set(page, resolve);
					signal?.addEventListener("abort", () => { aborted.push(page); pending.delete(page); resolve(); }, { once: true });
				});
				if (!signal?.aborted) textLayer.textContent = `Ready page ${page}`;
				return () => { disposed.push(page); textLayer.replaceChildren(); };
			},
		});
		const mounted = await mountWorkbench(env, loader);
		root = mounted.root;
		const { element } = mounted;
		assert.deepEqual([...pending.keys()], [1, 2, 3]);
		const input = element.querySelector('[data-testid="paper-pdf-page-input"]') as HTMLInputElement;
		await act(async () => {
			input.value = "10";
			input.dispatchEvent(new env.dom.window.Event("focusout", { bubbles: true }));
		});
		assert.deepEqual(aborted, [1, 2, 3]);
		assert.deepEqual(disposed, [1, 2, 3]);
		assert.deepEqual([...pending.keys()], [8, 9, 10, 11, 12]);
		assert.equal(element.querySelector('[data-testid="paper-pdf-page"][data-page-number="10"]')!.getAttribute("data-page-located"), "true");
		await act(async () => { pending.get(10)!(); });
		assert.equal(element.querySelector('[data-testid="paper-pdf-text-layer"][data-page-number="10"]')!.textContent, "Ready page 10");
		assert.equal(element.querySelector('[data-testid="paper-pdf-text-layer"][data-page-number="1"]'), null);
	} finally {
		await act(async () => { root?.unmount(); });
		env.restore();
	}
});

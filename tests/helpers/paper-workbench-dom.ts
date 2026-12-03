import React from "react";
import { parseHTML } from "linkedom";

/** Browser boundaries shared by the workbench integration tests. */
export function installPaperWorkbenchDom(options: {
	document: object | (() => object);
	innerWidth?: number;
	outerWidth?: number;
	surfaceGeometry?: boolean;
}) {
	const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
	const keys = ["window", "document", "Node", "Element", "HTMLElement", "HTMLInputElement", "localStorage", "location", "ResizeObserver", "IntersectionObserver", "fetch", "getComputedStyle", "React", "IS_REACT_ACT_ENVIRONMENT"];
	const globals = globalThis as Record<string, unknown>;
	const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globals, key)]));
	const storage = new Map<string, string>();
	const intersections: FakeIntersectionObserver[] = [];
	const resizes: FakeResizeObserver[] = [];
	const scrolls: ScrollToOptions[] = [];
	let width = 648;
	class FakeIntersectionObserver {
		targets = new Set<Element>();
		constructor(public callback: IntersectionObserverCallback, public options: IntersectionObserverInit) { intersections.push(this); }
		observe(target: Element) { this.targets.add(target); }
		unobserve(target: Element) { this.targets.delete(target); }
		disconnect() { this.targets.clear(); }
		show(pages: number[]) {
			this.callback([...this.targets].map(target => ({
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
	const elementWidth = (target: Element) => target.getAttribute("data-testid") === "paper-pdf-reader" ? width : (options.outerWidth ?? width);
	Object.defineProperty(dom.HTMLElement.prototype, "clientWidth", { configurable: true, get() { return elementWidth(this); } });
	Object.assign(dom.HTMLElement.prototype, { getAnimations: () => [], scrollIntoView: () => {}, oninput: null });
	if (options.surfaceGeometry) {
		Object.defineProperty(dom.HTMLElement.prototype, "clientHeight", { configurable: true, get() { return 800; } });
		Object.assign(dom.HTMLElement.prototype, {
			scrollLeft: 0, scrollTop: 0,
			scrollTo: (value: ScrollToOptions) => scrolls.push(value),
			getBoundingClientRect() {
				const surface = this as unknown as HTMLElement;
				const isSurface = surface.getAttribute("data-testid") === "paper-pdf-surface";
				return {
					left: isSurface ? 24 : 0, top: isSurface ? 50 : 0,
					width: isSurface ? Number.parseFloat(surface.style.width) : width,
					height: isSurface ? Number.parseFloat(surface.style.height) : 800,
					bottom: 800, right: width,
				};
			},
		});
	}
	Object.assign(dom.window, { innerWidth: options.innerWidth ?? 1280, oninput: null, getSelection: () => null });
	Object.assign(globals, {
		React, IS_REACT_ACT_ENVIRONMENT: true,
		window: dom.window, document: dom.document, Node: dom.Node, Element: dom.Element,
		HTMLElement: dom.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement,
		localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
		location: { hash: "", pathname: "/c/test", search: "" },
		IntersectionObserver: FakeIntersectionObserver, ResizeObserver: FakeResizeObserver,
		getComputedStyle: () => ({ userSelect: "text" }),
		fetch: async () => new Response(JSON.stringify(typeof options.document === "function" ? options.document() : options.document), { headers: { "Content-Type": "application/json" } }),
	});
	return {
		dom, intersections, resizes, scrolls, storage,
		resize(nextWidth: number) {
			width = nextWidth;
			for (const observer of [...resizes]) {
				if (!observer.targets.size) continue;
				observer.callback([...observer.targets].map(target => ({ target, contentRect: { width: elementWidth(target), height: 800 } })) as ResizeObserverEntry[], observer as unknown as ResizeObserver);
			}
		},
		restore() {
			for (const [key, descriptor] of previous) {
				if (descriptor) Object.defineProperty(globals, key, descriptor);
				else delete globals[key];
			}
		},
	};
}

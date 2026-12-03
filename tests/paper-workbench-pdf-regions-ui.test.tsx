import React, { act } from "react";
import assert from "node:assert/strict";
import { it } from "node:test";
import { parseHTML } from "linkedom";
import { PaperInlineAnchorChip } from "../components/paper-inline-anchor-chip.tsx";
import type { PdfDocumentLoader } from "../components/paper-pdf-reader.tsx";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
function installDom(options: {
    bbox?: number[];
    extraParagraphs?: unknown[];
    hasPdf?: boolean;
    innerWidth?: number;
    regions?: boolean;
    figures?: unknown[];
    canUpgrade?: boolean;
} = {}) {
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
    Object.defineProperty(dom.HTMLElement.prototype, "clientWidth", { configurable: true, get() { return this.getAttribute("data-testid") === "paper-pdf-reader" ? width : (options.innerWidth ?? 1280); } });
    Object.defineProperty(dom.HTMLElement.prototype, "clientHeight", { configurable: true, get() { return 800; } });
    const scrolls: ScrollToOptions[] = [];
    Object.assign(dom.HTMLElement.prototype, {
        scrollLeft: 0,
        scrollTop: 0,
        scrollTo: (value: ScrollToOptions) => scrolls.push(value),
        getBoundingClientRect() {
            const surface = this as unknown as HTMLElement;
            const isSurface = surface.getAttribute("data-testid") === "paper-pdf-surface";
            return {
                left: isSurface ? 24 : 0,
                top: isSurface ? 50 : 0,
                width: isSurface ? Number.parseFloat(surface.style.width) : width,
                height: isSurface ? Number.parseFloat(surface.style.height) : 800,
                bottom: 800,
                right: width,
            };
        },
        getAnimations: () => [],
        scrollIntoView: () => {},
        oninput: null,
    });
    Object.assign(dom.window, { innerWidth: options.innerWidth ?? 1280, oninput: null, getSelection: () => null });
    Object.assign(globals, {
        window: dom.window, document: dom.document, Node: dom.Node, Element: dom.Element,
        HTMLElement: dom.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement,
        localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
        location: { hash: "", pathname: "/c/test", search: "" },
        IntersectionObserver: FakeIntersectionObserver, ResizeObserver: FakeResizeObserver,
        getComputedStyle: () => ({ userSelect: "text" }),
        fetch: async () => new Response(JSON.stringify({
            title: "Layout paper", hasLayoutIndex: options.regions !== false, canUpgradeLayoutIndex: options.canUpgrade ?? false, pageCount: 2, hasPdf: options.hasPdf ?? true, bilingual: false, figures: options.figures ?? [], translations: {},
            sections: [{ id: "s1", title: "Introduction", depth: 1, pageStart: 1, pageEnd: 2, paragraphStart: 1, paragraphEnd: 1, images: [] }],
            paragraphs: [{ id: "p1", index: 1, page: 1, text: "Exact region passage", regions: options.regions === false ? undefined : [{ page: 1, bbox: options.bbox ?? [0.1, 0.2, 0.5, 0.3], blockType: "paragraph", blockIndex: 1 }, { page: 2, bbox: [0.55, 0.1, 0.95, 0.2], blockType: "paragraph", blockIndex: 2 }], sectionId: "s1", sectionTitle: "Introduction", images: [] }, ...(options.extraParagraphs ?? [])],
        }), { headers: { "Content-Type": "application/json" } }),
    });
    return {
        dom, intersections, resizes, scrolls, storage,
        resize(nextWidth: number) {
            width = nextWidth;
            for (const observer of [...resizes]) {
                if (!observer.targets.size)
                    continue;
                observer.callback([...observer.targets].map((target) => ({ target, contentRect: { width: target.getAttribute("data-testid") === "paper-pdf-reader" ? width : (options.innerWidth ?? 1280), height: 800 } })) as ResizeObserverEntry[], observer as unknown as ResizeObserver);
            }
        },
        restore() { for (const [key, value] of previous)
            globals[key] = value; },
    };
}
async function mountWorkbench(env: ReturnType<typeof installDom>, loader: PdfDocumentLoader, dual = true) {
    const { createRoot } = await import("react-dom/client");
    const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
    const element = env.dom.document.getElementById("root")!;
    const root = createRoot(element);
    await act(async () => {
        root.render(<PaperWorkbench chatId="windowed-paper" paperState={{
                source: { kind: "mineru-cache", cacheKey: `${"a".repeat(64)}_standard`, label: "paper.pdf" },
                status: "ready", artifacts: { markdownPath: "/test/markdown.md", pdfPath: "/test/original.pdf" },
            }} messages={[]} pdfLoader={loader}><div>Discussion<PaperInlineAnchorChip data-paper-anchor="paragraph" data-anchor-start="1" data-anchor-end="1">?1</PaperInlineAnchorChip><PaperInlineAnchorChip data-paper-anchor="figure" data-anchor-key="fig:1">Fig. 1</PaperInlineAnchorChip></div></PaperWorkbench>);
    });
    if (dual)
        await act(async () => { (element.querySelector('[data-testid="paper-view-dual"]') as HTMLElement).click(); });
    return { root, element };
}
it("highlights every region across pages, pulses once, and clears on blank click", async () => {
    const env = installDom();
    let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
    try {
        const mounted = await mountWorkbench(env, () => ({ pageCount: 2, getPageSize: () => ({ width: 600, height: 800 }), renderPage: () => { } }));
        root = mounted.root;
        const { element } = mounted;
        await act(async () => { (element.querySelector('[data-testid="paper-paragraph-pdf-jump-p1"]') as HTMLElement).click(); });
        const boxes = element.querySelectorAll('[data-testid="paper-pdf-region"]');
        assert.equal(boxes.length, 2);
        assert.equal((boxes[0] as HTMLElement).style.left, "10%");
        assert.equal((boxes[0] as HTMLElement).style.width, "40%");
        assert.equal(boxes[1]!.closest('[data-testid="paper-pdf-page"]')?.getAttribute("data-page-number"), "2");
        assert.equal(boxes[0]!.getAttribute("data-region-pulse"), "true");
        assert.equal(element.querySelector('[data-testid="paper-pdf-page-fallback-notice"]'), null);
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1650)); });
        assert.equal(element.querySelectorAll('[data-testid="paper-pdf-region"]').length, 2);
        assert.equal(element.querySelector('[data-testid="paper-pdf-region"]')?.getAttribute("data-region-pulse"), null);
        await act(async () => { (element.querySelector('[data-testid="paper-pdf-canvas"]') as HTMLElement).click(); });
        assert.equal(element.querySelectorAll('[data-testid="paper-pdf-region"]').length, 0);
    }
    finally {
        await act(async () => root?.unmount());
        env.restore();
    }
});
it("autozooms the primary box to 85% available width and centers horizontally and in the upper third", async () => {
    const env = installDom({ bbox: [0.55, 0.2, 0.95, 0.3] });
    let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
    try {
        const mounted = await mountWorkbench(env, () => ({ pageCount: 2, getPageSize: () => ({ width: 600, height: 800 }), renderPage: () => { } }));
        root = mounted.root;
        await act(async () => { (mounted.element.querySelector('[data-testid="paper-paragraph-pdf-jump-p1"]') as HTMLElement).click(); });
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
        assert.equal(mounted.element.querySelector('[data-testid="paper-pdf-zoom-label"]')?.textContent, "213%");
        assert.equal(mounted.element.querySelector('[data-testid="paper-pdf-fit-width"]')?.textContent, "恢复适合页宽");
        const position = env.scrolls.at(-1)!;
        assert.equal(position.behavior, "smooth");
        assert.ok(Math.abs(position.left! - 658.5) < 1);
        assert.ok(Math.abs(position.top! - 209.333) < 1);
    }
    finally {
        await act(async () => root?.unmount());
        env.restore();
    }
});
it("locates a dual-view body click but guards selections and nested interactive elements", async () => {
    const env = installDom();
    let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
    try {
        const mounted = await mountWorkbench(env, () => ({ pageCount: 2, getPageSize: () => ({ width: 600, height: 800 }), renderPage: () => { } }));
        root = mounted.root;
        const { element } = mounted;
        const body = element.querySelector('[data-paper-original-id="p1"]') as HTMLElement;
        await act(async () => body.click());
        assert.equal(element.querySelectorAll('[data-testid="paper-pdf-region"]').length, 2);
        const clear = async () => { await act(async () => { (element.querySelector('[data-testid="paper-pdf-canvas"]') as HTMLElement).click(); }); };
        await clear();
        Object.assign(env.dom.window, { getSelection: () => ({ isCollapsed: false, toString: () => "selected phrase" }) });
        await act(async () => body.click());
        assert.equal(element.querySelectorAll('[data-testid="paper-pdf-region"]').length, 0);
        Object.assign(env.dom.window, { getSelection: () => null });
        for (const tag of ["a", "button", "input", "select", "textarea"]) {
            const control = env.dom.document.createElement(tag);
            body.append(control);
            await act(async () => control.click());
            assert.equal(element.querySelectorAll('[data-testid="paper-pdf-region"]').length, 0, tag);
        }
    }
    finally {
        await act(async () => root?.unmount());
        env.restore();
    }
});
it("retains ordinary structured reading and locates only via Alt, badge or hover affordance on wide and narrow screens", async () => {
    for (const innerWidth of [1280, 800]) {
        for (const entry of ["alt", "badge", "hover"]) {
            const env = installDom({ innerWidth });
            let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
            try {
                const mounted = await mountWorkbench(env, () => ({ pageCount: 2, getPageSize: () => ({ width: 600, height: 800 }), renderPage: () => { } }), false);
                root = mounted.root;
                const { element } = mounted;
                const body = element.querySelector('[data-paper-original-id="p1"]') as HTMLElement;
                await act(async () => body.click());
                assert.equal(element.querySelector('[data-testid="paper-pdf-reader"]'), null);
                await act(async () => {
                    if (entry === "alt") {
                        const event = new env.dom.window.Event("click", { bubbles: true });
                        Object.assign(event, { altKey: true });
                        body.dispatchEvent(event);
                    }
                    else
                        (element.querySelector(`[data-testid="paper-paragraph-${entry === "badge" ? "pdf-jump" : "hover-locate"}-p1"]`) as HTMLElement).click();
                });
                assert.equal(Boolean(element.querySelector('[data-testid="paper-dual-view"]')), innerWidth >= 960);
                assert.equal(element.querySelectorAll('[data-testid="paper-pdf-region"]').length, 2);
            }
            finally {
                await act(async () => root?.unmount());
                env.restore();
            }
        }
    }
});
it("persists the autozoom preference, keeps passive sync at the current scale, and restores responsive page width", async () => {
    const env = installDom();
    let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
    try {
        const mounted = await mountWorkbench(env, () => ({ pageCount: 2, getPageSize: () => ({ width: 600, height: 800 }), renderPage: () => { } }));
        root = mounted.root;
        const { element } = mounted;
        const click = async (testid: string) => { await act(async () => { (element.querySelector(`[data-testid="${testid}"]`) as HTMLElement).click(); }); };
        const label = () => element.querySelector('[data-testid="paper-pdf-zoom-label"]')?.textContent;
        assert.equal(element.querySelector('[data-testid="paper-pdf-auto-zoom"]')?.getAttribute("aria-pressed"), "true");
        await click("paper-pdf-auto-zoom");
        await click("paper-paragraph-pdf-jump-p1");
        assert.equal(label(), "100%");
        assert.equal(element.querySelectorAll('[data-testid="paper-pdf-region"]').length, 2);
        await click("paper-view-structured");
        await click("paper-view-dual");
        assert.equal(element.querySelector('[data-testid="paper-pdf-auto-zoom"]')?.getAttribute("aria-pressed"), "false");
        await click("paper-pdf-auto-zoom");
        await click("paper-paragraph-pdf-jump-p1");
        assert.equal(label(), "213%");
        await act(async () => { (element.querySelector('[data-testid="paper-structured-reader"]') as HTMLElement).dispatchEvent(new env.dom.window.Event("scroll")); });
        assert.equal(label(), "213%");
        await click("paper-pdf-fit-width");
        assert.equal(label(), "100%");
        await act(async () => env.resize(948));
        assert.equal(label(), "150%");
    }
    finally {
        await act(async () => root?.unmount());
        env.restore();
    }
});
it("applies height protection, both autozoom limits, and the relative 15% redraw deadband", async () => {
    for (const scenario of [
        { bbox: [0.1, 0.1, 0.15, 0.15], manual: 0, expected: "280%" },
        { bbox: [0.05, 0.1, 0.95, 0.3], manual: 0, expected: "100%" },
        { bbox: [0.1, 0.05, 0.5, 0.95], manual: 5, expected: "104%" },
        { bbox: [0.1, 0.1, 0.78, 0.2], manual: 1, expected: "120%" },
    ]) {
        const env = installDom({ bbox: scenario.bbox });
        let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
        try {
            const mounted = await mountWorkbench(env, () => ({ pageCount: 2, getPageSize: () => ({ width: 600, height: 800 }), renderPage: () => { } }));
            root = mounted.root;
            for (let i = 0; i < scenario.manual; i++)
                await act(async () => { (mounted.element.querySelector('[data-testid="paper-pdf-zoom-in"]') as HTMLElement).click(); });
            await act(async () => { (mounted.element.querySelector('[data-testid="paper-paragraph-pdf-jump-p1"]') as HTMLElement).click(); });
            assert.equal(mounted.element.querySelector('[data-testid="paper-pdf-zoom-label"]')?.textContent, scenario.expected);
        }
        finally {
            await act(async () => root?.unmount());
            env.restore();
        }
    }
});
it("preserves honest legacy text matching and page fallback without drawing regions", async () => {
    for (const matched of [true, false]) {
        const env = installDom({ regions: false });
        let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
        try {
            const mounted = await mountWorkbench(env, () => ({ pageCount: 2, getPageSize: () => ({ width: 600, height: 800 }), renderPage: (_page, { textLayer }) => { textLayer.innerHTML = `<span>${matched ? "Exact region passage" : "Unrelated page words"}</span>`; } }));
            root = mounted.root;
            await act(async () => { (mounted.element.querySelector('[data-testid="paper-paragraph-pdf-jump-p1"]') as HTMLElement).click(); });
            assert.equal(mounted.element.querySelectorAll('[data-testid="paper-pdf-region"]').length, 0);
            assert.equal(Boolean(mounted.element.querySelector('[data-paper-pdf-highlight="true"]')), matched);
            assert.equal(Boolean(mounted.element.querySelector('[data-testid="paper-pdf-page-fallback-notice"]')), !matched);
            assert.equal(mounted.element.querySelector('[data-testid="paper-pdf-zoom-label"]')?.textContent, "100%");
        }
        finally {
            await act(async () => root?.unmount());
            env.restore();
        }
    }
});
it("keeps no-PDF archives readable without dead locate controls", async () => {
    const env = installDom({ hasPdf: false });
    let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
    try {
        const mounted = await mountWorkbench(env, () => { throw new Error("Must not load a missing PDF"); }, false);
        root = mounted.root;
        assert.equal(mounted.element.querySelector('[data-testid="paper-paragraph-pdf-jump-p1"]'), null);
        assert.equal(mounted.element.querySelector('[data-testid="paper-paragraph-hover-locate-p1"]'), null);
        assert.equal(mounted.element.querySelector('[data-testid="paper-view-pdf"]'), null);
        assert.ok(mounted.element.textContent?.includes("Exact region passage"));
    }
    finally {
        await act(async () => root?.unmount());
        env.restore();
    }
});
it("does not revive cleared regions when the autozoom preference changes", async () => {
    const env = installDom();
    let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
    try {
        const mounted = await mountWorkbench(env, () => ({ pageCount: 2, getPageSize: () => ({ width: 600, height: 800 }), renderPage: () => { } }));
        root = mounted.root;
        const click = async (id: string) => { await act(async () => { (mounted.element.querySelector(`[data-testid="${id}"]`) as HTMLElement).click(); }); };
        await click("paper-paragraph-pdf-jump-p1");
        await click("paper-pdf-canvas");
        await click("paper-pdf-auto-zoom");
        assert.equal(mounted.element.querySelectorAll('[data-testid="paper-pdf-region"]').length, 0);
    }
    finally {
        await act(async () => root?.unmount());
        env.restore();
    }
});
it("keeps a newer manual zoom when an older region measurement finishes late", async () => {
    const env = installDom();
    let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
    try {
        let blockMeasurement = false;
        let finishMeasurement: ((size: {
            width: number;
            height: number;
        }) => void) | undefined;
        const mounted = await mountWorkbench(env, () => ({ pageCount: 2, getPageSize: () => blockMeasurement ? new Promise(resolve => { finishMeasurement = resolve; }) : { width: 600, height: 800 }, renderPage: () => { } }));
        root = mounted.root;
        blockMeasurement = true;
        await act(async () => { (mounted.element.querySelector('[data-testid="paper-paragraph-pdf-jump-p1"]') as HTMLElement).click(); });
        await act(async () => { (mounted.element.querySelector('[data-testid="paper-pdf-zoom-in"]') as HTMLElement).click(); });
        await act(async () => finishMeasurement!({ width: 600, height: 800 }));
        assert.equal(mounted.element.querySelector('[data-testid="paper-pdf-zoom-label"]')?.textContent, "120%");
    }
    finally {
        await act(async () => root?.unmount());
        env.restore();
    }
});
it("locates headings, equations, tables, image captions and image-only blocks using their supplied regions", async () => {
    const blocks = [
        { type: "heading", text: "## Heading" },
        { type: "equation", text: "$$E=mc^2$$" },
        { type: "table", text: "|A|B|\n|---|---|\n|1|2|" },
        { type: "caption", text: "![Plot](images/plot.png)\n\nFigure 1. Sample caption." },
        { type: "image", text: "![Image](images/image.png)" },
    ];
    const extraParagraphs = blocks.map((block, i) => ({ id: `p${i + 2}`, index: i + 2, page: 1, sectionId: "s1", sectionTitle: "Introduction", text: block.text, images: [], regions: [{ page: 1, bbox: [0.2, 0.4, 0.6, 0.6], blockType: block.type, blockIndex: i + 3 }] }));
    const env = installDom({ extraParagraphs });
    let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
    try {
        const mounted = await mountWorkbench(env, () => ({ pageCount: 2, getPageSize: () => ({ width: 600, height: 800 }), renderPage: () => { } }));
        root = mounted.root;
        for (let i = 0; i < blocks.length; i++) {
            const body = mounted.element.querySelector(`[data-paper-original-id="p${i + 2}"]`) as HTMLElement;
            await act(async () => body.click());
            assert.equal(mounted.element.querySelectorAll('[data-testid="paper-pdf-region"]').length, 1, blocks[i]!.type);
            assert.equal((mounted.element.querySelector('[data-testid="paper-pdf-region"]') as HTMLElement).style.top, "40%");
        }
    }
    finally {
        await act(async () => root?.unmount());
        env.restore();
    }
});

it("reverse-locates every layout kind on the measured PDF surface with smallest-box precedence and selection safety", async () => {
    const kinds = ["paragraph", "equation", "table", "image"];
    const env = installDom({ extraParagraphs: kinds.map((kind, n) => ({
        id: `p${n + 2}`, index: n + 2, page: 1, text: `${kind} body`, sectionId: "s1", sectionTitle: "Introduction", images: [],
        regions: [{ page: 1, bbox: [.12 + n * .09, .21, .17 + n * .09, .23], blockType: kind, blockIndex: n + 2 }],
    })) });
    let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
    try {
        const mounted = await mountWorkbench(env, () => ({ pageCount: 2, getPageSize: () => ({ width: 600, height: 800 }), renderPage: () => {} }));
        root = mounted.root;
        const surface = mounted.element.querySelector('[data-testid="paper-pdf-surface"]') as HTMLElement;
        const clickAt = async (x: number, y: number) => {
            const rect = surface.getBoundingClientRect();
            const event = new env.dom.window.Event("click", { bubbles: true });
            Object.assign(event, { clientX: rect.left + rect.width * x, clientY: rect.top + rect.height * y });
            await act(async () => surface.dispatchEvent(event));
        };
        for (let n = 0; n < kinds.length; n++) {
            await clickAt(.14 + n * .09, .22);
            assert.equal(mounted.element.querySelector(`[data-paper-paragraph-id="p${n + 2}"]`)?.getAttribute("data-paper-pulse"), "true", kinds[n]);
            assert.equal(mounted.element.querySelectorAll('[data-testid="paper-pdf-region"]').length, 1);
        }
        Object.assign(env.dom.window, { getSelection: () => ({ isCollapsed: false, toString: () => "selection" }) });
        await clickAt(.14, .22);
        assert.equal(mounted.element.querySelector('[data-paper-paragraph-id="p5"]')?.getAttribute("data-paper-pulse"), "true");
        assert.equal(mounted.element.querySelectorAll('[data-testid="paper-pdf-region"]').length, 1);
    } finally { await act(async () => root?.unmount()); env.restore(); }
});
it("standalone coordinate clicks show a locator pill and double clicks switch to the structured paragraph", async () => {
    const env = installDom();
    let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
    try {
        const mounted = await mountWorkbench(env, () => ({ pageCount: 2, getPageSize: () => ({ width: 600, height: 800 }), renderPage: () => {} }), false);
        root = mounted.root;
        await act(async () => (mounted.element.querySelector('[data-testid="paper-view-pdf"]') as HTMLElement).click());
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
        const surface = mounted.element.querySelector('[data-testid="paper-pdf-surface"]') as HTMLElement;
        const rect = surface.getBoundingClientRect();
        const click = async (type: string) => {
            const event = new env.dom.window.Event(type, { bubbles: true });
            Object.assign(event, { clientX: rect.left + rect.width * .25, clientY: rect.top + rect.height * .25 });
            await act(async () => surface.dispatchEvent(event));
        };
        await click("click");
        assert.ok(mounted.element.querySelector('[data-testid="paper-pdf-reverse-locate-pill"]'));
        assert.ok(mounted.element.querySelector('[data-testid="paper-pdf-reader"]'));
        assert.equal(mounted.element.querySelector('[data-testid="paper-structured-reader"]'), null);
        await click("dblclick");
        assert.ok(mounted.element.querySelector('[data-testid="paper-structured-reader"]'));
        assert.equal(mounted.element.querySelector('[data-paper-paragraph-id="p1"]')?.getAttribute("data-paper-pulse"), "true");
    } finally { await act(async () => root?.unmount()); env.restore(); }
});

it("right-hand paragraph and figure anchors and figure-stage PDF action retain exact regions", async () => {
    const env = installDom({ figures: [{ page: 1, items: [{ id: "fig1", path: "images/fig1.png", assetUrl: "/fig1", caption: "Fig. 1 Example", primaryKey: "fig:1", keys: ["fig:1"], page: 1, status: "verified", regions: [{ page: 1, bbox: [.55, .4, .95, .6], blockType: "image", blockIndex: 3 }] }] }] });
    let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
    try {
        const mounted = await mountWorkbench(env, () => ({ pageCount: 2, getPageSize: () => ({ width: 600, height: 800 }), renderPage: () => {} }));
        root = mounted.root;
        const click = async (selector: string) => { const target = mounted.element.querySelector(selector) as HTMLElement; assert.ok(target, selector); await act(async () => target.click()); };
        await click('[data-anchor-kind="paragraph"]');
        assert.equal(mounted.element.querySelectorAll('[data-testid="paper-pdf-region"]').length, 2);
        await click('[data-anchor-kind="figure"]');
        assert.ok(Math.abs(parseFloat((mounted.element.querySelector('[data-testid="paper-pdf-region"]') as HTMLElement)?.style.left) - 55) < .001);
        await click('[data-testid="paper-figure-view-pdf-page"]');
        assert.equal(mounted.element.querySelectorAll('[data-testid="paper-pdf-region"]').length, 1);
        assert.equal(mounted.element.querySelector('[data-testid="paper-figure-view-pdf-page"]'), null);
    } finally { await act(async () => root?.unmount()); env.restore(); }
});

it("upgrades a legacy archive with progress and refreshes regions in place without losing reading state", async () => {
    const options = { regions: false, canUpgrade: true };
    const env = installDom(options);
    let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
    const originalFetch = globalThis.fetch;
    let posts = 0;
    let polls = 0;
    globalThis.fetch = async (input, init) => {
        if (String(input).endsWith("/paper/layout")) {
            if (init?.method === "POST") { posts++; return Response.json({ status: "running", progress: { label: "Parsing layout", percent: 25 } }); }
            polls++;
            options.regions = true;
            return Response.json({ status: "ready" });
        }
        return originalFetch(input, init);
    };
    try {
        const mounted = await mountWorkbench(env, () => ({ pageCount: 2, getPageSize: () => ({ width: 600, height: 800 }), renderPage: () => {} }));
        root = mounted.root;
        const reader = mounted.element.querySelector('[data-testid="paper-pdf-reader"]');
        const paragraph = mounted.element.querySelector('[data-paper-paragraph-id="p1"]');
        const button = mounted.element.querySelector('[data-testid="paper-layout-upgrade"]') as HTMLButtonElement;
        assert.ok(button);
        await act(async () => button.click());
        assert.equal(button.disabled, true);
        assert.match(mounted.element.textContent ?? "", /Parsing layout/);
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 1100)); });
        assert.equal(posts, 1);
        assert.equal(polls, 1);
        assert.equal(mounted.element.querySelector('[data-testid="paper-layout-upgrade"]'), null);
        assert.equal(mounted.element.querySelector('[data-testid="paper-pdf-reader"]'), reader);
        assert.equal(mounted.element.querySelector('[data-paper-paragraph-id="p1"]'), paragraph);
        await act(async () => (mounted.element.querySelector('[data-anchor-kind="paragraph"]') as HTMLElement).click());
        assert.equal(mounted.element.querySelectorAll('[data-testid="paper-pdf-region"]').length, 2);
    } finally { await act(async () => root?.unmount()); env.restore(); }
});

it("shows upgrade failures and permits retry without clearing the legacy document", async () => {
    const env = installDom({ regions: false, canUpgrade: true });
    let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
    const originalFetch = globalThis.fetch;
    let posts = 0;
    globalThis.fetch = async (input, init) => {
        if (String(input).endsWith("/paper/layout")) { posts++; return Response.json({ error: "Synthetic upgrade failure" }, { status: 500 }); }
        return originalFetch(input, init);
    };
    try {
        const mounted = await mountWorkbench(env, () => ({ pageCount: 2, getPageSize: () => ({ width: 600, height: 800 }), renderPage: () => {} }));
        root = mounted.root;
        const paragraph = mounted.element.querySelector('[data-paper-paragraph-id="p1"]');
        const button = mounted.element.querySelector('[data-testid="paper-layout-upgrade"]') as HTMLButtonElement;
        await act(async () => button.click());
        assert.match(mounted.element.querySelector('[role="alert"]')?.textContent ?? "", /Synthetic upgrade failure/);
        assert.equal(button.disabled, false);
        assert.equal(mounted.element.querySelector('[data-paper-paragraph-id="p1"]'), paragraph);
        await act(async () => button.click());
        assert.equal(posts, 2);
    } finally { await act(async () => root?.unmount()); env.restore(); }
});

it("ignores a stale upgrade response after the same session changes its bound paper", async () => {
    const env = installDom({ regions: false, canUpgrade: true });
    let root: Awaited<ReturnType<typeof mountWorkbench>>["root"] | undefined;
    const originalFetch = globalThis.fetch;
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    globalThis.fetch = async (input, init) => {
        if (String(input).endsWith("/paper/layout")) {
            await gate;
            return Response.json({ error: "Stale paper error" }, { status: 409 });
        }
        return originalFetch(input, init);
    };
    try {
        const loader = () => ({ pageCount: 2, getPageSize: () => ({ width: 600, height: 800 }), renderPage: () => {} });
        const mounted = await mountWorkbench(env, loader);
        root = mounted.root;
        await act(async () => (mounted.element.querySelector('[data-testid="paper-layout-upgrade"]') as HTMLElement).click());
        const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
        await act(async () => root!.render(<PaperWorkbench chatId="windowed-paper" paperState={{
            source: { kind: "mineru-cache", cacheKey: `${"b".repeat(64)}_standard`, label: "new.pdf" },
            status: "ready", artifacts: { markdownPath: "/test/new.md", pdfPath: "/test/new.pdf" },
        }} messages={[]} pdfLoader={loader}><div>New discussion</div></PaperWorkbench>));
        await act(async () => { finish(); await gate; });
        assert.equal(mounted.element.textContent?.includes("Stale paper error"), false);
        assert.equal((mounted.element.querySelector('[data-testid="paper-layout-upgrade"]') as HTMLButtonElement).disabled, false);
    } finally { finish?.(); await act(async () => root?.unmount()); env.restore(); }
});

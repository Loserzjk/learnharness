/**
 * Frontend seam tests for PaperFigureStage, 「全部图表」 catalog, and right-pane figure chips (Ticket 02).
 */

import React from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import type { LhViewMessage } from "../src/core/view.ts";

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
		localStorage: globalThis.localStorage,
		ResizeObserver: globalThis.ResizeObserver,
		MutationObserver: globalThis.MutationObserver,
		requestAnimationFrame: globalThis.requestAnimationFrame,
		cancelAnimationFrame: globalThis.cancelAnimationFrame,
		fetch: globalThis.fetch,
		getComputedStyle: globalThis.getComputedStyle,
	};

	class MockResizeObserver {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	class MockMutationObserver {
		observe() {}
		disconnect() {}
		takeRecords() { return []; }
	}

	let focused: HTMLElement = dom.document.body;
	Object.defineProperty(dom.document, "activeElement", { configurable: true, get: () => focused });
	const proto = dom.HTMLElement.prototype as unknown as {
		getAnimations?: () => unknown[];
		focus: () => void;
		blur: () => void;
	};
	proto.getAnimations = () => [];
	proto.focus = function (this: HTMLElement) { focused = this; };
	proto.blur = function () { focused = dom.document.body; };
	const mockLocation = { hash: "", pathname: "/c/test", search: "", href: "http://localhost/c/test" };
	(globalThis as Record<string, unknown>).location = mockLocation;
	Object.assign(dom.window, {
		location: mockLocation,
		innerWidth: opts?.innerWidth ?? 1280,
		localStorage: localStorageMock,
		ResizeObserver: MockResizeObserver,
		MutationObserver: MockMutationObserver,
		requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(cb, 0),
		cancelAnimationFrame: (id: number) => clearTimeout(id),
	});

	Object.assign(globalThis, {
		window: dom.window,
		document: dom.document,
		Node: dom.Node,
		Element: dom.Element,
		HTMLElement: dom.HTMLElement,
		localStorage: localStorageMock,
		ResizeObserver: MockResizeObserver,
		MutationObserver: MockMutationObserver,
		requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(cb, 0),
		cancelAnimationFrame: (id: number) => clearTimeout(id),
		getComputedStyle: () => ({ userSelect: "text", display: "block", visibility: "visible" }),
	});

	return {
		dom,
		storageMap,
		restore: () => Object.assign(globalThis, prev),
	};
}

const SNAP_1A = "a".repeat(64);
const SNAP_1B = "b".repeat(64);
const SNAP_2 = "c".repeat(64);
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const SAMPLE_DOC_WITH_FIGURES = {
	title: "Figure Workbench Paper",
	pageCount: 2,
	hasPdf: true,
	bilingual: true,
	sections: [
		{ id: "sec-1", title: "1 Introduction", depth: 2, pageStart: 1, pageEnd: 2, paragraphStart: 1, paragraphEnd: 3, images: [] },
	],
	paragraphs: [
		{ index: 1, id: "p1", page: 1, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "## 1 Introduction", images: [] },
		{ index: 2, id: "p2", page: 1, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "First paragraph.", images: [] },
		{ index: 3, id: "p3", page: 2, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "Second paragraph.", images: [] },
	],
	figures: [
		{
			page: 1,
			items: [
				{
					id: "fig-1",
					page: 1,
					path: "images/fig1a.png",
					assetUrl: "/api/chats/chat-fig/paper/asset?kind=image&path=images%2Ffig1a.png",
					caption: "Fig. 1a: Synthesis schematic.",
					label: "Fig. 1a",
					paragraphId: "p2",
				},
				{
					id: "fig-2",
					page: 1,
					path: "images/fig1b.png",
					assetUrl: "/api/chats/chat-fig/paper/asset?kind=image&path=images%2Ffig1b.png",
					caption: "Fig. 1b: TEM characterization.",
					label: "Fig. 1b",
					paragraphId: "p2",
				},
			],
		},
		{
			page: 2,
			items: [
				{
					id: "fig-3",
					page: 2,
					path: "images/fig2.png",
					assetUrl: "/api/chats/chat-fig/paper/asset?kind=image&path=images%2Ffig2.png",
					caption: "Fig. 2: Optical spectrum.",
					label: "Fig. 2",
					paragraphId: "p3",
				},
			],
		},
	],
	translations: {},
};

function makeShowImageMsg(
	id: string,
	images: Array<{ snapshotId: string; path: string; caption?: string }>,
): LhViewMessage {
	return {
		id,
		role: "assistant",
		parts: [
			...images.map((img, i) => ({
				type: "tool-show_image" as const,
				toolCallId: `${id}-img-${i}`,
				state: "output-available" as const,
				input: { path: img.path, caption: img.caption },
				output: {
					path: img.path,
					...(img.caption ? { caption: img.caption } : {}),
					mimeType: "image/png" as const,
					snapshotId: img.snapshotId,
					width: 400,
					height: 300,
				},
			})),
			{ type: "text" as const, text: "精读拆解：观察图像趋势。" },
		],
	};
}

function installFetchMock() {
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.includes("/paper/document")) {
			return new Response(JSON.stringify(SAMPLE_DOC_WITH_FIGURES), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}
		if (url.includes("/images/")) {
			return new Response(
				JSON.stringify({ data: PNG_B64, mimeType: "image/png", width: 400, height: 300 }),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}
		return new Response("{}", { status: 404 });
	}) as typeof fetch;
}

async function flush() {
	await act(async () => {
		await new Promise((r) => setTimeout(r, 20));
	});
}

describe("PaperFigureStage, Figure Catalog, and Right-Pane Figure Chips (Ticket 02)", () => {
	it("mounts PaperFigureStage as a workbench-scoped floating window with drag, 8-edge resize persistence, maximize/restore, collapse/reopen, and zoom/pan", async () => {
		const env = installDom({ innerWidth: 1280 });
		installFetchMock();
		const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
		const rootEl = env.dom.document.getElementById("root")!;
		const root = createRoot(rootEl);

		const messages: LhViewMessage[] = [
			makeShowImageMsg("a1", [{ snapshotId: SNAP_1A, path: "images/fig1a.png", caption: "Fig. 1a: Synthesis" }]),
		];

		await act(async () => {
			root.render(
				<PaperWorkbench
					chatId="chat-fig"
					paperState={{
						source: { kind: "mineru-cache", cacheKey: "x".repeat(64) + "_standard", label: "paper" },
						status: "ready",
						artifacts: { markdownPath: "/tmp/md.md", pageCount: 2 },
					}}
					messages={messages}
				>
					<div data-testid="right-chat-stub">Right Chat</div>
				</PaperWorkbench>,
			);
		});
		await flush();

		const workbench = rootEl.querySelector('[data-testid="paper-workbench"]') as HTMLElement;
		const leftPane = rootEl.querySelector('[data-testid="paper-workbench-left"]') as HTMLElement;
		const stage = rootEl.querySelector('[data-testid="paper-figure-stage"]') as HTMLElement | null;
		assert.ok(stage, "Figure stage should render when show_image is present");
		assert.ok(workbench.contains(stage), "Figure stage should mount inside paper-workbench");
		assert.equal(leftPane.contains(stage), false, "Figure stage must NOT be pinned inside paper-workbench-left");
		assert.equal(rootEl.querySelector('[data-testid="paper-figure-stage-resizer"]'), null, "Old top-pinned stage resizer must be removed");
		assert.ok(rootEl.querySelector('[data-testid="paper-structured-reader"]'), "Reader must occupy full height alongside floating stage");

		// Mock workbench bounds for deterministic drag & resize
		workbench.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800, x: 0, y: 0, toJSON: () => ({}) });

		// Zoom in, zoom out, reset
		const zoomLabel = rootEl.querySelector('[data-testid="paper-figure-zoom-label"]')!;
		const initialZoom = zoomLabel.textContent;
		await act(async () => {
			(rootEl.querySelector('[data-testid="paper-figure-zoom-in"]') as HTMLButtonElement).click();
		});
		assert.notEqual(zoomLabel.textContent, initialZoom, "Zoom label should update on zoom in");

		await act(async () => {
			(rootEl.querySelector('[data-testid="paper-figure-zoom-reset"]') as HTMLButtonElement).click();
		});
		assert.equal(zoomLabel.textContent, initialZoom, "Zoom reset should restore initial fit zoom");

		// Wheel zoom
		const viewport = rootEl.querySelector('[data-testid="paper-figure-viewport"]') as HTMLElement;
		await act(async () => {
			const wheelEvt = new env.dom.window.Event("wheel", { bubbles: true, cancelable: true });
			Object.assign(wheelEvt, { deltaY: -120, clientX: 100, clientY: 100 });
			viewport.dispatchEvent(wheelEvt);
		});
		assert.notEqual(zoomLabel.textContent, initialZoom, "Wheel up should zoom in");

		// Drag header across pane divider & persist to localStorage
		const header = rootEl.querySelector('[data-testid="paper-figure-stage-header"]') as HTMLElement;
		assert.ok(header, "Floating stage should expose draggable header");
		const startLeft = Number.parseFloat(stage.style.left);
		const startTop = Number.parseFloat(stage.style.top);
		await act(async () => {
			const downEvt = new env.dom.window.Event("pointerdown", { bubbles: true });
			Object.assign(downEvt, { button: 0, clientX: startLeft + 20, clientY: startTop + 10, pointerId: 1 });
			header.dispatchEvent(downEvt);
			const moveEvt = new env.dom.window.Event("pointermove", { bubbles: true });
			Object.assign(moveEvt, { clientX: startLeft - 180, clientY: startTop + 40, pointerId: 1 });
			header.dispatchEvent(moveEvt);
			const upEvt = new env.dom.window.Event("pointerup", { bubbles: true });
			Object.assign(upEvt, { pointerId: 1 });
			header.dispatchEvent(upEvt);
		});
		const afterDragLeft = Number.parseFloat(stage.style.left);
		assert.notEqual(afterDragLeft, startLeft, "Dragging header should move floating stage horizontally");
		const savedBoundsRaw = env.storageMap.get("lh-paper-figure-stage-bounds");
		assert.ok(savedBoundsRaw, "Stage bounds should persist to localStorage after drag");

		// 8-edge resize handles must exist; test se and nw resize
		for (const edge of ["n", "ne", "e", "se", "s", "sw", "w", "nw"]) {
			assert.ok(
				rootEl.querySelector(`[data-testid="paper-figure-resize-${edge}"]`),
				`Missing ${edge} resize handle`,
			);
		}
		const seHandle = rootEl.querySelector('[data-testid="paper-figure-resize-se"]') as HTMLElement;
		const beforeWidth = Number.parseFloat(stage.style.width);
		const beforeHeight = Number.parseFloat(stage.style.height);
		await act(async () => {
			const downEvt = new env.dom.window.Event("pointerdown", { bubbles: true });
			Object.assign(downEvt, { button: 0, clientX: 500, clientY: 400, pointerId: 2 });
			seHandle.dispatchEvent(downEvt);
			const moveEvt = new env.dom.window.Event("pointermove", { bubbles: true });
			Object.assign(moveEvt, { clientX: 620, clientY: 480, pointerId: 2 });
			seHandle.dispatchEvent(moveEvt);
			const upEvt = new env.dom.window.Event("pointerup", { bubbles: true });
			Object.assign(upEvt, { pointerId: 2 });
			seHandle.dispatchEvent(upEvt);
		});
		assert.equal(Number.parseFloat(stage.style.width), beforeWidth + 120, "SE resize should widen floating stage");
		assert.equal(Number.parseFloat(stage.style.height), beforeHeight + 80, "SE resize should heighten floating stage");

		// Maximize to workbench interior & restore (reader stays mounted)
		const expandBtn = rootEl.querySelector('[data-testid="paper-figure-expand-toggle"]') as HTMLButtonElement;
		await act(async () => {
			expandBtn.click();
		});
		assert.equal(stage.getAttribute("data-maximized"), "true");
		assert.ok(rootEl.querySelector('[data-testid="paper-structured-reader"]'), "Reader should stay mounted while floating stage is maximized");

		await act(async () => {
			(rootEl.querySelector('[data-testid="paper-figure-expand-toggle"]') as HTMLButtonElement).click();
		});
		assert.equal(stage.getAttribute("data-maximized"), "false");
		assert.equal(Number.parseFloat(stage.style.width), beforeWidth + 120, "Restore should return to pre-maximize width");

		// Collapse & restore
		await act(async () => {
			(rootEl.querySelector('[data-testid="paper-figure-collapse-toggle"]') as HTMLButtonElement).click();
		});
		assert.equal(rootEl.querySelector('[data-testid="paper-figure-stage"]'), null, "Stage should collapse");
		const reopenBtn = rootEl.querySelector('[data-testid="paper-figure-reopen-button"]') as HTMLButtonElement;
		assert.ok(reopenBtn, "Reopen button should appear when stage is collapsed");
		await act(async () => {
			reopenBtn.click();
		});
		assert.ok(rootEl.querySelector('[data-testid="paper-figure-stage"]'), "Stage should reopen");

		await act(async () => root.unmount());
		env.restore();
	});

	it("supports multi-subfigure strip switching, lock-figure anti-steal queueing, and 「全部图表」 catalog pinning", async () => {
		const env = installDom({ innerWidth: 1280 });
		installFetchMock();
		const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
		const rootEl = env.dom.document.getElementById("root")!;
		const root = createRoot(rootEl);

		const turn1: LhViewMessage[] = [
			makeShowImageMsg("a1", [
				{ snapshotId: SNAP_1A, path: "images/fig1a.png", caption: "Fig. 1a: Synthesis" },
				{ snapshotId: SNAP_1B, path: "images/fig1b.png", caption: "Fig. 1b: TEM" },
			]),
		];

		await act(async () => {
			root.render(
				<PaperWorkbench
					chatId="chat-fig"
					paperState={{
						source: { kind: "mineru-cache", cacheKey: "x".repeat(64) + "_standard", label: "paper" },
						status: "ready",
						artifacts: { markdownPath: "/tmp/md.md", pageCount: 2 },
					}}
					messages={turn1}
				>
					<div>Right</div>
				</PaperWorkbench>,
			);
		});
		await flush();

		const stripItems = rootEl.querySelectorAll('[data-testid="paper-figure-strip-item"]');
		assert.equal(stripItems.length, 2, "Multi-subfigure turn should render bottom thumbnail switcher strip");
		assert.match(rootEl.querySelector('[data-testid="paper-figure-stage-caption"]')?.textContent ?? "", /Fig\. 1a/);

		// Switch to second subfigure
		await act(async () => {
			(stripItems[1] as HTMLButtonElement).click();
		});
		assert.match(rootEl.querySelector('[data-testid="paper-figure-stage-caption"]')?.textContent ?? "", /Fig\. 1b/);

		// Lock figure before new turn arrives
		await act(async () => {
			(rootEl.querySelector('[data-testid="paper-figure-lock-toggle"]') as HTMLButtonElement).click();
		});
		assert.equal(rootEl.querySelector('[data-testid="paper-figure-lock-toggle"]')?.getAttribute("aria-pressed"), "true");

		const turn2: LhViewMessage[] = [
			...turn1,
			makeShowImageMsg("a2", [{ snapshotId: SNAP_2, path: "images/fig2.png", caption: "Fig. 2: Spectrum" }]),
		];
		await act(async () => {
			root.render(
				<PaperWorkbench
					chatId="chat-fig"
					paperState={{
						source: { kind: "mineru-cache", cacheKey: "x".repeat(64) + "_standard", label: "paper" },
						status: "ready",
						artifacts: { markdownPath: "/tmp/md.md", pageCount: 2 },
					}}
					messages={turn2}
				>
					<div>Right</div>
				</PaperWorkbench>,
			);
		});
		await flush();

		// Active figure must NOT be stolen while locked, and new figure should be queued in strip with notice
		assert.match(rootEl.querySelector('[data-testid="paper-figure-stage-caption"]')?.textContent ?? "", /Fig\. 1b/);
		assert.equal(rootEl.querySelectorAll('[data-testid="paper-figure-strip-item"]').length, 3);
		assert.ok(rootEl.querySelector('[data-testid="paper-figure-queued-notice"]'), "Should show lightweight queued notice");

		// Open 「全部图表」 catalog and pin Fig. 2
		await act(async () => {
			(rootEl.querySelector('[data-testid="paper-all-figures-button"]') as HTMLButtonElement).click();
		});
		const catalog = rootEl.querySelector('[data-testid="paper-all-figures-catalog"]');
		assert.ok(catalog, "All-figures catalog should open");
		const pageGroups = catalog.querySelectorAll('[data-testid="paper-catalog-page-group"]');
		assert.equal(pageGroups.length, 2, "Catalog should group figures by page");
		const catalogItems = catalog.querySelectorAll('[data-testid="paper-catalog-figure-item"]');
		assert.equal(catalogItems.length, 3);

		await act(async () => {
			(catalogItems[2] as HTMLButtonElement).click();
		});
		assert.equal(rootEl.querySelector('[data-testid="paper-all-figures-catalog"]'), null, "Catalog should close after pinning");
		assert.match(rootEl.querySelector('[data-testid="paper-figure-stage-caption"]')?.textContent ?? "", /Fig\. 2: Optical spectrum/);

		await act(async () => root.unmount());
		env.restore();
	});

	it("renders right-pane show_image as compact clickable figure chips inside PaperWorkbench, preserves ImageCard outside, and opens floating stage over active 精读 tab on narrow viewport", async () => {
		const env = installDom({ innerWidth: 720 });
		installFetchMock();
		const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
		const { ImageCard } = await import("../components/artifacts/image-card.tsx");
		const rootEl = env.dom.document.getElementById("root")!;
		const root = createRoot(rootEl);

		const msg = makeShowImageMsg("a-hist", [
			{ snapshotId: SNAP_1A, path: "images/fig1a.png", caption: "Fig. 1a: Historical snapshot" },
		]);
		const part = msg.parts[0] as unknown as import("../src/core/index.ts").ArtifactPartProps["part"];

		// 1. Inside PaperWorkbench (narrow < 960px): compact chip, no "Image" label, no inline image-card
		await act(async () => {
			root.render(
				<PaperWorkbench
					chatId="chat-fig"
					paperState={{
						source: { kind: "mineru-cache", cacheKey: "x".repeat(64) + "_standard", label: "paper" },
						status: "ready",
						artifacts: { markdownPath: "/tmp/md.md", pageCount: 2 },
					}}
					messages={[msg]}
				>
					<ImageCard part={part} />
				</PaperWorkbench>,
			);
		});
		await flush();

		assert.equal(rootEl.querySelector('[data-testid="image-card"]'), null, "Should not render half-screen image-card inside PaperWorkbench");
		const chip = rootEl.querySelector('[data-testid="paper-figure-chip"]') as HTMLButtonElement | null;
		assert.ok(chip, "Should render compact figure reference chip");
		assert.match(chip.textContent ?? "", /Fig\. 1a: Historical snapshot/);
		assert.ok(!/\bImage\b/.test(chip.textContent ?? ""), "Should not contain mechanical English 'Image' label");
		assert.equal(chip.getAttribute("data-pinned"), "true", "Active figure chip should reflect pinned state");

		// Clicking chip on narrow viewport opens floating figure stage over active 精读 tab WITHOUT switching to 论文 tab
		const paperTab = rootEl.querySelector('[data-testid="paper-narrow-tabs"] [data-tab="paper"]') as HTMLButtonElement;
		const chatTab = rootEl.querySelector('[data-testid="paper-narrow-tabs"] [data-tab="chat"]') as HTMLButtonElement;
		assert.equal(paperTab.getAttribute("aria-selected"), "false");
		assert.equal(chatTab.getAttribute("aria-selected"), "true");

		// Collapse first so we verify clicking chip opens the floating stage in-place
		await act(async () => {
			(rootEl.querySelector('[data-testid="paper-figure-collapse-toggle"]') as HTMLButtonElement).click();
		});
		assert.equal(rootEl.querySelector('[data-testid="paper-figure-stage"]'), null);

		await act(async () => {
			chip.click();
		});
		assert.equal(paperTab.getAttribute("aria-selected"), "false", "Clicking chip on narrow viewport must NOT switch away from 精读 tab");
		assert.equal(chatTab.getAttribute("aria-selected"), "true", "Active 精读 tab must remain selected");
		assert.ok(rootEl.querySelector('[data-testid="paper-figure-stage"]'), "Floating figure stage should open over active 精读 tab");

		// 2. Outside PaperWorkbench (Teach/Practice): keeps standard ImageCard
		const { ChatActionsContext } = await import("../components/chat.tsx");
		await act(async () => {
			root.render(
				<ChatActionsContext.Provider value={{ chatId: "chat-teach" } as never}>
					<ImageCard part={part} />
				</ChatActionsContext.Provider>,
			);
		});
		await flush();
		assert.ok(rootEl.querySelector('[data-testid="image-card"]'), "Outside PaperWorkbench, ImageCard should render normally");

		await act(async () => root.unmount());
		env.restore();
	});

	it("follows non-intrusive smart auto-open/badge rules and auto-collapses on 「查看原版 PDF 第 N 页」", async () => {
		const env = installDom({ innerWidth: 1280 });
		installFetchMock();
		const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
		const rootEl = env.dom.document.getElementById("root")!;
		const root = createRoot(rootEl);

		const turn1: LhViewMessage[] = [
			makeShowImageMsg("a1", [{ snapshotId: SNAP_1A, path: "images/fig1a.png", caption: "Fig. 1a: Synthesis" }]),
		];

		await act(async () => {
			root.render(
				<PaperWorkbench
					chatId="chat-fig"
					paperState={{
						source: { kind: "mineru-cache", cacheKey: "x".repeat(64) + "_standard", label: "paper" },
						status: "ready",
						artifacts: { markdownPath: "/tmp/md.md", pageCount: 2 },
					}}
					messages={turn1}
				>
					<div>Right</div>
				</PaperWorkbench>,
			);
		});
		await flush();

		// 1. First show_image auto-opens once
		assert.ok(rootEl.querySelector('[data-testid="paper-figure-stage"]'), "First show_image should auto-open stage once");

		// 2. When open & unlocked, new turn auto-switches figure
		const turn2: LhViewMessage[] = [
			...turn1,
			makeShowImageMsg("a2", [{ snapshotId: SNAP_1B, path: "images/fig1b.png", caption: "Fig. 1b: TEM" }]),
		];
		await act(async () => {
			root.render(
				<PaperWorkbench
					chatId="chat-fig"
					paperState={{
						source: { kind: "mineru-cache", cacheKey: "x".repeat(64) + "_standard", label: "paper" },
						status: "ready",
						artifacts: { markdownPath: "/tmp/md.md", pageCount: 2 },
					}}
					messages={turn2}
				>
					<div>Right</div>
				</PaperWorkbench>,
			);
		});
		await flush();
		assert.match(rootEl.querySelector('[data-testid="paper-figure-stage-caption"]')?.textContent ?? "", /Fig\. 1b/);

		// 3. User collapses stage -> new turn does NOT pop open, instead lights unread badge on toolbar button
		await act(async () => {
			(rootEl.querySelector('[data-testid="paper-figure-collapse-toggle"]') as HTMLButtonElement).click();
		});
		assert.equal(rootEl.querySelector('[data-testid="paper-figure-stage"]'), null);
		assert.equal(rootEl.querySelector('[data-testid="paper-figure-unread-badge"]'), null);

		const turn3: LhViewMessage[] = [
			...turn2,
			makeShowImageMsg("a3", [{ snapshotId: SNAP_2, path: "images/fig2.png", caption: "Fig. 2: Spectrum" }]),
		];
		await act(async () => {
			root.render(
				<PaperWorkbench
					chatId="chat-fig"
					paperState={{
						source: { kind: "mineru-cache", cacheKey: "x".repeat(64) + "_standard", label: "paper" },
						status: "ready",
						artifacts: { markdownPath: "/tmp/md.md", pageCount: 2 },
					}}
					messages={turn3}
				>
					<div>Right</div>
				</PaperWorkbench>,
			);
		});
		await flush();

		assert.equal(rootEl.querySelector('[data-testid="paper-figure-stage"]'), null, "User-collapsed stage must NOT pop open on new turn");
		const reopenBtn = rootEl.querySelector('[data-testid="paper-figure-reopen-button"]') as HTMLButtonElement;
		assert.ok(reopenBtn, "Toolbar reopen button should be visible");
		assert.ok(rootEl.querySelector('[data-testid="paper-figure-unread-badge"]'), "Unread new-figure badge should appear on toolbar button");

		// 4. Clicking toolbar reopen button opens stage with new figure & clears badge
		await act(async () => {
			reopenBtn.click();
		});
		assert.ok(rootEl.querySelector('[data-testid="paper-figure-stage"]'));
		assert.match(rootEl.querySelector('[data-testid="paper-figure-stage-caption"]')?.textContent ?? "", /Fig\. 2/);
		assert.equal(rootEl.querySelector('[data-testid="paper-figure-unread-badge"]'), null, "Badge should clear after reopening");

		// 5. Clicking 「查看原版 PDF 第 N 页」 switches to PDF view and auto-collapses floating stage
		const viewPdfBtn = rootEl.querySelector('[data-testid="paper-figure-view-pdf-page"]') as HTMLButtonElement;
		assert.ok(viewPdfBtn, "Stage should expose 「查看原版 PDF 第 N 页」 button when hasPdf is true");
		await act(async () => {
			viewPdfBtn.click();
		});
		assert.equal(rootEl.querySelector('[data-testid="paper-figure-stage"]'), null, "Stage should auto-collapse when jumping to PDF page");
		assert.equal(rootEl.querySelector('[data-testid="paper-view-pdf"]')?.getAttribute("aria-pressed"), "true", "View should switch to PDF");

		await act(async () => root.unmount());
		env.restore();
	});

	it("coordinates click-to-front z-order with SideThreadPopover below modals, and scopes Escape to focused PaperFigureStage (edit form first, then stage)", async () => {
		const env = installDom({ innerWidth: 1280 });
		installFetchMock();
		const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
		const { SideThreadPopover } = await import("../components/side-thread.tsx");
		const { InteractionLayersProvider, INTERACTION_LAYER_Z_BASE } = await import("../components/interaction-layers.tsx").then(async (layersMod) => {
			const dialogMod = await import("../components/host-dialog.tsx");
			return { ...layersMod, INTERACTION_LAYER_Z_BASE: dialogMod.INTERACTION_LAYER_Z_BASE };
		});
		const rootEl = env.dom.document.getElementById("root")!;
		const root = createRoot(rootEl);

		const messages: LhViewMessage[] = [
			makeShowImageMsg("a1", [{ snapshotId: SNAP_1A, path: "images/fig1a.png", caption: "Fig. 1a: Synthesis" }]),
		];
		const sideState = {
			threadId: "st-1",
			mode: "popover" as const,
			anchor: { kind: "composer" as const },
			messages: [],
			busy: false,
		};
		let composerEl: HTMLElement | null = null;
		let abortEvents = 0;
		const onAbort = () => {
			abortEvents += 1;
		};
		env.dom.window.addEventListener("lh:kbd-abort-turn", onAbort);

		await act(async () => {
			root.render(
				<InteractionLayersProvider>
					<div className="relative flex h-screen w-screen flex-col">
						<PaperWorkbench
							chatId="chat-fig"
							paperState={{
								source: { kind: "mineru-cache", cacheKey: "x".repeat(64) + "_standard", label: "paper" },
								status: "ready",
								artifacts: { markdownPath: "/tmp/md.md", pageCount: 2 },
							}}
							messages={messages}
						>
							<div data-testid="right-chat-stub">
								<button type="button" data-testid="chat-focus-target">Chat Focus</button>
								<div ref={(el) => { composerEl = el; }} />
							</div>
						</PaperWorkbench>
						<SideThreadPopover
							state={sideState as never}
							chatId="chat-fig"
							draft=""
							readDraft={() => ""}
							dictation={{ active: false, supported: false, toggle: () => {}, cancel: () => {} } as never}
							onDraftChange={() => {}}
							composer={() => composerEl}
							onAsk={async () => true}
							onStop={() => {}}
							onExpand={() => {}}
							onFloat={() => {}}
							onClose={() => {}}
							onCurrentStep={() => {}}
						/>
					</div>
				</InteractionLayersProvider>,
			);
		});
		await flush();

		const stage = rootEl.querySelector('[data-testid="paper-figure-stage"]') as HTMLElement;
		const popover = rootEl.querySelector('[data-testid="side-thread-popover"]') as HTMLElement;
		assert.ok(stage && popover, "Both PaperFigureStage and SideThreadPopover should be open");

		// Both must stay strictly below global modal base z-index (100)
		assert.ok(Number(stage.style.zIndex) < INTERACTION_LAYER_Z_BASE, `stage zIndex (${stage.style.zIndex}) must be < ${INTERACTION_LAYER_Z_BASE}`);
		assert.ok(Number(popover.style.zIndex) < INTERACTION_LAYER_Z_BASE, `popover zIndex (${popover.style.zIndex}) must be < ${INTERACTION_LAYER_Z_BASE}`);

		// Click SideThreadPopover -> popover moves in front of stage
		await act(async () => {
			popover.dispatchEvent(new env.dom.window.Event("pointerdown", { bubbles: true }));
		});
		assert.ok(
			Number(popover.style.zIndex) > Number(stage.style.zIndex),
			`Clicking SideThreadPopover should raise it above stage (popover=${popover.style.zIndex}, stage=${stage.style.zIndex})`,
		);

		// Click PaperFigureStage -> stage moves in front of popover
		await act(async () => {
			stage.dispatchEvent(new env.dom.window.Event("pointerdown", { bubbles: true }));
		});
		assert.ok(
			Number(stage.style.zIndex) > Number(popover.style.zIndex),
			`Clicking PaperFigureStage should raise it above popover (stage=${stage.style.zIndex}, popover=${popover.style.zIndex})`,
		);

		const dispatchEscape = (target: Element) => {
			const evt = new env.dom.window.Event("keydown", { bubbles: true, cancelable: true });
			Object.assign(evt, { key: "Escape" });
			target.dispatchEvent(evt);
		};

		// Escape outside stage (e.g. focused in chat) must NOT close stage
		const chatFocusTarget = rootEl.querySelector('[data-testid="chat-focus-target"]') as HTMLButtonElement;
		chatFocusTarget.focus();
		await act(async () => {
			dispatchEscape(chatFocusTarget);
		});
		assert.ok(rootEl.querySelector('[data-testid="paper-figure-stage"]'), "Escape outside stage must NOT close stage");

		// Open inline edit form inside stage, focus inside stage, press Escape -> closes edit form first, keeps stage open
		const editBtn = rootEl.querySelector('[data-testid="paper-figure-stage-edit-button"]') as HTMLButtonElement;
		await act(async () => {
			editBtn.click();
		});
		assert.ok(rootEl.querySelector('[data-testid="paper-figure-stage-edit-form"]'), "Edit form should open");
		const labelInput = rootEl.querySelector('[data-testid="paper-figure-stage-edit-label"]') as HTMLInputElement;
		labelInput.focus();
		await act(async () => {
			dispatchEscape(labelInput);
		});
		assert.equal(rootEl.querySelector('[data-testid="paper-figure-stage-edit-form"]'), null, "First Escape should close edit form");
		assert.ok(rootEl.querySelector('[data-testid="paper-figure-stage"]'), "Stage should remain open after closing edit form");
		assert.equal(abortEvents, 0, "Escape inside stage must not abort main turn");

		// Press Escape again while focus is inside stage -> collapses stage, leaves SideThreadPopover open
		const zoomInBtn = rootEl.querySelector('[data-testid="paper-figure-zoom-in"]') as HTMLButtonElement;
		zoomInBtn.focus();
		await act(async () => {
			dispatchEscape(zoomInBtn);
		});
		assert.equal(rootEl.querySelector('[data-testid="paper-figure-stage"]'), null, "Second Escape inside stage should collapse stage");
		assert.ok(rootEl.querySelector('[data-testid="side-thread-popover"]'), "SideThreadPopover must remain open");
		assert.equal(abortEvents, 0, "Escape inside stage must not abort main turn");

		env.dom.window.removeEventListener("lh:kbd-abort-turn", onAbort);
		await act(async () => root.unmount());
		env.restore();
	});
});

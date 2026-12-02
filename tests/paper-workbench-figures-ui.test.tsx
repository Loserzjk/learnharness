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
		fetch: globalThis.fetch,
		getComputedStyle: globalThis.getComputedStyle,
	};

	class MockResizeObserver {
		observe() {}
		unobserve() {}
		disconnect() {}
	}

	(dom.HTMLElement.prototype as unknown as { getAnimations?: () => unknown[] }).getAnimations = () => [];
	const mockLocation = { hash: "", pathname: "/c/test", search: "", href: "http://localhost/c/test" };
	(globalThis as Record<string, unknown>).location = mockLocation;
	Object.assign(dom.window, {
		location: mockLocation,
		innerWidth: opts?.innerWidth ?? 1280,
		localStorage: localStorageMock,
		ResizeObserver: MockResizeObserver,
	});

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
	it("supports figure stage collapse/restore, draggable height persistence, expand-to-left-pane, and zoom/pan controls", async () => {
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

		const stage = rootEl.querySelector('[data-testid="paper-figure-stage"]') as HTMLElement | null;
		assert.ok(stage, "Figure stage should render at top of left pane when show_image is present");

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

		// Expand to full left pane & restore
		const expandBtn = rootEl.querySelector('[data-testid="paper-figure-expand-toggle"]') as HTMLButtonElement;
		await act(async () => {
			expandBtn.click();
		});
		assert.equal(rootEl.querySelector('[data-testid="paper-figure-stage"]')?.getAttribute("data-full-pane"), "true");
		assert.equal(rootEl.querySelector('[data-testid="paper-structured-reader"]'), null, "Reader should hide while stage fills left pane");

		await act(async () => {
			(rootEl.querySelector('[data-testid="paper-figure-expand-toggle"]') as HTMLButtonElement).click();
		});
		assert.ok(rootEl.querySelector('[data-testid="paper-structured-reader"]'), "Reader should restore when exiting full-pane");

		// Drag height resizer & persist to localStorage
		const leftPane = rootEl.querySelector('[data-testid="paper-workbench-left"]') as HTMLElement;
		leftPane.getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 800, right: 600, bottom: 800, x: 0, y: 0, toJSON: () => ({}) });
		const resizer = rootEl.querySelector('[data-testid="paper-figure-stage-resizer"]') as HTMLElement;
		await act(async () => {
			resizer.dispatchEvent(new env.dom.window.Event("pointerdown", { bubbles: true }));
			const moveEvt = new env.dom.window.Event("pointermove", { bubbles: true });
			Object.assign(moveEvt, { clientY: 480 });
			env.dom.window.dispatchEvent(moveEvt);
			env.dom.window.dispatchEvent(new env.dom.window.Event("pointerup", { bubbles: true }));
		});
		assert.ok(env.storageMap.get("lh-paper-figure-stage-height"), "Stage height should persist to localStorage");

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

	it("renders right-pane show_image as compact clickable figure chips inside PaperWorkbench, preserves ImageCard outside, and switches narrow tab to 论文", async () => {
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

		// Clicking chip on narrow viewport switches to 论文 tab
		const paperTab = rootEl.querySelector('[data-testid="paper-narrow-tabs"] [data-tab="paper"]') as HTMLButtonElement;
		assert.equal(paperTab.getAttribute("aria-selected"), "false");
		await act(async () => {
			chip.click();
		});
		assert.equal(paperTab.getAttribute("aria-selected"), "true", "Clicking chip on narrow viewport should switch to 论文 tab");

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
});

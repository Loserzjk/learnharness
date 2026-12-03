/**
 * Frontend seam tests for Ticket 03:
 * - Non-disruptive calibration progress & polling refresh
 * - Logical-sorted 「全部图表」 catalog, verification badges, and collapsible 「已忽略装饰图」
 * - Anchor priority (verified Figure Index > latest show_image in session)
 * - Parent anchor [Fig. 1] loading all sorted subpanels into stage switcher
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
		restore: () => Object.assign(globalThis, prev),
	};
}

const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const SNAP_A = "a".repeat(64);

function makeShowImageMsg(
	id: string,
	items: Array<{ snapshotId: string; path: string; caption?: string }>,
): LhViewMessage {
	return {
		id,
		role: "assistant",
		parts: items.map((item, idx) => ({
			type: "tool-show_image",
			toolCallId: `${id}-img-${idx}`,
			state: "output-available",
			output: {
				snapshotId: item.snapshotId,
				mimeType: "image/png",
				path: item.path,
				caption: item.caption,
				width: 400,
				height: 300,
			},
		})) as LhViewMessage["parts"],
	};
}

async function flush(ms = 30) {
	await act(async () => {
		await new Promise((r) => setTimeout(r, ms));
	});
}

describe("PaperWorkbench Figure Grounding UI (Ticket 03)", () => {
	it("shows calibration progress in toolbar and polls without resetting scroll, bilingual mode, zoom, or lock state", async () => {
		const env = installDom({ innerWidth: 1280 });
		let docCallCount = 0;

		const runningDoc = {
			title: "Calibration Test Paper",
			pageCount: 5,
			hasPdf: true,
			bilingual: true,
			sections: [
				{ id: "sec-1", title: "1 Intro", depth: 2, pageStart: 1, pageEnd: 5, paragraphStart: 1, paragraphEnd: 2, images: [] },
			],
			paragraphs: [
				{ index: 1, id: "p1", page: 1, sectionId: "sec-1", sectionTitle: "1 Intro", text: "First paragraph.", images: [] },
				{ index: 2, id: "p2", page: 2, sectionId: "sec-1", sectionTitle: "1 Intro", text: "Second paragraph.", images: [] },
			],
			translations: { p1: "第一段。", p2: "第二段。" },
			figures: [
				{
					page: 1,
					items: [
						{
							id: "fig_hash_1",
							page: 1,
							path: "images/raw_1.png",
							assetUrl: "/api/chats/chat-g1/paper/asset?kind=image&path=images%2Fraw_1.png",
							caption: "Raw image 1",
							summary: "",
							keys: [],
							category: "figure",
							status: "unverified",
							source: "heuristic",
						},
					],
				},
			],
			ignoredFigures: [],
			figureCalibration: {
				status: "running",
				totalPages: 5,
				completedPages: 2,
				failedPages: 0,
				inFlightPages: 2,
				pages: [],
			},
		};

		const completedDoc = {
			...runningDoc,
			figures: [
				{
					page: 1,
					items: [
						{
							id: "fig_hash_1",
							page: 1,
							path: "images/raw_1.png",
							assetUrl: "/api/chats/chat-g1/paper/asset?kind=image&path=images%2Fraw_1.png",
							caption: "Verified Fig. 1a summary",
							summary: "Verified Fig. 1a summary",
							label: "Fig. 1a",
							primaryKey: "fig:1a",
							parentKey: "fig:1",
							keys: ["fig:1a", "fig:1"],
							category: "figure",
							status: "verified",
							source: "vision",
						},
					],
				},
			],
			figureCalibration: {
				status: "completed",
				totalPages: 5,
				completedPages: 5,
				failedPages: 0,
				inFlightPages: 0,
				pages: [],
			},
		};

		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/paper/document")) {
				docCallCount += 1;
				const payload = docCallCount === 1 ? runningDoc : completedDoc;
				return new Response(JSON.stringify(payload), { status: 200 });
			}
			if (url.includes("/api/images/")) {
				return new Response(
					JSON.stringify({ mimeType: "image/png", data: PNG_B64, width: 400, height: 300 }),
					{ status: 200 },
				);
			}
			return new Response(JSON.stringify({}), { status: 200 });
		}) as typeof fetch;

		const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
		const rootEl = env.dom.document.getElementById("root")!;
		const root = createRoot(rootEl);

		const messages: LhViewMessage[] = [
			makeShowImageMsg("a1", [{ snapshotId: SNAP_A, path: "images/raw_1.png", caption: "Fig. 1a: Initial" }]),
		];

		try {
			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="chat-g1"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: "x".repeat(64) + "_standard", label: "paper" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/md.md", pageCount: 5 },
						}}
						messages={messages}
						calibrationPollIntervalMs={120}
					>
						<div data-testid="right-chat-stub">Right Chat</div>
					</PaperWorkbench>,
				);
			});
			await flush(25);

			const progressEl = rootEl.querySelector('[data-testid="paper-figure-calibration-progress"]');
			assert.ok(progressEl, "Calibration progress badge should be visible while running");
			assert.ok(progressEl.textContent?.includes("2/5"), `Expected 2/5 in ${progressEl.textContent}`);

			// Simulate user interactions before poll completes:
			// 1. Switch to 仅原文
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-mode-original"]') as HTMLButtonElement).click();
			});
			// 2. Scroll left pane
			const scroller = rootEl.querySelector('[data-testid="paper-structured-reader"]') as HTMLElement;
			scroller.scrollTop = 240;
			// 3. Zoom in figure stage & lock figure
			const zoomLabel = rootEl.querySelector('[data-testid="paper-figure-zoom-label"]')!;
			await act(async () => {
				(rootEl.querySelector('[data-testid="paper-figure-zoom-in"]') as HTMLButtonElement).click();
				(rootEl.querySelector('[data-testid="paper-figure-lock-toggle"]') as HTMLButtonElement).click();
			});
			const zoomedText = zoomLabel.textContent;

			// Wait for background poll to fetch completedDoc
			await flush(180);

			assert.ok(docCallCount >= 2, `Expected at least 2 document fetches (polling), got ${docCallCount}`);
			assert.equal(
				rootEl.querySelector('[data-testid="paper-figure-calibration-progress"]'),
				null,
				"Calibration progress badge should hide once completed",
			);
			assert.equal(scroller.scrollTop, 240, "Polling refresh must not reset left scrollTop");
			assert.equal(
				rootEl.querySelector('[data-testid="paper-mode-original"]')?.getAttribute("aria-pressed"),
				"true",
				"Polling refresh must not reset bilingual display mode",
			);
			assert.equal(
				rootEl.querySelector('[data-testid="paper-figure-zoom-label"]')?.textContent,
				zoomedText,
				"Polling refresh must not reset figure stage zoom",
			);
			assert.equal(
				rootEl.querySelector('[data-testid="paper-figure-lock-toggle"]')?.getAttribute("aria-pressed"),
				"true",
				"Polling refresh must not reset figure lock state",
			);
		} finally {
			await act(async () => {
				root.unmount();
			});
			env.restore();
		}
	});

	it("renders logical-sorted catalog with verification badges, stage status badge, and collapsible ignored decorative figures", async () => {
		const env = installDom({ innerWidth: 1280 });
		const catalogDoc = {
			title: "Catalog Sorting Paper",
			pageCount: 2,
			hasPdf: true,
			bilingual: false,
			sections: [
				{ id: "sec-1", title: "1 Results", depth: 2, pageStart: 1, pageEnd: 2, paragraphStart: 1, paragraphEnd: 1, images: [] },
			],
			paragraphs: [
				{ index: 1, id: "p1", page: 1, sectionId: "sec-1", sectionTitle: "1 Results", text: "Results paragraph.", images: [] },
			],
			translations: {},
			figures: [
				{
					page: 1,
					items: [
						{
							id: "fig_1e",
							page: 1,
							path: "images/panel_e.png",
							assetUrl: "/api/chats/chat-g2/paper/asset?kind=image&path=images%2Fpanel_e.png",
							caption: "Panel e bar chart",
							summary: "Panel e bar chart",
							label: "Fig. 1e",
							primaryKey: "fig:1e",
							parentKey: "fig:1",
							keys: ["fig:1e", "fig:1"],
							category: "figure",
							status: "uncertain",
							source: "vision",
						},
						{
							id: "fig_1b",
							page: 1,
							path: "images/panel_b.png",
							assetUrl: "/api/chats/chat-g2/paper/asset?kind=image&path=images%2Fpanel_b.png",
							caption: "Panel b TEM",
							summary: "Panel b TEM",
							label: "Fig. 1b",
							primaryKey: "fig:1b",
							parentKey: "fig:1",
							keys: ["fig:1b", "fig:1"],
							category: "figure",
							status: "verified",
							source: "manual",
						},
						{
							id: "fig_1a",
							page: 1,
							path: "images/panel_a.png",
							assetUrl: "/api/chats/chat-g2/paper/asset?kind=image&path=images%2Fpanel_a.png",
							caption: "Panel a schematic",
							summary: "Panel a schematic",
							label: "Fig. 1a",
							primaryKey: "fig:1a",
							parentKey: "fig:1",
							keys: ["fig:1a", "fig:1"],
							category: "figure",
							status: "verified",
							source: "vision",
						},
					],
				},
			],
			ignoredFigures: [
				{
					id: "dec_1",
					page: 1,
					path: "images/journal_logo.png",
					assetUrl: "/api/chats/chat-g2/paper/asset?kind=image&path=images%2Fjournal_logo.png",
					caption: "Journal masthead logo",
					summary: "Journal masthead logo",
					category: "decorative",
					status: "verified",
					source: "vision",
				},
				{
					id: "dec_2",
					page: 1,
					path: "images/check_updates.png",
					assetUrl: "/api/chats/chat-g2/paper/asset?kind=image&path=images%2Fcheck_updates.png",
					caption: "Check for updates badge",
					summary: "Check for updates badge",
					category: "decorative",
					status: "verified",
					source: "vision",
				},
			],
			figureCalibration: {
				status: "completed",
				totalPages: 1,
				completedPages: 1,
				failedPages: 0,
				inFlightPages: 0,
				pages: [],
			},
		};

		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/paper/document")) {
				return new Response(JSON.stringify(catalogDoc), { status: 200 });
			}
			return new Response(JSON.stringify({}), { status: 200 });
		}) as typeof fetch;

		const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
		const rootEl = env.dom.document.getElementById("root")!;
		const root = createRoot(rootEl);

		try {
			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="chat-g2"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: "y".repeat(64) + "_standard", label: "paper" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/md.md", pageCount: 2 },
						}}
						messages={[]}
					>
						<div data-testid="right-chat-stub">Right Chat</div>
					</PaperWorkbench>,
				);
			});
			await flush();

			const allBtn = rootEl.querySelector('[data-testid="paper-all-figures-button"]') as HTMLButtonElement;
			assert.ok(allBtn.textContent?.includes("3"), "Main catalog count should exclude decorative figures");
			await act(async () => {
				allBtn.click();
			});

			const items = Array.from(rootEl.querySelectorAll('[data-testid="paper-catalog-figure-item"]'));
			assert.equal(items.length, 3);
			assert.deepEqual(
				items.map((el) => el.getAttribute("data-figure-id")),
				["fig_1a", "fig_1b", "fig_1e"],
				"Catalog items should be sorted in logical order (1a -> 1b -> 1e)",
			);

			const statuses = items.map((el) => el.querySelector('[data-testid="paper-catalog-figure-status"]')?.textContent?.trim());
			assert.deepEqual(statuses, ["已核验", "人工确认", "待确认"]);

			// Collapsible ignored decorative group
			assert.equal(rootEl.querySelector('[data-testid="paper-catalog-ignored-list"]'), null);
			const ignoredToggle = rootEl.querySelector('[data-testid="paper-catalog-ignored-toggle"]') as HTMLButtonElement;
			assert.ok(ignoredToggle, "Collapsible ignored decorative toggle should be present");
			assert.ok(ignoredToggle.textContent?.includes("2"), "Should show count of ignored decorative figures");

			await act(async () => {
				ignoredToggle.click();
			});
			const ignoredList = rootEl.querySelector('[data-testid="paper-catalog-ignored-list"]');
			assert.ok(ignoredList, "Ignored decorative list should expand on click");
			assert.equal(ignoredList.querySelectorAll("img").length, 2, "Should render thumbnails for ignored decorative figures");

			// Pin Fig. 1b (manual) to stage and verify stage header badge
			await act(async () => {
				(items[1] as HTMLButtonElement).click();
			});
			const stageStatus = rootEl.querySelector('[data-testid="paper-figure-stage-status"]');
			assert.ok(stageStatus, "Stage header should show verification status badge");
			assert.equal(stageStatus.textContent?.trim(), "人工确认");
		} finally {
			await act(async () => {
				root.unmount();
			});
			env.restore();
		}
	});

	it("prioritizes verified Figure Index over earlier wrong show_image, and uses latest show_image when uncalibrated", async () => {
		const env = installDom({ innerWidth: 1280 });
		const SNAP_WRONG = "b".repeat(64);
		const SNAP_RIGHT = "c".repeat(64);

		const docPayload = {
			title: "Anchor Priority Paper",
			pageCount: 2,
			hasPdf: true,
			bilingual: false,
			sections: [
				{ id: "sec-1", title: "1 Intro", depth: 2, pageStart: 1, pageEnd: 2, paragraphStart: 1, paragraphEnd: 1, images: [] },
			],
			paragraphs: [
				{ index: 1, id: "p1", page: 1, sectionId: "sec-1", sectionTitle: "1 Intro", text: "Intro.", images: [] },
			],
			translations: {},
			figures: [
				{
					page: 1,
					items: [
						{
							id: "fig_real_1d",
							page: 1,
							path: "images/real_1d.png",
							assetUrl: "/api/chats/chat-g3/paper/asset?kind=image&path=images%2Freal_1d.png",
							caption: "Verified Fig. 1d TEM",
							summary: "Verified Fig. 1d TEM",
							label: "Fig. 1d",
							primaryKey: "fig:1d",
							parentKey: "fig:1",
							keys: ["fig:1d", "fig:1"],
							category: "figure",
							status: "verified",
							source: "vision",
						},
						{
							id: "fig_unverified_2a",
							page: 2,
							path: "images/unverified_2a.png",
							assetUrl: "/api/chats/chat-g3/paper/asset?kind=image&path=images%2Funverified_2a.png",
							caption: "Uncalibrated image",
							summary: "",
							keys: [],
							category: "figure",
							status: "unverified",
							source: "heuristic",
						},
					],
				},
			],
			ignoredFigures: [],
			figureCalibration: {
				status: "completed",
				totalPages: 1,
				completedPages: 1,
				failedPages: 0,
				inFlightPages: 0,
				pages: [],
			},
		};

		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/paper/document")) {
				return new Response(JSON.stringify(docPayload), { status: 200 });
			}
			if (url.includes("/api/images/")) {
				return new Response(
					JSON.stringify({ mimeType: "image/png", data: PNG_B64, width: 400, height: 300 }),
					{ status: 200 },
				);
			}
			return new Response(JSON.stringify({}), { status: 200 });
		}) as typeof fetch;

		const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
		const { PaperInlineAnchorChip } = await import("../components/paper-inline-anchor-chip.tsx");
		const rootEl = env.dom.document.getElementById("root")!;
		const root = createRoot(rootEl);

		const messages: LhViewMessage[] = [
			makeShowImageMsg("a1", [
				{ snapshotId: SNAP_WRONG, path: "images/wrong_1b.png", caption: "Fig. 1d: Earlier wrong image" },
				{ snapshotId: SNAP_WRONG, path: "images/wrong_2a.png", caption: "Fig. 2a: Earlier wrong 2a" },
			]),
			makeShowImageMsg("a2", [
				{ snapshotId: SNAP_RIGHT, path: "images/right_2a.png", caption: "Fig. 2a: Corrected latest 2a" },
			]),
		];

		try {
			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="chat-g3"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: "z".repeat(64) + "_standard", label: "paper" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/md.md", pageCount: 2 },
						}}
						messages={messages}
					>
						<div>
							<PaperInlineAnchorChip data-paper-anchor="figure" data-anchor-key="fig:1d" data-anchor-label="Fig. 1d">
								Fig. 1d
							</PaperInlineAnchorChip>
							<PaperInlineAnchorChip data-paper-anchor="figure" data-anchor-key="fig:2a" data-anchor-label="Fig. 2a">
								Fig. 2a
							</PaperInlineAnchorChip>
						</div>
					</PaperWorkbench>,
				);
			});
			await flush();

			const anchor1d = rootEl.querySelector('[data-testid="paper-inline-anchor"][data-anchor-key="fig:1d"]') as HTMLButtonElement;
			const anchor2a = rootEl.querySelector('[data-testid="paper-inline-anchor"][data-anchor-key="fig:2a"]') as HTMLButtonElement;
			assert.ok(anchor1d && anchor2a);

			// Clicking [Fig. 1d] should open verified Figure Index entry (images/real_1d.png), NOT SNAP_WRONG
			await act(async () => {
				anchor1d.click();
			});
			assert.ok(
				rootEl.querySelector('[data-testid="paper-figure-stage-caption"]')?.textContent?.includes("Verified Fig. 1d TEM"),
				"Verified Figure Index must override earlier wrong show_image",
			);

			// Clicking [Fig. 2a] (uncalibrated) should open LATEST show_image (SNAP_RIGHT), NOT SNAP_WRONG
			await act(async () => {
				anchor2a.click();
			});
			assert.ok(
				rootEl.querySelector('[data-testid="paper-figure-stage-caption"]')?.textContent?.includes("Corrected latest 2a"),
				"Latest show_image must override earlier wrong show_image when uncalibrated",
			);
		} finally {
			await act(async () => {
				root.unmount();
			});
			env.restore();
		}
	});

	it("loads all sorted subpanels into the stage switcher when clicking a parent anchor [Fig. 1]", async () => {
		const env = installDom({ innerWidth: 1280 });
		const docPayload = {
			title: "Parent Panel Paper",
			pageCount: 3,
			hasPdf: true,
			bilingual: false,
			sections: [
				{ id: "sec-1", title: "1 Results", depth: 2, pageStart: 1, pageEnd: 3, paragraphStart: 1, paragraphEnd: 1, images: [] },
			],
			paragraphs: [
				{ index: 1, id: "p1", page: 1, sectionId: "sec-1", sectionTitle: "1 Results", text: "Results.", images: [] },
			],
			translations: {},
			figures: [
				{
					page: 1,
					items: [
						{
							id: "fig_1e",
							page: 1,
							path: "images/p1_e.png",
							assetUrl: "/api/chats/chat-g4/paper/asset?kind=image&path=images%2Fp1_e.png",
							caption: "Panel 1e",
							summary: "Panel 1e",
							label: "Fig. 1e",
							primaryKey: "fig:1e",
							parentKey: "fig:1",
							keys: ["fig:1e", "fig:1"],
							category: "figure",
							status: "verified",
							source: "vision",
						},
						{
							id: "fig_1b",
							page: 1,
							path: "images/p1_b.png",
							assetUrl: "/api/chats/chat-g4/paper/asset?kind=image&path=images%2Fp1_b.png",
							caption: "Panel 1b",
							summary: "Panel 1b",
							label: "Fig. 1b",
							primaryKey: "fig:1b",
							parentKey: "fig:1",
							keys: ["fig:1b", "fig:1"],
							category: "figure",
							status: "verified",
							source: "vision",
						},
						{
							id: "fig_1a",
							page: 1,
							path: "images/p1_a.png",
							assetUrl: "/api/chats/chat-g4/paper/asset?kind=image&path=images%2Fp1_a.png",
							caption: "Panel 1a",
							summary: "Panel 1a",
							label: "Fig. 1a",
							primaryKey: "fig:1a",
							parentKey: "fig:1",
							keys: ["fig:1a", "fig:1"],
							category: "figure",
							status: "verified",
							source: "vision",
						},
					],
				},
			],
			ignoredFigures: [],
			figureCalibration: {
				status: "completed",
				totalPages: 1,
				completedPages: 1,
				failedPages: 0,
				inFlightPages: 0,
				pages: [],
			},
		};

		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/paper/document")) {
				return new Response(JSON.stringify(docPayload), { status: 200 });
			}
			return new Response(JSON.stringify({}), { status: 200 });
		}) as typeof fetch;

		const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
		const { PaperInlineAnchorChip } = await import("../components/paper-inline-anchor-chip.tsx");
		const rootEl = env.dom.document.getElementById("root")!;
		const root = createRoot(rootEl);

		try {
			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="chat-g4"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: "w".repeat(64) + "_standard", label: "paper" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/md.md", pageCount: 3 },
						}}
						messages={[]}
					>
						<div>
							<PaperInlineAnchorChip data-paper-anchor="figure" data-anchor-key="fig:1" data-anchor-label="Fig. 1">
								Fig. 1
							</PaperInlineAnchorChip>
						</div>
					</PaperWorkbench>,
				);
			});
			await flush();

			const parentAnchor = rootEl.querySelector('[data-testid="paper-inline-anchor"][data-anchor-key="fig:1"]') as HTMLButtonElement;
			assert.ok(parentAnchor);
			assert.equal(parentAnchor.disabled, false, "Parent anchor [Fig. 1] should be enabled when subpanels exist");

			await act(async () => {
				parentAnchor.click();
			});

			const stripItems = Array.from(rootEl.querySelectorAll('[data-testid="paper-figure-strip-item"]'));
			assert.equal(stripItems.length, 3, "Stage switcher should load all 3 subpanels");
			assert.deepEqual(
				stripItems.map((el) => el.getAttribute("data-figure-id")),
				["catalog:fig_1a", "catalog:fig_1b", "catalog:fig_1e"],
				"Subpanels in stage switcher should be in logical order (1a -> 1b -> 1e)",
			);
			assert.equal(
				stripItems[0]?.getAttribute("aria-selected"),
				"true",
				"First subpanel (Fig. 1a) should be active by default",
			);
			const pdfBtn = rootEl.querySelector('[data-testid="paper-figure-view-pdf-page"]') as HTMLButtonElement | null;
			assert.ok(pdfBtn, "View original PDF page button should remain available");
			assert.equal(pdfBtn.getAttribute("data-page"), "1");
		} finally {
			await act(async () => {
				root.unmount();
			});
			env.restore();
		}
	});
});

describe("PaperWorkbench Manual Override & Recalibration UI (Ticket 04)", () => {
	it("triggers full-doc and per-page recalibration from All Figures, displays errors on failure, and refreshes on success", async () => {
		const env = installDom({ innerWidth: 1280 });
		const calibrateCalls: Array<{ page?: number }> = [];
		let failNextCalibrate = true;
		let docVersion = 1;

		const makeDoc = (v: number) => ({
			title: "Recalibrate UI Paper",
			pageCount: 2,
			hasPdf: true,
			bilingual: true,
			sections: [],
			paragraphs: [{ index: 1, id: "p1", page: 1, sectionId: null, sectionTitle: null, text: "Text.", images: [] }],
			translations: {},
			figures: [
				{
					page: 1,
					items: [
						{
							id: "fig_a",
							page: 1,
							path: "images/a.png",
							assetUrl: "/api/chats/c1/paper/asset?kind=image&path=images%2Fa.png",
							caption: "Cap A",
							summary: v === 1 ? "Old A" : "Recalibrated A",
							label: "Fig. 1a",
							primaryKey: "fig:1a",
							parentKey: "fig:1",
							keys: ["fig:1a"],
							category: "figure",
							status: "verified",
							source: "vision",
						},
					],
				},
			],
			ignoredFigures: [],
			figureCalibration: {
				status: "completed",
				totalPages: 1,
				completedPages: 1,
				failedPages: 0,
				inFlightPages: 0,
				pages: [{ page: 1, status: "completed" }],
			},
		});

		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/paper/figures/calibrate")) {
				const body = init?.body ? JSON.parse(String(init.body)) : {};
				calibrateCalls.push(body);
				if (failNextCalibrate) {
					return new Response(JSON.stringify({ error: "未配置支持图像输入的视觉模型。" }), { status: 503 });
				}
				docVersion = 2;
				return new Response(JSON.stringify({ started: true, calibration: makeDoc(2).figureCalibration }), { status: 200 });
			}
			if (url.includes("/paper/document")) {
				return new Response(JSON.stringify(makeDoc(docVersion)), { status: 200 });
			}
			return new Response(JSON.stringify({}), { status: 200 });
		}) as typeof fetch;

		const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
		const rootEl = env.dom.document.getElementById("root")!;
		const root = createRoot(rootEl);

		try {
			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="chat-recal-ui"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: "r".repeat(64) + "_standard", label: "paper" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/md.md", pageCount: 2 },
						}}
						messages={[]}
					>
						<div />
					</PaperWorkbench>,
				);
			});
			await flush();

			const allBtn = rootEl.querySelector('[data-testid="paper-all-figures-button"]') as HTMLButtonElement;
			await act(async () => {
				allBtn.click();
			});

			const recalAllBtn = rootEl.querySelector('[data-testid="paper-recalibrate-all-button"]') as HTMLButtonElement | null;
			assert.ok(recalAllBtn, "Should render 重新校准整篇 button");

			// 1. Trigger failing recalibrate -> shows clear error
			await act(async () => {
				recalAllBtn.click();
			});
			await flush();

			const errEl = rootEl.querySelector('[data-testid="paper-calibration-error"]');
			assert.ok(errEl, "Should show calibration error message on 503");
			assert.match(errEl.textContent || "", /视觉模型/);

			// 2. Trigger per-page recalibrate on page 1 -> succeeds and refreshes document
			failNextCalibrate = false;
			const recalPageBtn = rootEl.querySelector(
				'[data-testid="paper-recalibrate-page-button"][data-page="1"]',
			) as HTMLButtonElement | null;
			assert.ok(recalPageBtn, "Should render 重校此页 button for page 1");
			await act(async () => {
				recalPageBtn.click();
			});
			await flush();

			assert.equal(calibrateCalls.length, 2);
			assert.deepEqual(calibrateCalls[1], { page: 1 });
			assert.match(rootEl.textContent || "", /Recalibrated A/);
			assert.equal(rootEl.querySelector('[data-testid="paper-calibration-error"]'), null);
		} finally {
			await act(async () => {
				root.unmount();
			});
			env.restore();
		}
	});

	it("supports inline editing in All Figures & Stage, restoring ignored decorative figures, and immediately updates anchor resolution", async () => {
		const env = installDom({ innerWidth: 1280 });
		const patchCalls: Array<Record<string, unknown>> = [];

		let currentDoc: Record<string, unknown> = {
			title: "Manual Edit UI Paper",
			pageCount: 1,
			hasPdf: false,
			bilingual: false,
			sections: [],
			paragraphs: [{ index: 1, id: "p1", page: 1, sectionId: null, sectionTitle: null, text: "Text.", images: [] }],
			translations: {},
			figures: [
				{
					page: 1,
					items: [
						{
							id: "fig_a",
							page: 1,
							path: "images/a.png",
							assetUrl: "/api/chats/c2/paper/asset?kind=image&path=images%2Fa.png",
							caption: "Cap A",
							summary: "Wrong summary",
							label: "Fig. 1b",
							primaryKey: "fig:1b",
							parentKey: "fig:1",
							keys: ["fig:1b"],
							category: "figure",
							status: "verified",
							source: "vision",
						},
					],
				},
			],
			ignoredFigures: [
				{
					id: "fig_deco",
					page: 1,
					path: "images/deco.png",
					assetUrl: "/api/chats/c2/paper/asset?kind=image&path=images%2Fdeco.png",
					caption: "Logo",
					summary: "Journal logo",
					keys: [],
					category: "decorative",
					status: "verified",
					source: "vision",
				},
			],
			figureCalibration: {
				status: "completed",
				totalPages: 1,
				completedPages: 1,
				failedPages: 0,
				inFlightPages: 0,
				pages: [{ page: 1, status: "completed" }],
			},
		};

		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/paper/figures") && init?.method === "PATCH") {
				const body = JSON.parse(String(init.body)) as Record<string, unknown>;
				patchCalls.push(body);
				if (body.path === "images/a.png" && body.label === "Fig. 1d") {
					currentDoc = {
						...currentDoc,
						figures: [
							{
								page: 1,
								items: [
									{
										id: "fig_a",
										page: 1,
										path: "images/a.png",
										assetUrl: "/api/chats/c2/paper/asset?kind=image&path=images%2Fa.png",
										caption: "Edited summary",
										summary: String(body.summary ?? "Edited summary"),
										label: "Fig. 1d",
										primaryKey: "fig:1d",
										parentKey: "fig:1",
										keys: ["fig:1d"],
										category: "figure",
										status: "verified",
										source: "manual",
									},
								],
							},
						],
					};
				} else if (body.path === "images/deco.png" && body.decorative === false) {
					const figs = (currentDoc.figures as Array<{ page: number; items: Array<Record<string, unknown>> }>)[0]!.items;
					currentDoc = {
						...currentDoc,
						figures: [
							{
								page: 1,
								items: [
									...figs,
									{
										id: "fig_deco",
										page: 1,
										path: "images/deco.png",
										assetUrl: "/api/chats/c2/paper/asset?kind=image&path=images%2Fdeco.png",
										caption: "Journal logo",
										summary: "Journal logo",
										keys: [],
										category: "unnumbered",
										status: "verified",
										source: "manual",
									},
								],
							},
						],
						ignoredFigures: [],
					};
				}
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			if (url.includes("/paper/document")) {
				return new Response(JSON.stringify(currentDoc), { status: 200 });
			}
			return new Response(JSON.stringify({}), { status: 200 });
		}) as typeof fetch;

		const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
		const { PaperInlineAnchorChip } = await import("../components/paper-inline-anchor-chip.tsx");
		const rootEl = env.dom.document.getElementById("root")!;
		const root = createRoot(rootEl);

		const setInputValue = (el: HTMLInputElement, value: string) => {
			const proto = Object.getPrototypeOf(el);
			const setter =
				Object.getOwnPropertyDescriptor(proto, "value")?.set ??
				Object.getOwnPropertyDescriptor(env.dom.HTMLInputElement.prototype, "value")?.set;
			if (setter) {
				setter.call(el, value);
			} else {
				el.value = value;
			}
			el.dispatchEvent(new env.dom.Event("input", { bubbles: true }));
			el.dispatchEvent(new env.dom.Event("change", { bubbles: true }));
		};

		try {
			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="chat-edit-ui"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: "e".repeat(64) + "_standard", label: "paper" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/md.md", pageCount: 1 },
						}}
						messages={[]}
					>
						<div>
							<PaperInlineAnchorChip data-paper-anchor="figure" data-anchor-key="fig:1d" data-anchor-label="Fig. 1d">
								Fig. 1d
							</PaperInlineAnchorChip>
						</div>
					</PaperWorkbench>,
				);
			});
			await flush();

			// Initially Fig. 1d anchor is disabled because only Fig. 1b exists
			const anchorBefore = rootEl.querySelector(
				'[data-testid="paper-inline-anchor"][data-anchor-key="fig:1d"]',
			) as HTMLButtonElement;
			assert.equal(anchorBefore.disabled, true);

			// Open All Figures -> edit fig_a to Fig. 1d
			const allBtn = rootEl.querySelector('[data-testid="paper-all-figures-button"]') as HTMLButtonElement;
			await act(async () => {
				allBtn.click();
			});

			const editBtn = rootEl.querySelector('[data-testid="paper-catalog-edit-figure-button"]') as HTMLButtonElement | null;
			assert.ok(editBtn, "Should render 编辑编号 button in All Figures");
			await act(async () => {
				editBtn.click();
			});

			const labelInput = rootEl.querySelector('[data-testid="paper-figure-edit-label"]') as HTMLInputElement | null;
			const summaryInput = rootEl.querySelector('[data-testid="paper-figure-edit-summary"]') as HTMLInputElement | null;
			const saveBtn = rootEl.querySelector('[data-testid="paper-figure-edit-save"]') as HTMLButtonElement | null;
			assert.ok(labelInput && summaryInput && saveBtn);

			await act(async () => {
				setInputValue(labelInput, "Fig. 1d");
				setInputValue(summaryInput, "Edited summary");
			});
			await act(async () => {
				saveBtn.click();
			});
			await flush();

			assert.equal(patchCalls[0]?.path, "images/a.png");
			assert.equal(patchCalls[0]?.label, "Fig. 1d");
			assert.equal(patchCalls[0]?.summary, "Edited summary");

			// Anchor [Fig. 1d] should now be enabled and open the edited figure in Stage!
			const anchorAfter = rootEl.querySelector(
				'[data-testid="paper-inline-anchor"][data-anchor-key="fig:1d"]',
			) as HTMLButtonElement;
			assert.equal(anchorAfter.disabled, false, "Anchor [Fig. 1d] must enable immediately after manual edit");

			await act(async () => {
				anchorAfter.click();
			});
			const stage = rootEl.querySelector('[data-testid="paper-figure-stage"]');
			assert.ok(stage, "Stage should open");
			assert.equal(
				stage.querySelector('[data-testid="paper-figure-stage-status"]')?.textContent?.trim(),
				"人工确认",
			);
			assert.ok(
				stage.querySelector('[data-testid="paper-figure-stage-edit-button"]'),
				"Stage header should provide 编辑编号 button",
			);

			// Also test restoring decorative figure in 已忽略装饰图
			if (allBtn.getAttribute("aria-expanded") !== "true") {
				await act(async () => {
					allBtn.click();
				});
			}
			const ignoredToggle = rootEl.querySelector('[data-testid="paper-catalog-ignored-toggle"]') as HTMLButtonElement;
			await act(async () => {
				ignoredToggle.click();
			});
			const restoreBtn = rootEl.querySelector(
				'[data-testid="paper-catalog-restore-figure-button"]',
			) as HTMLButtonElement | null;
			assert.ok(restoreBtn, "Should render 恢复为正文图表 button");
			await act(async () => {
				restoreBtn.click();
			});
			await flush();

			assert.equal(patchCalls[1]?.path, "images/deco.png");
			assert.equal(patchCalls[1]?.decorative, false);
			assert.equal(rootEl.querySelector('[data-testid="paper-catalog-ignored-toggle"]'), null);
		} finally {
			await act(async () => {
				root.unmount();
			});
			env.restore();
		}
	});
});

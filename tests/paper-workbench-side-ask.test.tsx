/**
 * Frontend seam tests for Ticket 06:
 * - PaperWorkbench right-pane internal overlay docking for SideThreadPanel (never squeezing left pane or adding a 3rd column)
 * - Teach/Practice SideThreadPanel column behavior preserved
 */

import React from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { PaperWorkbench } from "../components/paper-workbench.tsx";
import { SideThreadPanel } from "../components/side-thread.tsx";

function installDom() {
	const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
	const storageMap = new Map<string, string>();
	const localStorageMock = {
		getItem: (k: string) => storageMap.get(k) ?? null,
		setItem: (k: string, v: string) => storageMap.set(k, v),
		removeItem: (k: string) => storageMap.delete(k),
		clear: () => storageMap.clear(),
	};
	const prev = {
		window: globalThis.window,
		document: globalThis.document,
		Node: globalThis.Node,
		Element: globalThis.Element,
		HTMLElement: globalThis.HTMLElement,
		localStorage: globalThis.localStorage,
		fetch: globalThis.fetch,
		getComputedStyle: globalThis.getComputedStyle,
		ResizeObserver: globalThis.ResizeObserver,
	};
	class MockResizeObserver {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	Object.assign(dom.window, { innerWidth: 1280, localStorage: localStorageMock, ResizeObserver: MockResizeObserver });
	Object.assign(globalThis, {
		window: dom.window,
		document: dom.document,
		Node: dom.Node,
		Element: dom.Element,
		HTMLElement: dom.HTMLElement,
		localStorage: localStorageMock,
		ResizeObserver: MockResizeObserver,
		getComputedStyle: () => ({ userSelect: "text" }),
		fetch: async () =>
			new Response(
				JSON.stringify({
					title: "Test Paper",
					pageCount: 1,
					hasPdf: false,
					bilingual: false,
					sections: [],
					paragraphs: [{ index: 1, id: "p1", page: 1, sectionId: null, sectionTitle: null, text: "Paragraph 1", images: [] }],
					translations: {},
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
	});
	return { dom, restore: () => Object.assign(globalThis, prev) };
}

describe("PaperWorkbench Ask right-pane docking (Ticket 06)", () => {
	it("docks SideThreadPanel as an overlay inside paper-workbench-right without squeezing left pane width", async () => {
		const env = installDom();
		try {
			const rootEl = env.dom.document.getElementById("root")!;
			const root = createRoot(rootEl);

			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="chat_paper_1"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: `${"a".repeat(64)}_standard` },
							status: "ready",
							artifacts: { markdownPath: "/fake/md.md" },
						}}
						messages={[]}
						rightOverlay={
							<SideThreadPanel variant="overlay">
								<div data-testid="docked-side-content">Side question body</div>
							</SideThreadPanel>
						}
					>
						<div data-testid="right-transcript">Transcript</div>
					</PaperWorkbench>,
				);
			});

			const leftPane = env.dom.document.querySelector('[data-testid="paper-workbench-left"]') as HTMLElement | null;
			const rightPane = env.dom.document.querySelector('[data-testid="paper-workbench-right"]') as HTMLElement | null;
			const panel = env.dom.document.querySelector('[data-testid="side-thread-panel"]') as HTMLElement | null;

			assert.ok(leftPane, "left pane must exist");
			assert.ok(rightPane, "right pane must exist");
			assert.ok(panel, "docked side panel must exist");
			assert.equal(leftPane.style.width, "52%", "left pane width must remain 52%");
			assert.ok(rightPane.contains(panel), "SideThreadPanel must be inside paper-workbench-right, not a 3rd column");
			assert.equal(panel.getAttribute("data-dock-variant"), "overlay");
			assert.match(panel.className, /\babsolute\b/, "overlay panel must use absolute positioning inside right pane");

			await act(async () => {
				root.unmount();
			});
		} finally {
			env.restore();
		}
	});

	it("keeps SideThreadPanel column layout unchanged by default for Teach/Practice", async () => {
		const env = installDom();
		try {
			const rootEl = env.dom.document.getElementById("root")!;
			const root = createRoot(rootEl);
			await act(async () => {
				root.render(
					<SideThreadPanel>
						<div>Teach side question</div>
					</SideThreadPanel>,
				);
			});
			const panel = env.dom.document.querySelector('[data-testid="side-thread-panel"]') as HTMLElement | null;
			assert.ok(panel);
			assert.equal(panel.getAttribute("data-dock-variant"), "column");
			assert.doesNotMatch(panel.className, /\babsolute\b/);

			await act(async () => {
				root.unmount();
			});
		} finally {
			env.restore();
		}
	});
});

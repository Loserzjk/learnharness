/**
 * Paper reading outline top-bar chip & drawer UI tests (Ticket 04):
 * - PaperOutlineChip renders current section title & progress count
 * - PaperOutlineDrawer renders hierarchical indentation, page ranges,
 *   appendix badges, and visited/current/upcoming visual states
 * - Idle click submits section jump; busy / pending-check click does not
 *   interrupt and stages jump into composer with a clear notice
 */

import React, { useRef } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderWithInteractionLayers as renderToStaticMarkup } from "./interaction-layer-render.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { SurfaceRegion, usePageSurfaceBoundary } from "../components/plugin-surfaces.tsx";
import type { PaperOutline } from "../src/core/contracts/chat.ts";
import type { DerivedPaperOutlineStatuses } from "../src/core/paper-outline.ts";
import {
	PaperOpenFolderButton,
	PaperOutlineChip,
	PaperOutlineDrawer,
	paperLocalDirPath,
} from "../components/paper-outline-drawer.tsx";

const SAMPLE_OUTLINE: PaperOutline = {
	version: 1,
	sections: [
		{ id: "intro", title: "1. Introduction", depth: 1, pageStart: 1, pageEnd: 2, source: "body" },
		{ id: "method", title: "2. Method", depth: 1, pageStart: 3, pageEnd: 5, source: "body" },
		{ id: "method-attn", title: "2.1 Attention", depth: 2, parentId: "method", pageStart: 3, pageEnd: 4, source: "body" },
		{ id: "app-a", title: "Appendix A: Proofs", depth: 1, pageStart: 11, pageEnd: 12, source: "appendix" },
	],
};

const SAMPLE_STATUSES: DerivedPaperOutlineStatuses = {
	current: "method-attn",
	visited: new Set(["intro", "method"]),
};

function installDom() {
	const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
	const g = globalThis as Record<string, unknown>;
	const prev = {
		window: g.window,
		document: g.document,
		HTMLElement: g.HTMLElement,
		Node: g.Node,
		IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
	};
	g.window = window;
	g.document = window.document;
	g.HTMLElement = window.HTMLElement;
	g.Node = window.Node;
	g.IS_REACT_ACT_ENVIRONMENT = true;
	return {
		rootEl: window.document.getElementById("root")!,
		cleanup: () => {
			g.window = prev.window;
			g.document = prev.document;
			g.HTMLElement = prev.HTMLElement;
			g.Node = prev.Node;
			g.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
		},
	};
}

describe("PaperOutlineChip & PaperOutlineDrawer (Ticket 04)", () => {
	it("renders current section title and progress in PaperOutlineChip", () => {
		const html = renderToStaticMarkup(
			<PaperOutlineChip
				outline={SAMPLE_OUTLINE}
				statuses={SAMPLE_STATUSES}
				open={false}
				onClick={() => {}}
			/>,
		);
		assert.match(html, /data-testid="paper-outline-chip"/);
		assert.match(html, /2\.1 Attention/);
		assert.match(html, /3\/4/);
	});

	it("renders hierarchical indentation, page ranges, appendix badge, and visited/current/upcoming states in PaperOutlineDrawer", () => {
		const html = renderToStaticMarkup(
			<PaperOutlineDrawer
				outline={SAMPLE_OUTLINE}
				statuses={SAMPLE_STATUSES}
				busy={false}
				hasPendingCheck={false}
				onJump={() => {}}
				onStageJump={() => {}}
				onClose={() => {}}
			/>,
		);
		assert.match(html, /data-testid="paper-outline-drawer"/);
		assert.match(html, /带读路线/);
		assert.match(html, /pp\. 1-2/);
		assert.match(html, /pp\. 3-4/);
		assert.match(html, /附录/);
		assert.match(html, /data-testid="paper-outline-section-intro"[^>]*data-section-status="visited"/);
		assert.match(html, /data-testid="paper-outline-section-method-attn"[^>]*data-section-status="current"/);
		assert.match(html, /data-testid="paper-outline-section-app-a"[^>]*data-section-status="upcoming"/);
	});

	it("submits section jump when idle and no check pending; blocks and stages when busy or check pending", async () => {
		const dom = installDom();
		try {
			const jumped: string[] = [];
			const staged: string[] = [];
			const root = createRoot(dom.rootEl);

			// 1. Idle + no pending check -> onJump fires
			await act(async () => {
				root.render(
					<InteractionLayersProvider>
						<PaperOutlineDrawer
							outline={SAMPLE_OUTLINE}
							statuses={SAMPLE_STATUSES}
							busy={false}
							hasPendingCheck={false}
							onJump={(id) => jumped.push(id)}
							onStageJump={(sec) => staged.push(sec.id)}
							onClose={() => {}}
						/>
					</InteractionLayersProvider>,
				);
			});

			const appBtn = dom.rootEl.querySelector('[data-testid="paper-outline-section-app-a"]') as HTMLButtonElement;
			assert.ok(appBtn);
			await act(async () => {
				appBtn.click();
			});
			assert.deepEqual(jumped, ["app-a"]);
			assert.equal(staged.length, 0);

			// 2. Busy -> onJump does NOT fire, guard notice shows, onStageJump fires
			await act(async () => {
				root.render(
					<InteractionLayersProvider>
						<PaperOutlineDrawer
							outline={SAMPLE_OUTLINE}
							statuses={SAMPLE_STATUSES}
							busy={true}
							hasPendingCheck={false}
							onJump={(id) => jumped.push(id)}
							onStageJump={(sec) => staged.push(sec.id)}
							onClose={() => {}}
						/>
					</InteractionLayersProvider>,
				);
			});
			const notice = dom.rootEl.querySelector('[data-testid="paper-outline-guard-notice"]');
			assert.ok(notice, "busy guardrail notice should render");

			const busyAppBtn = dom.rootEl.querySelector('[data-testid="paper-outline-section-app-a"]') as HTMLButtonElement;
			await act(async () => {
				busyAppBtn.click();
			});
			assert.deepEqual(jumped, ["app-a"], "must not jump while busy");
			assert.deepEqual(staged, ["app-a"], "should stage jump request into composer");

			// 3. Pending check -> onJump does NOT fire, guard notice shows, onStageJump fires
			await act(async () => {
				root.render(
					<InteractionLayersProvider>
						<PaperOutlineDrawer
							outline={SAMPLE_OUTLINE}
							statuses={SAMPLE_STATUSES}
							busy={false}
							hasPendingCheck={true}
							onJump={(id) => jumped.push(id)}
							onStageJump={(sec) => staged.push(sec.id)}
							onClose={() => {}}
						/>
					</InteractionLayersProvider>,
				);
			});
			assert.ok(dom.rootEl.querySelector('[data-testid="paper-outline-guard-notice"]'));
			await act(async () => {
				appBtn.click();
			});
			assert.deepEqual(jumped, ["app-a"], "must not jump while check is pending");
			assert.deepEqual(staged, ["app-a", "app-a"]);

			await act(async () => {
				root.unmount();
			});
		} finally {
			dom.cleanup();
		}
	});

	it("renders top-bar PaperOpenFolderButton and PaperOutlineDrawer archive folder bar with open, copy, and fallbackCopy", async () => {
		const dirPath = "/data/mineru-cache/Attention Is All You Need";
		assert.equal(
			paperLocalDirPath({
				source: { kind: "mineru-cache", cacheKey: `${"a".repeat(64)}_standard` },
				status: "ready",
				artifacts: { markdownPath: `${dirPath}/Attention Is All You Need.md` },
			}),
			dirPath,
		);
		assert.equal(
			paperLocalDirPath({
				source: { kind: "pdf", sourcePath: "/tmp/raw.pdf" },
				status: "parsing",
			}),
			undefined,
		);

		const dom = installDom();
		const prevFetch = globalThis.fetch;
		const prevClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator ?? {}, "clipboard");
		const copied: string[] = [];
		const requests: Array<{ url: string; body: unknown }> = [];
		let returnFallback = false;

		Object.defineProperty(globalThis.navigator, "clipboard", {
			configurable: true,
			value: {
				writeText: async (text: string) => {
					copied.push(text);
				},
			},
		});
		globalThis.fetch = (async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
			if (returnFallback) {
				return new Response(
					JSON.stringify({ ok: false, fallbackCopy: true, dirPath, error: "Remote client" }),
					{ status: 403, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(JSON.stringify({ ok: true, dirPath }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;

		try {
			const root = createRoot(dom.rootEl);

			await act(async () => {
				root.render(
					<InteractionLayersProvider>
						<div>
							<PaperOpenFolderButton chatId="chat_paper_1" dirPath={dirPath} />
							<PaperOutlineDrawer
								outline={SAMPLE_OUTLINE}
								statuses={SAMPLE_STATUSES}
								chatId="chat_paper_1"
								paperDirPath={dirPath}
								busy={false}
								hasPendingCheck={false}
								onJump={() => {}}
								onStageJump={() => {}}
								onClose={() => {}}
							/>
						</div>
					</InteractionLayersProvider>,
				);
			});

			const topBtn = dom.rootEl.querySelector<HTMLButtonElement>('[data-testid="paper-topbar-open-folder"]');
			assert.ok(topBtn);
			assert.match(topBtn.getAttribute("title") ?? "", /Attention Is All You Need/);
			assert.equal(topBtn.getAttribute("aria-label"), "打开解析文件夹");

			await act(async () => {
				topBtn.click();
				await Promise.resolve();
			});
			assert.equal(requests[0]?.url, "/api/mineru/open-folder");
			assert.deepEqual(requests[0]?.body, { chatId: "chat_paper_1" });

			const drawerPath = dom.rootEl.querySelector('[data-testid="paper-outline-dir-path"]');
			assert.ok(drawerPath);
			assert.match(drawerPath.textContent ?? "", /Attention Is All You Need/);

			const drawerCopyBtn = dom.rootEl.querySelector<HTMLButtonElement>('[data-testid="paper-outline-copy-path"]');
			assert.ok(drawerCopyBtn);
			await act(async () => {
				drawerCopyBtn.click();
				await Promise.resolve();
			});
			assert.equal(copied[0], dirPath);

			returnFallback = true;
			const drawerOpenBtn = dom.rootEl.querySelector<HTMLButtonElement>('[data-testid="paper-outline-open-folder"]');
			assert.ok(drawerOpenBtn);
			await act(async () => {
				drawerOpenBtn.click();
				await Promise.resolve();
			});
			assert.deepEqual(requests[1]?.body, { chatId: "chat_paper_1" });
			assert.equal(copied[1], dirPath);
			const statusText = dom.rootEl.querySelector('[data-testid="paper-outline-folder-status"]')?.textContent ?? "";
			assert.match(statusText, /已复制路径/);

			// Top-bar PaperOpenFolderButton also shows visible inline status on fallbackCopy without hovering
			assert.equal(dom.rootEl.querySelector('[data-testid="paper-topbar-folder-status"]'), null);
			await act(async () => {
				topBtn.click();
				await Promise.resolve();
			});
			const topStatusEl = dom.rootEl.querySelector('[data-testid="paper-topbar-folder-status"]');
			assert.ok(topStatusEl);
			assert.equal(topStatusEl.getAttribute("role"), "status");
			assert.match(topStatusEl.textContent ?? "", /已复制路径/);

			// Succeeding on a subsequent click clears the inline status pill
			returnFallback = false;
			await act(async () => {
				topBtn.click();
				await Promise.resolve();
			});
			assert.equal(dom.rootEl.querySelector('[data-testid="paper-topbar-folder-status"]'), null);

			await act(async () => {
				root.unmount();
			});
		} finally {
			globalThis.fetch = prevFetch;
			if (prevClipboard) Object.defineProperty(globalThis.navigator, "clipboard", prevClipboard);
			dom.cleanup();
		}
	});

	it("opts back into pointer-events and participates in the interaction layer z-stack inside SurfaceRegion", async () => {
		const dom = installDom();
		const g = globalThis as Record<string, unknown>;
		const prevElement = g.Element;
		const prevEvent = g.Event;
		g.Element = dom.rootEl.ownerDocument.defaultView!.Element;
		g.Event = dom.rootEl.ownerDocument.defaultView!.Event;

		try {
			const jumped: string[] = [];
			let closes = 0;

			function Harness() {
				const bodyRef = useRef<HTMLDivElement>(null);
				const target = usePageSurfaceBoundary({ active: true, viewKey: "paper-test", bodyRef });
				return (
					<div ref={bodyRef} className="relative flex min-h-0 flex-1">
						<div data-testid="paper-transcript">Transcript</div>
						<SurfaceRegion target={target}>
							<PaperOutlineDrawer
								outline={SAMPLE_OUTLINE}
								statuses={SAMPLE_STATUSES}
								busy={false}
								hasPendingCheck={false}
								onJump={(id) => jumped.push(id)}
								onStageJump={() => {}}
								onClose={() => {
									closes += 1;
								}}
							/>
						</SurfaceRegion>
					</div>
				);
			}

			const root = createRoot(dom.rootEl);
			await act(async () => {
				root.render(
					<InteractionLayersProvider>
						<Harness />
					</InteractionLayersProvider>,
				);
			});

			const region = dom.rootEl.querySelector<HTMLElement>("[data-session-surface-region]");
			const drawer = dom.rootEl.querySelector<HTMLElement>('[data-testid="paper-outline-drawer"]');
			const closeBtn = dom.rootEl.querySelector<HTMLButtonElement>('[data-testid="paper-outline-close"]');
			const sectionBtn = dom.rootEl.querySelector<HTMLButtonElement>('[data-testid="paper-outline-section-method"]');
			assert.ok(region && drawer && closeBtn && sectionBtn);

			assert.ok(region.classList.contains("pointer-events-none"), "SurfaceRegion remains pointer-events-none");
			const closePointerOwner = closeBtn.closest<HTMLElement>(".pointer-events-auto");
			const sectionPointerOwner = sectionBtn.closest<HTMLElement>(".pointer-events-auto");
			assert.ok(closePointerOwner && region.contains(closePointerOwner), "close button opts into pointer-events-auto inside SurfaceRegion");
			assert.ok(sectionPointerOwner && region.contains(sectionPointerOwner), "section button opts into pointer-events-auto inside SurfaceRegion");
			assert.ok(!drawer.closest("[inert]"), "drawer is not marked inert");
			assert.ok(Number(drawer.style.zIndex) > 100, `drawer participates in ordered layer stack (got zIndex=${drawer.style.zIndex || "<unset>"})`);

			await act(async () => {
				sectionBtn.click();
			});
			assert.deepEqual(jumped, ["method"]);

			await act(async () => {
				closeBtn.click();
			});
			assert.equal(closes, 1);

			await act(async () => {
				root.unmount();
			});
		} finally {
			g.Element = prevElement;
			g.Event = prevEvent;
			dom.cleanup();
		}
	});

	it("locates existing explanation on visited/current section click (even when busy) and exposes re-explain button", async () => {
		const dom = installDom();
		try {
			const located: string[] = [];
			const jumped: string[] = [];
			const staged: string[] = [];
			const sectionMessageIds = new Map<string, string>([
				["intro", "msg-intro"],
				["method-attn", "msg-attn"],
			]);
			const root = createRoot(dom.rootEl);

			await act(async () => {
				root.render(
					<InteractionLayersProvider>
						<PaperOutlineDrawer
							outline={SAMPLE_OUTLINE}
							statuses={SAMPLE_STATUSES}
							sectionMessageIds={sectionMessageIds}
							busy={false}
							hasPendingCheck={false}
							onLocate={(id) => located.push(id)}
							onJump={(id) => jumped.push(id)}
							onStageJump={(sec) => staged.push(sec.id)}
							onClose={() => {}}
						/>
					</InteractionLayersProvider>,
				);
			});

			const introBtn = dom.rootEl.querySelector('[data-testid="paper-outline-section-intro"]') as HTMLButtonElement;
			const introReexplainBtn = dom.rootEl.querySelector('[data-testid="paper-outline-reexplain-intro"]') as HTMLButtonElement;
			assert.ok(introBtn && introReexplainBtn, "visited row should render locate button and re-explain button");
			assert.equal(
				dom.rootEl.querySelector('[data-testid="paper-outline-reexplain-app-a"]'),
				null,
				"upcoming row should not render re-explain button",
			);

			await act(async () => {
				introBtn.click();
			});
			assert.deepEqual(located, ["intro"]);
			assert.equal(jumped.length, 0);

			await act(async () => {
				introReexplainBtn.click();
			});
			assert.deepEqual(jumped, ["intro"]);

			// Busy / pending check should still allow locating existing explanation directly
			await act(async () => {
				root.render(
					<InteractionLayersProvider>
						<PaperOutlineDrawer
							outline={SAMPLE_OUTLINE}
							statuses={SAMPLE_STATUSES}
							sectionMessageIds={sectionMessageIds}
							busy={true}
							hasPendingCheck={true}
							onLocate={(id) => located.push(id)}
							onJump={(id) => jumped.push(id)}
							onStageJump={(sec) => staged.push(sec.id)}
							onClose={() => {}}
						/>
					</InteractionLayersProvider>,
				);
			});

			await act(async () => {
				introBtn.click();
			});
			assert.deepEqual(located, ["intro", "intro"], "locating visited section should work while busy/pending");
			assert.equal(staged.length, 0);

			await act(async () => {
				introReexplainBtn.click();
			});
			assert.deepEqual(staged, ["intro"], "re-explain while busy should stage into composer");

			await act(async () => {
				root.unmount();
			});
		} finally {
			dom.cleanup();
		}
	});
});

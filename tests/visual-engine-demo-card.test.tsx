import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { DemoOutputCard } from "../components/artifacts/demo-card.tsx";
import { DemoOverlay, SessionMermaidContext, type SessionDemo } from "../components/session-overlay.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";

function withDom(fn: (rootEl: HTMLElement, win: Window & typeof globalThis) => Promise<void>) {
	const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
	const prevWin = globalThis.window;
	const prevDoc = globalThis.document;
	(globalThis as Record<string, unknown>).window = dom.window;
	(globalThis as Record<string, unknown>).document = dom.document;
	(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
	const rootEl = dom.document.getElementById("root")!;
	return fn(rootEl, dom.window as unknown as Window & typeof globalThis).finally(() => {
		(globalThis as Record<string, unknown>).window = prevWin;
		(globalThis as Record<string, unknown>).document = prevDoc;
	});
}

describe("Visual Engine — DemoOutputCard & DemoOverlay", () => {
	it("injects declared lh-visual-kit + CSP into srcDoc and omits legacy invert toggle for themeAware demos", () => {
		const html = renderToStaticMarkup(
			<DemoOutputCard
				output={{
					title: "Pendulum",
					html: "<!doctype html><html><head></head><body><div id='app'></div></body></html>",
					tested: true,
					kits: ["lh-visual-kit"],
					themeAware: true,
				}}
			/>,
		);
		assert.match(html, /sandbox="allow-scripts"/);
		assert.match(html, /data-testid="demo-reset"/);
		assert.match(html, /data-testid="demo-download"/);
		assert.doesNotMatch(html, /Invert demo brightness/, "theme-aware demos sync natively instead of using invert filter");
		assert.match(html, /data-lh-kit=(?:"|&quot;)lh-visual-kit(?:"|&quot;)/);
		assert.match(html, /connect-src &#x27;none&#x27;|connect-src 'none'/);
	});

	it("preserves legacy brightness invert toggle for historical demos without themeAware metadata", () => {
		const html = renderToStaticMarkup(
			<DemoOutputCard
				output={{
					title: "Legacy",
					html: "<!doctype html><html><body><p>Old</p></body></html>",
					tested: true,
				}}
				initialInverted={true}
			/>,
		);
		assert.match(html, /Invert demo brightness/);
		assert.match(html, /invert\(1\) hue-rotate\(180deg\)/);
		assert.match(html, /data-testid="demo-reset"/);
	});

	it("supports one-click reset and fullscreen expansion via SessionMermaidContext + DemoOverlay", async () => {
		await withDom(async (rootEl) => {
			let openedDemo: SessionDemo | undefined;
			const root = createRoot(rootEl);

			await act(async () => {
				root.render(
					<SessionMermaidContext.Provider
						value={{
							openMermaid: () => {},
							openFigure: () => {},
							openDemo: (demo) => {
								openedDemo = demo;
							},
						}}
					>
						<DemoOutputCard
							output={{
								title: "Wave Interference",
								html: "<!doctype html><html><head></head><body><div id='wave'></div></body></html>",
								tested: true,
								kits: ["lh-visual-kit"],
								themeAware: true,
							}}
						/>
					</SessionMermaidContext.Provider>,
				);
			});

			const iframeBefore = rootEl.querySelector('[data-testid="demo-iframe"]') as HTMLIFrameElement | null;
			assert.ok(iframeBefore, "sandboxed iframe should render");

			const resetBtn = rootEl.querySelector('[data-testid="demo-reset"]') as HTMLButtonElement | null;
			assert.ok(resetBtn, "reset button should render");
			await act(async () => {
				resetBtn.click();
			});
			const iframeAfter = rootEl.querySelector('[data-testid="demo-iframe"]') as HTMLIFrameElement | null;
			assert.ok(iframeAfter, "iframe should still be present after reset");
			assert.notEqual(iframeAfter, iframeBefore, "clicking reset should remount the sandboxed iframe");

			const openBtn = rootEl.querySelector('[data-testid="demo-open"]') as HTMLButtonElement | null;
			assert.ok(openBtn, "fullscreen button should render when SessionMermaidContext provides openDemo");
			await act(async () => {
				openBtn.click();
			});
			assert.ok(openedDemo, "openDemo should be called");
			assert.equal(openedDemo.title, "Wave Interference");
			assert.match(openedDemo.srcDoc, /data-lh-kit="lh-visual-kit"/);

			let closed = false;
			await act(async () => {
				root.render(
					<InteractionLayersProvider>
						<DemoOverlay demo={openedDemo!} onClose={() => { closed = true; }} />
					</InteractionLayersProvider>,
				);
			});
			assert.ok(rootEl.querySelector('[data-testid="demo-overlay"]'), "DemoOverlay should render");
			const closeBtn = rootEl.querySelector('[data-testid="demo-overlay-close"]') as HTMLButtonElement | null;
			assert.ok(closeBtn, "DemoOverlay close button should render");
			await act(async () => {
				closeBtn.click();
			});
			assert.equal(closed, true);

			await act(async () => {
				root.unmount();
			});
		});
	});

	it("disables download and fullscreen while heavy kits are loading and surfaces failed kit fetch cleanly", async () => {
		const originalFetch = globalThis.fetch;
		try {
			await withDom(async (rootEl) => {
				let rejectFetch!: (reason?: unknown) => void;
				globalThis.fetch = (() =>
					new Promise((_, reject) => {
						rejectFetch = reject;
					})) as typeof fetch;

				const root = createRoot(rootEl);
				await act(async () => {
					root.render(
						<SessionMermaidContext.Provider
							value={{
								openMermaid: () => {},
								openFigure: () => {},
								openDemo: () => {},
							}}
						>
							<DemoOutputCard
								output={{
									title: "ELK Graph",
									html: "<!doctype html><html><head></head><body><div id='g'></div></body></html>",
									tested: true,
									kits: ["elk"],
								}}
							/>
						</SessionMermaidContext.Provider>,
					);
				});

				const dlPending = rootEl.querySelector('[data-testid="demo-download"]') as HTMLButtonElement | null;
				const openPending = rootEl.querySelector('[data-testid="demo-open"]') as HTMLButtonElement | null;
				assert.ok(dlPending?.disabled, "download button should be disabled while kits are loading");
				assert.ok(openPending?.disabled, "fullscreen button should be disabled while kits are loading");
				assert.equal(rootEl.querySelector('[data-testid="demo-iframe"]'), null, "iframe should not mount while kits are loading");

				await act(async () => {
					rejectFetch(new Error("offline kit 500"));
					await new Promise((r) => setTimeout(r, 10));
				});

				const dlFailed = rootEl.querySelector('[data-testid="demo-download"]') as HTMLButtonElement | null;
				const openFailed = rootEl.querySelector('[data-testid="demo-open"]') as HTMLButtonElement | null;
				assert.ok(dlFailed?.disabled, "download button must remain disabled when kit fetch fails");
				assert.ok(openFailed?.disabled, "fullscreen button must remain disabled when kit fetch fails");
				assert.equal(rootEl.querySelector('[data-testid="demo-iframe"]'), null, "iframe must not mount when kit fetch fails");
				const errEl = rootEl.querySelector('[data-testid="demo-kit-error"]');
				assert.ok(errEl, "kit fetch error should be surfaced cleanly");
				assert.match(errEl.textContent ?? "", /offline kit 500/);

				globalThis.fetch = (async () =>
					new Response(JSON.stringify({ bundles: { elk: { js: "window.ELK=function(){};" } } }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					})) as typeof fetch;

				await act(async () => {
					root.render(
						<SessionMermaidContext.Provider
							value={{
								openMermaid: () => {},
								openFigure: () => {},
								openDemo: () => {},
							}}
						>
							<DemoOutputCard
								output={{
									title: "ELK Graph Reload",
									html: "<!doctype html><html><head></head><body><div id='g'></div></body></html>",
									tested: true,
									kits: ["elk"],
								}}
							/>
						</SessionMermaidContext.Provider>,
					);
					await new Promise((r) => setTimeout(r, 10));
				});

				const dlReady = rootEl.querySelector('[data-testid="demo-download"]') as HTMLButtonElement | null;
				const openReady = rootEl.querySelector('[data-testid="demo-open"]') as HTMLButtonElement | null;
				assert.equal(dlReady?.disabled, false, "download button should enable once kits load");
				assert.equal(openReady?.disabled, false, "fullscreen button should enable once kits load");
				assert.ok(rootEl.querySelector('[data-testid="demo-iframe"]'), "iframe should mount once kits load");

				await act(async () => {
					root.unmount();
				});
			});
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

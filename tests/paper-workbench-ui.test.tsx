/**
 * Frontend seam tests for PaperWorkbench, StructuredBilingualReader, and compact locator bars (Ticket 01).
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
	const scrollCalls: Array<{ target: unknown; args: unknown[] }> = [];
	const origProto = dom.HTMLElement.prototype as unknown as {
		scrollIntoView?: (...args: unknown[]) => void;
	};
	origProto.scrollIntoView = function (this: unknown, ...args: unknown[]) {
		scrollCalls.push({ target: this, args });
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
		scrollCalls,
		restore: () => Object.assign(globalThis, prev),
	};
}

const SAMPLE_DOC = {
	title: "Attention Is All You Need",
	pageCount: 2,
	hasPdf: true,
	bilingual: true,
	sections: [
		{ id: "sec-1", title: "1 Introduction", depth: 2, pageStart: 1, pageEnd: 1, paragraphStart: 1, paragraphEnd: 3, images: [] },
	],
	paragraphs: [
		{ index: 1, id: "p1", page: 1, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "## 1 Introduction", images: [] },
		{ index: 2, id: "p2", page: 1, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "Recurrent models factor computation.", images: [] },
		{ index: 3, id: "p3", page: 2, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "Formula: $$E=mc^2$$", images: [] },
	],
	translations: {
		p2: "循环模型将计算分解。",
	},
};

const SAMPLE_MESSAGES: LhViewMessage[] = [
	{
		id: "msg_a1",
		role: "assistant",
		parts: [
			{
				type: "tool-paper_bilingual_excerpt",
				toolCallId: "call_ex_1",
				state: "output-available",
				input: { paragraphStart: 2, paragraphEnd: 3 },
				output: {
					paragraphStart: 2,
					paragraphEnd: 3,
					pageStart: 1,
					pageEnd: 2,
					sectionTitle: "1 Introduction",
					bilingual: true,
					items: [
						{ id: "p2", page: 1, original: "Recurrent models factor computation.", translation: "循环模型将计算分解。" },
						{ id: "p3", page: 2, original: "Formula: $$E=mc^2$$", translation: "公式：$$E=mc^2$$" },
					],
				},
			} as never,
			{ type: "text", text: "这里是精读拆解内容。" },
		],
	},
];

describe("PaperWorkbench & StructuredBilingualReader (Ticket 01)", () => {
	it("renders 52/48 split workbench, persists resize/collapse, backfills translations, and links locator bar to left pane", async () => {
		const { dom, storageMap, scrollCalls, restore } = installDom({ innerWidth: 1280 });
		globalThis.fetch = (async () =>
			new Response(JSON.stringify(SAMPLE_DOC), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})) as typeof fetch;

		let root: ReturnType<typeof createRoot> | null = null;
		try {
			
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const { BilingualExcerptCard } = await import("../components/artifacts/bilingual-excerpt-card.tsx");

			const container = dom.document.getElementById("root")!;
			root = createRoot(container);
			await act(async () => {
				root!.render(
					<PaperWorkbench
						chatId="chat_1"
						paperState={{ source: { kind: "pdf", sourcePath: "/tmp/a.pdf", label: "a.pdf" }, status: "ready" }}
						messages={SAMPLE_MESSAGES}
					>
						<div data-testid="right-transcript">
							<BilingualExcerptCard
								part={{
									type: "tool-paper_bilingual_excerpt",
									state: "output-available",
									toolCallId: "call_ex_1",
									sourceMessageId: "msg_a1",
									output: (SAMPLE_MESSAGES[0]!.parts[0] as { output: unknown }).output,
								} as never}
							/>
							<div data-testid="dock-in-right">Composer Dock</div>
						</div>
					</PaperWorkbench>,
				);
			});

			const workbench = container.querySelector('[data-testid="paper-workbench"]');
			assert.ok(workbench, "PaperWorkbench should mount");

			const leftPane = container.querySelector('[data-testid="paper-workbench-left"]') as HTMLElement | null;
			const rightPane = container.querySelector('[data-testid="paper-workbench-right"]') as HTMLElement | null;
			assert.ok(leftPane && rightPane);
			assert.equal(leftPane.style.width, "52%");
			assert.ok(rightPane.querySelector('[data-testid="dock-in-right"]'), "Dock must be inside right pane");
			assert.equal(leftPane.querySelector('[data-testid="dock-in-right"]'), null);

			// Right pane renders compact locator bar instead of 2-column Bilingual Excerpt card
			const locator = rightPane.querySelector('[data-testid="paper-excerpt-locator"]') as HTMLButtonElement | null;
			assert.ok(locator, "Should render compact locator bar in right pane");
			assert.equal(rightPane.querySelector('[data-testid="bilingual-excerpt-card"]'), null);
			assert.match(locator.textContent ?? "", /1 Introduction/);
			assert.match(locator.textContent ?? "", /¶2–3/);

			// Left pane renders all paragraphs + backfilled translation for p3 from messages
			assert.ok(leftPane.querySelector('[data-paper-paragraph-id="p1"]'));
			assert.ok(leftPane.querySelector('[data-paper-paragraph-id="p2"]'));
			assert.ok(leftPane.querySelector('[data-paper-paragraph-id="p3"]'));
			assert.match(leftPane.textContent ?? "", /循环模型将计算分解。/);
			assert.match(leftPane.textContent ?? "", /公式：/);

			// Bilingual mode toggle: 双语 / 仅原文 / 仅译文
			const origBtn = leftPane.querySelector('[data-testid="paper-mode-original"]') as HTMLButtonElement | null;
			const transBtn = leftPane.querySelector('[data-testid="paper-mode-translation"]') as HTMLButtonElement | null;
			const biBtn = leftPane.querySelector('[data-testid="paper-mode-bilingual"]') as HTMLButtonElement | null;
			assert.ok(origBtn && transBtn && biBtn);

			await act(async () => {
				origBtn.click();
			});
			assert.equal(leftPane.querySelector('[data-paper-translation-id="p2"]'), null);

			await act(async () => {
				biBtn.click();
			});
			assert.ok(leftPane.querySelector('[data-paper-translation-id="p2"]'));

			// Clicking locator scrolls & pulse-highlights p2
			await act(async () => {
				locator.click();
			});
			assert.ok(scrollCalls.length > 0, "Clicking locator should scroll target paragraph into view");
			assert.equal(
				leftPane.querySelector('[data-paper-paragraph-id="p2"]')?.getAttribute("data-paper-pulse"),
				"true",
			);

			// Collapse & persist preference
			const collapseBtn = container.querySelector('[data-testid="paper-workbench-collapse-left"]') as HTMLButtonElement | null;
			assert.ok(collapseBtn);
			await act(async () => {
				collapseBtn.click();
			});
			assert.equal(storageMap.get("lh-paper-workbench-collapsed"), "true");
			assert.equal(container.querySelector('[data-testid="paper-workbench-left"]'), null);

			const expandBtn = container.querySelector('[data-testid="paper-workbench-expand-left"]') as HTMLButtonElement | null;
			assert.ok(expandBtn);
			await act(async () => {
				expandBtn.click();
			});
			assert.equal(storageMap.get("lh-paper-workbench-collapsed"), "false");
			assert.ok(container.querySelector('[data-testid="paper-workbench-left"]'));

					} finally {
			if (root) {
				await act(async () => {
					root!.unmount();
				});
			}
			restore();
		}
	});

	it("switches to two-tab mode below 960px and jumps to 论文 tab on locator click, and hides bilingual toggle for same-language papers", async () => {
		const { dom, restore } = installDom({ innerWidth: 720 });
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ ...SAMPLE_DOC, bilingual: false, translations: {} }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})) as typeof fetch;

		let root: ReturnType<typeof createRoot> | null = null;
		try {
			
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const { BilingualExcerptCard } = await import("../components/artifacts/bilingual-excerpt-card.tsx");

			const container = dom.document.getElementById("root")!;
			root = createRoot(container);
			await act(async () => {
				root!.render(
					<PaperWorkbench
						chatId="chat_2"
						paperState={{ source: { kind: "pdf", sourcePath: "/tmp/zh.pdf", label: "zh.pdf" }, status: "ready" }}
						messages={[]}
					>
						<div data-testid="right-transcript">
							<BilingualExcerptCard
								part={{
									type: "tool-paper_bilingual_excerpt",
									state: "output-available",
									toolCallId: "call_ex_zh",
									sourceMessageId: "msg_a1",
									output: {
										paragraphStart: 2,
										paragraphEnd: 2,
										pageStart: 1,
										pageEnd: 1,
										sectionTitle: "1 引言",
										bilingual: false,
										items: [{ id: "p2", page: 1, original: "本文提出一种新方法。" }],
									},
								} as never}
							/>
						</div>
					</PaperWorkbench>,
				);
			});

			const tabs = container.querySelector('[data-testid="paper-narrow-tabs"]');
			assert.ok(tabs, "Should render narrow segmented tabs below 960px");
			// Default tab in narrow mode is 精读 (chat) so learner sees conversation/locator
			const locator = container.querySelector('[data-testid="paper-excerpt-locator"]') as HTMLButtonElement | null;
			assert.ok(locator);

			await act(async () => {
				locator.click();
			});
			// Clicking locator switches to 论文 tab and hides bilingual mode toggle for same-language paper
			assert.ok(container.querySelector('[data-paper-paragraph-id="p2"]'));
			assert.equal(container.querySelector('[data-testid="paper-bilingual-mode-toggle"]'), null);

					} finally {
			if (root) {
				await act(async () => {
					root!.unmount();
				});
			}
			restore();
		}
	});

	it("persists resizer drag width to localStorage and Chat mounts PaperWorkbench only for ready Paper sessions", async () => {
		const { dom, storageMap, restore } = installDom({ innerWidth: 1280 });
		// Provide minimal browser APIs needed by Chat in linkedom
		class MockEventSource {
			addEventListener() {}
			removeEventListener() {}
			close() {}
		}
		Object.assign(globalThis, {
			EventSource: MockEventSource,
			matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
			IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
			requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
			cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
		});
		(dom.HTMLElement.prototype as unknown as { getAnimations?: () => unknown[] }).getAnimations = () => [];
		const mockLocation = { hash: "", pathname: "/c/test", search: "", href: "http://localhost/c/test" };
		(globalThis as Record<string, unknown>).location = mockLocation;
		Object.assign(dom.window, {
			location: mockLocation,
			EventSource: MockEventSource,
			matchMedia: (globalThis as Record<string, unknown>).matchMedia,
		});
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/paper/document")) {
				return new Response(JSON.stringify(SAMPLE_DOC), { status: 200, headers: { "Content-Type": "application/json" } });
			}
			if (url.includes("/api/plugins")) {
				return new Response(JSON.stringify({ plugins: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
			}
			return new Response(JSON.stringify({ providers: [{ id: "openrouter", name: "OpenRouter", keyPresent: true }], models: [], chats: [], jobs: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
		}) as typeof fetch;

		let root: ReturnType<typeof createRoot> | null = null;
		try {
			
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const { Chat } = await import("../components/chat.tsx");
			const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
			const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
			const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
			const { ServerEventsProvider } = await import("../components/server-events.tsx");
			const router = { bfcacheId: "test", back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
			const { PluginsProvider } = await import("../components/plugins.tsx");
			const { AppearanceProvider } = await import("../components/settings/appearance.tsx");
			const { SettingsDialogProvider } = await import("../components/settings/settings-dialog.tsx");
			const { DEFAULT_THEME } = await import("../src/core/themes.ts");
			const { SidebarProvider } = await import("../components/sidebar.tsx");
			const { ActivityProvider } = await import("../components/activity-dock.tsx");
			const wrapChat = (node: React.ReactNode) => (
				<AppRouterContext.Provider value={router}><PathnameContext.Provider value="/c/test"><ServerEventsProvider connect={() => ({ onEvent: () => () => {}, onOpen: () => () => {}, close: () => {} }) as never}>
					<PluginsProvider>
						<AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}>
							<SidebarProvider>
								<ActivityProvider>
									<InteractionLayersProvider><SettingsDialogProvider>{node}</SettingsDialogProvider></InteractionLayersProvider>
								</ActivityProvider>
							</SidebarProvider>
						</AppearanceProvider>
					</PluginsProvider>
				</ServerEventsProvider></PathnameContext.Provider></AppRouterContext.Provider>
			);

			// 1. Resizer drag updates width & localStorage
			const container = dom.document.getElementById("root")!;
			root = createRoot(container);
			await act(async () => {
				root!.render(
					<PaperWorkbench
						chatId="chat_drag"
						paperState={{ source: { kind: "pdf", sourcePath: "/tmp/a.pdf", label: "a.pdf" }, status: "ready" }}
						messages={[]}
					>
						<div>Right</div>
					</PaperWorkbench>,
				);
			});

			const wb = container.querySelector('[data-testid="paper-workbench"]') as HTMLElement;
			wb.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 800, right: 1000, bottom: 800, x: 0, y: 0, toJSON: () => ({}) });
			const resizer = container.querySelector('[data-testid="paper-workbench-resizer"]') as HTMLElement;
			assert.ok(resizer);

			await act(async () => {
				resizer.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
				const moveEv = new dom.window.Event("pointermove", { bubbles: true }) as unknown as { clientX: number };
				moveEv.clientX = 600;
				dom.window.dispatchEvent(moveEv as unknown as Event);
				dom.window.dispatchEvent(new dom.window.Event("pointerup", { bubbles: true }));
			});
			assert.equal(storageMap.get("lh-paper-workbench-split"), "60");
			assert.equal((container.querySelector('[data-testid="paper-workbench-left"]') as HTMLElement).style.width, "60%");

			// 2. Teach session does NOT mount PaperWorkbench
			await act(async () => {
				root!.render(
					wrapChat(<Chat key="teach_1" chatId="teach_1" title="Teach" initialMessages={[]} kind="teach" />),
				);
			});
			assert.equal(container.querySelector('[data-testid="paper-workbench"]'), null);

			// 3. Paper parsing session renders status banner and does NOT mount PaperWorkbench
			await act(async () => {
				root!.render(
					wrapChat(<Chat key="paper_parsing" chatId="paper_parsing" title="Parsing" initialMessages={[]} kind="paper" initialPaper={{ source: { kind: "pdf", sourcePath: "/tmp/a.pdf", label: "a.pdf" }, status: "parsing" }} />),
				);
			});
			assert.equal(container.querySelector('[data-testid="paper-workbench"]'), null);
			assert.ok(container.querySelector('[data-testid="paper-parsing-banner"]'));

			// 4. Paper ready session mounts PaperWorkbench with Dock inside right pane
			await act(async () => {
				root!.render(
					wrapChat(<Chat key="paper_ready" chatId="paper_ready" initialConfigured={true} title="Ready Paper" initialMessages={[]} kind="paper" initialPaper={{ source: { kind: "pdf", sourcePath: "/tmp/a.pdf", label: "a.pdf" }, status: "ready", artifacts: { markdownPath: "/tmp/a.md" } }} />),
				);
			});
			assert.ok(container.querySelector('[data-testid="paper-workbench"]'));
			const rightPane = container.querySelector('[data-testid="paper-workbench-right"]');
			const leftPane = container.querySelector('[data-testid="paper-workbench-left"]');
			assert.ok(rightPane && leftPane);
			assert.ok(rightPane.querySelector('[data-dock-viewport]'), "DockOverlay should live inside right pane");
			assert.equal(leftPane.querySelector('[data-dock-viewport]'), null, "Left pane must not contain DockOverlay");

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
/**
 * Paper section-threads frontend UI integration tests (Ticket 01).
 * Mounts top-level <Chat> in linkedom + React with mocked fetch and verifies:
 * - Persistent compact section switcher bar inside PaperWorkbench right pane (2-pane layout)
 * - Hierarchical tree directory (overview, non-clickable parent groups, clickable leaves, appendix badge, synthesis)
 * - Unread empty-state preview (no auto-LLM on click, explicit start button & direct composer question)
 * - Section-scoped follow-up & activeSectionId persistence/restore
 * - Legacy single-stream paper & teach zero regression
 */

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import type { PaperSessionState } from "../src/core/contracts/chat.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function installDom() {
	const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
	const storageMap = new Map<string, string>();
	const localStorageMock = {
		getItem: (k: string) => storageMap.get(k) ?? null,
		setItem: (k: string, v: string) => storageMap.set(k, v),
		removeItem: (k: string) => storageMap.delete(k),
		clear: () => storageMap.clear(),
	};
	const origProto = dom.HTMLElement.prototype as unknown as {
		scrollIntoView?: (...args: unknown[]) => void;
		getAnimations?: () => unknown[];
	};
	origProto.scrollIntoView = () => {};
	origProto.getAnimations = () => [];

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
		Event: globalThis.Event,
		CustomEvent: globalThis.CustomEvent,
		requestAnimationFrame: globalThis.requestAnimationFrame,
		cancelAnimationFrame: globalThis.cancelAnimationFrame,
	};

	class MockResizeObserver {
		observe() {}
		unobserve() {}
		disconnect() {}
	}

	const mockLocation = { hash: "", pathname: "/c/test", search: "", href: "http://localhost/c/test" };
	(globalThis as Record<string, unknown>).location = mockLocation;
	Object.assign(dom.window, {
		location: mockLocation,
		innerWidth: 1280,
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
		Event: dom.window.Event,
		CustomEvent: dom.window.CustomEvent,
		requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number,
		cancelAnimationFrame: (id: number) => clearTimeout(id),
	});

	return {
		dom,
		restore: () => Object.assign(globalThis, prev),
	};
}

function makeMsg(id: string, role: "user" | "assistant", text: string): LhMessage {
	if (role === "user") {
		return { id, role: "user", content: text, timestamp: Date.now() };
	}
	return {
		id,
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function makeSectionedPaper(activeSectionId = "overview"): PaperSessionState {
	return {
		source: { kind: "mineru-cache", cacheKey: "c".repeat(64) + "_standard", label: "paper.pdf" },
		status: "ready",
		artifacts: { markdownPath: "/tmp/paper.md", pageCount: 3 },
		sectionMode: "threads",
		activeSectionId,
		outline: {
			version: 1,
			sections: [
				{ id: "abstract", title: "Abstract", depth: 1, pageStart: 1, pageEnd: 1 },
				{ id: "method", title: "2 Method", depth: 1, pageStart: 2, pageEnd: 3 },
				{ id: "method-encoder", title: "2.1 Encoder", depth: 2, parentId: "method", pageStart: 2, pageEnd: 2 },
				{ id: "app-a", title: "Appendix A Proofs", depth: 1, pageStart: 3, pageEnd: 3, source: "appendix" },
			],
		},
		sections: {
			overview: {
				sectionId: "overview",
				updatedAt: new Date().toISOString(),
				messages: [
					makeMsg("u1", "user", "Start overview"),
					makeMsg("a1", "assistant", "Overview explanation content."),
				],
			},
			abstract: {
				sectionId: "abstract",
				updatedAt: new Date().toISOString(),
				title: "Abstract",
				pageStart: 1,
				pageEnd: 1,
				messages: [],
			},
			"method-encoder": {
				sectionId: "method-encoder",
				updatedAt: new Date().toISOString(),
				title: "2.1 Encoder",
				pageStart: 2,
				pageEnd: 2,
				messages: [],
			},
			"app-a": {
				sectionId: "app-a",
				updatedAt: new Date().toISOString(),
				title: "Appendix A Proofs",
				pageStart: 3,
				pageEnd: 3,
				source: "appendix",
				messages: [],
			},
			synthesis: {
				sectionId: "synthesis",
				updatedAt: new Date().toISOString(),
				messages: [],
			},
		},
	};
}

describe("Paper section-threads UI (Ticket 01)", () => {
	let restoreDom: (() => void) | null = null;

	afterEach(() => {
		restoreDom?.();
		restoreDom = null;
	});

	it("renders persistent compact switcher bar & directory, blocks auto-LLM on unread click with empty-state preview, and restores activeSectionId", async () => {
		const env = installDom();
		restoreDom = env.restore;
		let root: Root | null = null;

		const patchCalls: Array<{ url: string; body: unknown }> = [];
		const chatPostCalls: Array<{ url: string; body: unknown }> = [];
		const paperState = makeSectionedPaper("overview");

		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			if (url.includes("/paper/document")) {
				return Response.json({
					title: "Test Paper",
					pageCount: 3,
					hasPdf: false,
					bilingual: false,
					sections: [],
					paragraphs: [],
					figures: [],
					ignoredFigures: [],
					figureCalibration: { running: false, total: 0, completed: 0 },
					translations: {},
				});
			}
			if (url.includes("/side-chats")) {
				return Response.json({ threads: [] });
			}
			if (url.includes("/paper") && method === "PATCH") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { activeSectionId?: string };
				patchCalls.push({ url, body });
				if (body.activeSectionId) paperState.activeSectionId = body.activeSectionId;
				return Response.json({ ok: true, activeSectionId: body.activeSectionId });
			}
			if (url === "/api/chat" && method === "POST") {
				const body = JSON.parse(String(init?.body ?? "{}")) as unknown;
				chatPostCalls.push({ url, body });
				return Response.json({ ok: true });
			}
			if (url.startsWith("/api/chats/paper_sec_1")) {
				const active = paperState.activeSectionId ?? "overview";
				return Response.json({
					id: "paper_sec_1",
					title: "Test Paper",
					kind: "paper",
					paper: paperState,
					messages: paperState.sections?.[active]?.messages ?? [],
					turns: [],
					pricing: { totalCost: 0, byModel: {} },
					turnInFlight: false,
					compacting: false,
				});
			}
			return Response.json({
				plugins: [],
				providers: [{ id: "openrouter", name: "OpenRouter", keyPresent: true }],
				models: [],
				chats: [],
				jobs: [],
			});
		}) as typeof fetch;

		try {
			const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
			const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
			const router = { bfcacheId: "test", back: () => {}, forward: () => {}, refresh: () => {}, push: () => {}, replace: () => {}, prefetch: async () => {} };
			const { Chat } = await import("../components/chat.tsx");
			const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
			const { ServerEventsProvider } = await import("../components/server-events.tsx");
			const { PluginsProvider } = await import("../components/plugins.tsx");
			const { AppearanceProvider } = await import("../components/settings/appearance.tsx");
			const { SettingsDialogProvider } = await import("../components/settings/settings-dialog.tsx");
			const { DEFAULT_THEME } = await import("../src/core/themes.ts");
			const { SidebarProvider } = await import("../components/sidebar.tsx");
			const { ActivityProvider } = await import("../components/activity-dock.tsx");
			const wrapChat = (node: React.ReactNode) => (
				<AppRouterContext.Provider value={router}>
					<PathnameContext.Provider value="/c/test">
						<ServerEventsProvider connect={() => ({ onEvent: () => () => {}, onOpen: () => () => {}, close: () => {} }) as never}>
							<PluginsProvider>
								<AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}>
									<SidebarProvider>
										<ActivityProvider>
											<InteractionLayersProvider>
												<SettingsDialogProvider>{node}</SettingsDialogProvider>
											</InteractionLayersProvider>
										</ActivityProvider>
									</SidebarProvider>
								</AppearanceProvider>
							</PluginsProvider>
						</ServerEventsProvider>
					</PathnameContext.Provider>
				</AppRouterContext.Provider>
			);

			const container = env.dom.document.getElementById("root")!;
			root = createRoot(container);
			await act(async () => {
				root!.render(
					wrapChat(
						<Chat
							key="paper_sec_1"
							chatId="paper_sec_1"
							title="Test Paper"
							kind="paper"
							initialConfigured={true}
							initialPaper={paperState}
							initialMessages={paperState.sections!.overview!.messages}
						/>,
					),
				);
			});

			// 1. Two-pane workbench preserved + persistent compact switcher bar inside right pane
			const rightPane = container.querySelector('[data-testid="paper-workbench-right"]');
			assert.ok(rightPane);
			const switcher = rightPane.querySelector('[data-testid="paper-section-switcher"]');
			assert.ok(switcher, "Persistent section switcher bar should render inside right pane");
			assert.ok(switcher.textContent?.includes("全篇鸟瞰"));
			assert.ok(switcher.querySelector('[data-testid="paper-section-prev"]'));
			assert.ok(switcher.querySelector('[data-testid="paper-section-next"]'));
			await act(async () => (switcher.querySelector('[data-testid="paper-section-menu-toggle"]') as HTMLElement).click());
			assert.equal((switcher.querySelector('[data-testid="paper-section-export-button"]') as HTMLButtonElement).disabled, false);
			await act(async () => (switcher.querySelector('[data-testid="paper-section-menu-toggle"]') as HTMLElement).click());

			// 2. Open directory & verify hierarchy (non-clickable parent group, clickable leaf, appendix badge, synthesis)
			const dirToggle = switcher.querySelector('[data-testid="paper-section-directory-toggle"]') as HTMLElement;
			assert.ok(dirToggle);
			await act(async () => {
				dirToggle.click();
			});

			const directory = container.querySelector('[data-testid="paper-section-directory"]');
			assert.ok(directory, "Expanded section directory should render");
			const groupEl = directory.querySelector('[data-section-group="method"]');
			assert.ok(groupEl, "Parent group 'method' should render");
			assert.notEqual(groupEl.tagName, "BUTTON", "Parent group must not be a clickable button");
			assert.ok(directory.textContent?.includes("附录"), "Appendix badge should render");
			assert.ok(directory.querySelector('[data-section-item="synthesis"]'), "Synthesis item should render");

			// 3. Click unread leaf section "method-encoder" -> NO POST /api/chat, shows empty-state preview
			const encoderBtn = directory.querySelector('[data-section-item="method-encoder"]') as HTMLButtonElement;
			assert.ok(encoderBtn);
			await act(async () => {
				encoderBtn.click();
			});

			assert.equal(chatPostCalls.length, 0, "Clicking unread section must NOT auto-fire POST /api/chat");
			assert.equal(patchCalls.at(-1)?.body && (patchCalls.at(-1)!.body as { activeSectionId?: string }).activeSectionId, "method-encoder");
			const emptyState = container.querySelector('[data-testid="paper-section-empty-state"]');
			assert.ok(emptyState, "Unread section should render empty-state preview");
			assert.ok(emptyState.textContent?.includes("2.1 Encoder"));
			assert.ok(emptyState.textContent?.includes("2 Method"));
			assert.ok(emptyState.textContent?.includes("p. 2"));
			await act(async () => (switcher.querySelector('[data-testid="paper-section-menu-toggle"]') as HTMLElement).click());
			assert.equal((switcher.querySelector('[data-testid="paper-section-export-button"]') as HTMLButtonElement).disabled, true);
			await act(async () => (switcher.querySelector('[data-testid="paper-section-menu-toggle"]') as HTMLElement).click());

			// 4. Click "开始精读本节" -> fires POST /api/chat with sectionId: "method-encoder"
			const startBtn = emptyState.querySelector('[data-testid="paper-section-start-button"]') as HTMLButtonElement;
			assert.ok(startBtn);
			await act(async () => {
				startBtn.click();
			});
			assert.equal(chatPostCalls.length, 1);
			assert.equal((chatPostCalls[0]!.body as { sectionId?: string }).sectionId, "method-encoder");

			// 5. Remounting restores activeSectionId ("method-encoder")
			await act(async () => {
				root!.render(
					wrapChat(
						<Chat
							key="paper_sec_1_reopen"
							chatId="paper_sec_1"
							title="Test Paper"
							kind="paper"
							initialConfigured={true}
							initialPaper={makeSectionedPaper("method-encoder")}
							initialMessages={[]}
						/>,
					),
				);
			});
			const switcherAfterReopen = container.querySelector('[data-testid="paper-section-switcher"]');
			assert.ok(switcherAfterReopen?.textContent?.includes("2.1 Encoder"));

			// 6. Legacy single-stream paper & teach do NOT render section switcher
			await act(async () => {
				root!.render(
					wrapChat(
						<Chat
							key="legacy_paper"
							chatId="legacy_paper"
							title="Legacy Paper"
							kind="paper"
							initialConfigured={true}
							initialPaper={{ source: { kind: "pdf", sourcePath: "/tmp/a.pdf", label: "a.pdf" }, status: "ready", artifacts: { markdownPath: "/tmp/a.md" } }}
							initialMessages={[]}
						/>,
					),
				);
			});
			assert.equal(container.querySelector('[data-testid="paper-section-switcher"]'), null);
		} finally {
			if (root) {
				await act(async () => {
					root!.unmount();
				});
			}
		}
	});

	it("updates StatsBar context-window reading per selected section while keeping session-wide total cost", async () => {
		const env = installDom();
		restoreDom = env.restore;
		let root: Root | null = null;
		try {
			const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
			const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
			const { Chat } = await import("../components/chat.tsx");
			const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
			const { ServerEventsProvider } = await import("../components/server-events.tsx");
			const { PluginsProvider } = await import("../components/plugins.tsx");
			const { AppearanceProvider } = await import("../components/settings/appearance.tsx");
			const { SettingsDialogProvider } = await import("../components/settings/settings-dialog.tsx");
			const { DEFAULT_THEME } = await import("../src/core/themes.ts");
			const { SidebarProvider } = await import("../components/sidebar.tsx");
			const { ActivityProvider } = await import("../components/activity-dock.tsx");

			const paperState = makeSectionedPaper("overview");
			paperState.sections!.overview!.messages = [
				{
					id: "m_ov_u",
					role: "user",
					content: [{ type: "text", text: "Overview" }],
					timestamp: Date.now(),
				},
				{
					id: "m_ov_a",
					role: "assistant",
					content: [{ type: "text", text: "Overview reply" }],
					api: "openai-completions",
					provider: "openrouter",
					model: "test-model",
					usage: {
						input: 1200,
						output: 300,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 1500,
						cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				},
			];
			paperState.sections!.abstract!.messages = [
				{
					id: "m_ab_u",
					role: "user",
					content: [{ type: "text", text: "Abstract" }],
					timestamp: Date.now(),
				},
				{
					id: "m_ab_a",
					role: "assistant",
					content: [{ type: "text", text: "Abstract reply" }],
					api: "openai-completions",
					provider: "openrouter",
					model: "test-model",
					usage: {
						input: 3800,
						output: 400,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 4200,
						cost: { input: 0.03, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.04 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				},
			];

			const sessionTurns = [
				{
					id: "t1",
					messageId: "m_ov_a",
					sectionId: "overview",
					at: new Date().toISOString(),
					model: "openrouter:test-model",
					steps: [{ inputTokens: 1200, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0 }],
				},
				{
					id: "t2",
					messageId: "m_ab_a",
					sectionId: "abstract",
					at: new Date().toISOString(),
					model: "openrouter:test-model",
					steps: [{ inputTokens: 3800, outputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0 }],
				},
			];
			const sessionPricing = {
				cost: 0.06,
				unpriced: 0,
				subscription: 0,
				turnCosts: { t1: 0.02, t2: 0.04 },
			};

			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if (url === "/api/settings") {
					return new Response(JSON.stringify({ models: { strong: { provider: "openrouter", id: "test-model" } }, agent: {} }), { status: 200 });
				}
				if (url === "/api/models") {
					return Response.json({
						models: [
							{
								provider: "openrouter",
								id: "test-model",
								name: "Test Model",
								contextWindow: 100_000,
								maxTokens: 4096,
								reasoning: false,
								input: ["text"],
							},
						],
						providers: [{ id: "openrouter", name: "OpenRouter", keyPresent: true }],
					});
				}
				if (url.includes("/paper/document")) {
					return new Response(JSON.stringify({ title: "Test Paper", pageCount: 2, hasPdf: false, bilingual: false, sections: [], paragraphs: [], figures: [], ignoredFigures: [], translations: {} }), { status: 200 });
				}
				if (url.includes("/side-chats")) {
					return new Response(JSON.stringify({ threads: [] }), { status: 200 });
				}
				if (url.includes("/paper/") && !url.includes("/document")) {
					return Response.json({
					plugins: [],
					providers: [{ id: "openrouter", name: "OpenRouter", keyPresent: true }],
					models: [],
					chats: [],
					jobs: [],
				});
				}
				if (url.startsWith("/api/chats/paper_stats_1")) {
					const active = paperState.activeSectionId ?? "overview";
					return Response.json({
						id: "paper_stats_1",
						title: "Test Paper",
						kind: "paper",
						paper: paperState,
						messages: paperState.sections?.[active]?.messages ?? [],
						turns: sessionTurns,
						pricing: sessionPricing,
						turnInFlight: false,
						compacting: false,
					});
				}
				return Response.json({
					plugins: [],
					providers: [{ id: "openrouter", name: "OpenRouter", keyPresent: true }],
					models: [],
					chats: [],
					jobs: [],
				});
			}) as typeof globalThis.fetch;

			const router = {
				bfcacheId: "test",
				push: () => {},
				replace: () => {},
				refresh: () => {},
				back: () => {},
				forward: () => {},
				prefetch: async () => {},
			};

			const container = env.dom.document.getElementById("root")!;
			root = createRoot(container);
			await act(async () => {
				root!.render(
					<AppRouterContext.Provider value={router}>
						<PathnameContext.Provider value="/c/paper_stats_1">
							<ServerEventsProvider connect={() => ({ onEvent: () => () => {}, onOpen: () => () => {}, close: () => {} }) as never}>
								<PluginsProvider>
									<AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}>
										<SidebarProvider>
											<ActivityProvider>
												<InteractionLayersProvider>
													<SettingsDialogProvider>
														<Chat
															key="paper_stats_1"
															chatId="paper_stats_1"
															title="Test Paper"
															kind="paper"
															initialConfigured={true}
															initialPaper={paperState}
															initialMessages={paperState.sections!.overview!.messages}
														/>
													</SettingsDialogProvider>
												</InteractionLayersProvider>
											</ActivityProvider>
										</SidebarProvider>
									</AppearanceProvider>
								</PluginsProvider>
							</ServerEventsProvider>
						</PathnameContext.Provider>
					</AppRouterContext.Provider>,
				);
				await new Promise((r) => setTimeout(r, 30));
			});

			const statsContext = () => container.querySelector('[data-testid="stats-context"]')?.textContent ?? "";
			const statsCost = () => container.querySelector('[data-testid="stats-cost"]')?.textContent ?? "";

			for (let i = 0; i < 20 && !statsCost().includes("0.06"); i++) {
				await act(async () => {
					await new Promise((r) => setTimeout(r, 25));
				});
			}

			assert.ok(statsContext().startsWith("1.5k"), `Expected overview context 1.5k, got: ${statsContext()}`);
			assert.ok(statsCost().includes("0.06"), `Expected session-wide cost $0.06, got: ${statsCost()}`);

			// Switch to Abstract (4.2k tokens)
			const dirToggle = container.querySelector('[data-testid="paper-section-directory-toggle"]') as HTMLElement;
			await act(async () => { dirToggle.click(); });
			const abstractBtn = container.querySelector('[data-section-item="abstract"]') as HTMLButtonElement;
			await act(async () => { abstractBtn.click(); });

			assert.ok(statsContext().startsWith("4.2k"), `Expected abstract context 4.2k, got: ${statsContext()}`);
			assert.ok(statsCost().includes("0.06"), `Session cost should remain $0.06 after switching, got: ${statsCost()}`);

			// Switch to unread Method Encoder (empty -> "?")
			await act(async () => { dirToggle.click(); });
			const encoderBtn = container.querySelector('[data-section-item="method-encoder"]') as HTMLButtonElement;
			await act(async () => { encoderBtn.click(); });

			assert.ok(statsContext().startsWith("?"), `Expected unread section context '?', got: ${statsContext()}`);
			assert.ok(statsCost().includes("0.06"), `Session cost should remain $0.06 on empty section, got: ${statsCost()}`);
		} finally {
			if (root) {
				await act(async () => {
					root!.unmount();
				});
			}
		}
	});
});

describe("Paper section-threads workbench aggregation & bidirectional sync (Ticket 04)", () => {
	let restoreDom: (() => void) | null = null;

	afterEach(() => {
		restoreDom?.();
		restoreDom = null;
	});

	it("aggregates translations & explain buttons across all sections (including archived), switches section on 「查看讲解」, and ignores passive left scroll", async () => {
		const env = installDom();
		restoreDom = env.restore;
		let root: Root | null = null;

		const now = new Date().toISOString();
		const scrolledIntoViewIds: string[] = [];
		const origScrollIntoView = env.dom.HTMLElement.prototype.scrollIntoView;
		env.dom.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
			const id =
				this.getAttribute("data-paper-paragraph-id") ??
				this.getAttribute("data-message-id") ??
				this.getAttribute("data-source-message-id") ??
				this.id;
			if (id) scrolledIntoViewIds.push(id);
			return origScrollIntoView?.call(this);
		};

		const paperState: PaperSessionState = {
			source: { kind: "mineru-cache", cacheKey: "c".repeat(64) + "_standard", label: "paper.pdf" },
			status: "ready",
			artifacts: { markdownPath: "/tmp/paper.md", pageCount: 3 },
			sectionMode: "threads",
			activeSectionId: "method-encoder",
			translations: { p1: "第一段按需译文" },
			outline: {
				version: 1,
				sections: [
					{ id: "abstract", title: "Abstract", depth: 1, pageStart: 1, pageEnd: 1 },
					{ id: "method", title: "2 Method", depth: 1, pageStart: 2, pageEnd: 3 },
					{ id: "method-encoder", title: "2.1 Encoder", depth: 2, parentId: "method", pageStart: 2, pageEnd: 2 },
				],
			},
			sections: {
				overview: {
					sectionId: "overview",
					updatedAt: now,
					messages: [
						makeMsg("u-ov", "user", "Overview"),
						makeMsg("a-ov", "assistant", "Overview summary."),
					],
				},
				abstract: {
					sectionId: "abstract",
					updatedAt: now,
					title: "Abstract",
					pageStart: 1,
					pageEnd: 1,
					messages: [
						makeMsg("u-abs", "user", "Explain abstract"),
						{
							id: "a-abs",
							role: "assistant",
							content: [
								{ type: "text", text: "Abstract explanation body." },
								{ type: "toolCall", id: "tc-abs", name: "paper_bilingual_excerpt", arguments: { paragraphStart: 2, paragraphEnd: 2 } },
							],
							api: "anthropic-messages",
							provider: "anthropic",
							model: "claude-sonnet-4-5",
							usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
							stopReason: "stop",
							timestamp: Date.now(),
						},
						{
							id: "tr-abs",
							role: "toolResult",
							toolCallId: "tc-abs",
							toolName: "paper_bilingual_excerpt",
							content: [{ type: "text", text: "ok" }],
							details: {
								paragraphStart: 2,
								paragraphEnd: 2,
								pageStart: 1,
								pageEnd: 1,
								bilingual: true,
								sectionTitle: "Abstract",
								items: [{ id: "p2", page: 1, original: "Abstract paragraph.", translation: "摘要带读译文" }],
							},
							isError: false,
							timestamp: Date.now(),
						},
					],
				},
				"method-encoder": {
					sectionId: "method-encoder",
					updatedAt: now,
					title: "2.1 Encoder",
					pageStart: 2,
					pageEnd: 2,
					messages: [],
				},
				"old-sec": {
					sectionId: "old-sec",
					updatedAt: now,
					archived: true,
					title: "Old Archived Section",
					pageStart: 3,
					pageEnd: 3,
					messages: [
						makeMsg("u-old", "user", "Explain old"),
						{
							id: "a-old",
							role: "assistant",
							content: [
								{ type: "text", text: "Archived section explanation body." },
								{ type: "toolCall", id: "tc-old", name: "paper_bilingual_excerpt", arguments: { paragraphStart: 3, paragraphEnd: 3 } },
							],
							api: "anthropic-messages",
							provider: "anthropic",
							model: "claude-sonnet-4-5",
							usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
							stopReason: "stop",
							timestamp: Date.now(),
						},
						{
							id: "tr-old",
							role: "toolResult",
							toolCallId: "tc-old",
							toolName: "paper_bilingual_excerpt",
							content: [{ type: "text", text: "ok" }],
							details: {
								paragraphStart: 3,
								paragraphEnd: 3,
								pageStart: 3,
								pageEnd: 3,
								bilingual: true,
								sectionTitle: "Old Archived Section",
								items: [{ id: "p3", page: 3, original: "Old paragraph.", translation: "已归档分节译文" }],
							},
							isError: false,
							timestamp: Date.now(),
						},
					],
				},
				synthesis: { sectionId: "synthesis", updatedAt: now, messages: [] },
			},
		};

		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			if (url.includes("/paper/document")) {
				return Response.json({
					title: "Test Paper",
					pageCount: 3,
					hasPdf: false,
					bilingual: true,
					sections: [
						{ id: "abstract", title: "Abstract", depth: 1, pageStart: 1, pageEnd: 1, paragraphStart: 1, paragraphEnd: 2, images: [] },
						{ id: "method-encoder", title: "2.1 Encoder", depth: 2, pageStart: 2, pageEnd: 2, paragraphStart: 3, paragraphEnd: 4, images: [] },
					],
					paragraphs: [
						{ index: 1, id: "p1", page: 1, sectionId: "abstract", sectionTitle: "Abstract", text: "Intro paragraph.", images: [] },
						{ index: 2, id: "p2", page: 1, sectionId: "abstract", sectionTitle: "Abstract", text: "Abstract paragraph.", images: [] },
						{ index: 3, id: "p3", page: 3, sectionId: "method-encoder", sectionTitle: "2.1 Encoder", text: "Old paragraph.", images: [] },
						{ index: 4, id: "p4", page: 2, sectionId: "method-encoder", sectionTitle: "2.1 Encoder", text: "Encoder paragraph.", images: [] },
					],
					figures: [],
					ignoredFigures: [],
					figureCalibration: { running: false, total: 0, completed: 0 },
					translations: {
						p1: "第一段按需译文",
						p2: "摘要带读译文",
						p3: "已归档分节译文",
					},
					paragraphTurnMap: {
						p2: { sectionId: "abstract", messageId: "a-abs", sourceMessageId: "a-abs", paragraphStart: 2, paragraphEnd: 2, sectionTitle: "Abstract" },
						p3: { sectionId: "old-sec", messageId: "a-old", sourceMessageId: "a-old", paragraphStart: 3, paragraphEnd: 3, sectionTitle: "Old Archived Section" },
					},
					shownFigures: [],
				});
			}
			if (url.includes("/side-chats")) return Response.json({ threads: [] });
			if (url.includes("/paper") && method === "PATCH") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { activeSectionId?: string };
				if (body.activeSectionId) paperState.activeSectionId = body.activeSectionId;
				return Response.json({ ok: true, activeSectionId: body.activeSectionId });
			}
			if (url.startsWith("/api/chats/paper_wb_1")) {
				const active = paperState.activeSectionId ?? "overview";
				return Response.json({
					id: "paper_wb_1",
					title: "Test Paper",
					kind: "paper",
					paper: paperState,
					messages: paperState.sections?.[active]?.messages ?? [],
					turns: [],
					pricing: { totalCost: 0, byModel: {} },
					turnInFlight: false,
					compacting: false,
				});
			}
			return Response.json({ plugins: [], providers: [], models: [], chats: [], jobs: [] });
		}) as typeof fetch;

		try {
			const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
			const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
			const router = { bfcacheId: "test", back: () => {}, forward: () => {}, refresh: () => {}, push: () => {}, replace: () => {}, prefetch: async () => {} };
			const { Chat } = await import("../components/chat.tsx");
			const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
			const { ServerEventsProvider } = await import("../components/server-events.tsx");
			const { PluginsProvider } = await import("../components/plugins.tsx");
			const { AppearanceProvider } = await import("../components/settings/appearance.tsx");
			const { SettingsDialogProvider } = await import("../components/settings/settings-dialog.tsx");
			const { DEFAULT_THEME } = await import("../src/core/themes.ts");
			const { SidebarProvider } = await import("../components/sidebar.tsx");
			const { ActivityProvider } = await import("../components/activity-dock.tsx");

			const container = env.dom.document.getElementById("root")!;
			root = createRoot(container);

			const wrapChat = (node: React.ReactNode) => (
				<AppRouterContext.Provider value={router as never}>
					<PathnameContext.Provider value="/c/paper_wb_1">
						<ServerEventsProvider connect={() => ({ onEvent: () => () => {}, onOpen: () => () => {}, close: () => {} }) as never}>
							<PluginsProvider>
								<AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}>
									<SidebarProvider>
										<ActivityProvider>
											<InteractionLayersProvider>
												<SettingsDialogProvider>{node}</SettingsDialogProvider>
											</InteractionLayersProvider>
										</ActivityProvider>
									</SidebarProvider>
								</AppearanceProvider>
							</PluginsProvider>
						</ServerEventsProvider>
					</PathnameContext.Provider>
				</AppRouterContext.Provider>
			);

			await act(async () => {
				root!.render(
					wrapChat(
						<Chat
							chatId="paper_wb_1"
							title="Test Paper"
							kind="paper"
							initialConfigured={true}
							initialPaper={paperState}
							initialMessages={[]}
						/>,
					),
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 30));
			});

			// 1. Left pane renders aggregated translations & 「查看讲解」 even though activeSectionId is "method-encoder"
			const leftPane = container.querySelector('[data-testid="paper-structured-reader"]')!;
			assert.ok(leftPane, "Structured reader should render");
			assert.ok(leftPane.textContent?.includes("第一段按需译文"));
			assert.ok(leftPane.textContent?.includes("摘要带读译文"));
			assert.ok(leftPane.textContent?.includes("已归档分节译文"));

			const locateP2Btn = container.querySelector('[data-testid="paper-view-explanation-p2"]') as HTMLButtonElement | null;
			const locateP3Btn = container.querySelector('[data-testid="paper-view-explanation-p3"]') as HTMLButtonElement | null;
			assert.ok(locateP2Btn, "「查看讲解」 for p2 (from abstract) must remain visible");
			assert.ok(locateP3Btn, "「查看讲解」 for p3 (from archived old-sec) must remain visible");

			// 2. Passive left scroll must NOT switch active section on the right
			const leftScroller = leftPane.querySelector('[data-testid="paper-structured-scroll"]') ?? leftPane;
			await act(async () => {
				leftScroller.dispatchEvent(new env.dom.window.Event("scroll", { bubbles: true }));
			});
			assert.ok(
				container.querySelector('[data-testid="paper-section-switcher"]')?.textContent?.includes("2.1 Encoder"),
				"Passive left scroll must NOT switch right active section",
			);

			// 3. Clicking 「查看讲解」 on p2 switches right pane to "abstract" and locates its explanation
			scrolledIntoViewIds.length = 0;
			await act(async () => {
				locateP2Btn.click();
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 30));
			});
			assert.ok(
				container.querySelector('[data-testid="paper-section-switcher"]')?.textContent?.includes("Abstract"),
				"Clicking 「查看讲解」 on p2 should switch right pane to Abstract",
			);
			assert.ok(container.textContent?.includes("Abstract explanation body."));
			assert.ok(scrolledIntoViewIds.includes("a-abs"), "Should scroll to a-abs explanation turn");

			// 4. Clicking 「查看讲解」 on p3 switches right pane to archived "old-sec"
			scrolledIntoViewIds.length = 0;
			await act(async () => {
				locateP3Btn.click();
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 30));
			});
			assert.ok(
				container.querySelector('[data-testid="paper-section-switcher"]')?.textContent?.includes("Old Archived Section"),
				"Clicking 「查看讲解」 on p3 should switch right pane to archived old-sec",
			);
			assert.ok(container.textContent?.includes("Archived section explanation body."));
			assert.ok(scrolledIntoViewIds.includes("a-old"), "Should scroll to a-old explanation turn");
		} finally {
			if (root) {
				await act(async () => {
					root!.unmount();
				});
			}
		}
	});

	it("syncs right->left scroll on body/appendix section switch when following, respects manual lock, and ignores overview/synthesis", async () => {
		const env = installDom();
		restoreDom = env.restore;
		let root: Root | null = null;

		const now = new Date().toISOString();
		const scrolledParagraphs: string[] = [];
		const origScrollIntoView = env.dom.HTMLElement.prototype.scrollIntoView;
		env.dom.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
			const pid = this.getAttribute("data-paper-paragraph-id");
			if (pid) scrolledParagraphs.push(pid);
			return origScrollIntoView?.call(this);
		};

		const paperState: PaperSessionState = {
			source: { kind: "mineru-cache", cacheKey: "c".repeat(64) + "_standard", label: "paper.pdf" },
			status: "ready",
			artifacts: { markdownPath: "/tmp/paper.md", pageCount: 3 },
			sectionMode: "threads",
			activeSectionId: "overview",
			outline: {
				version: 1,
				sections: [
					{ id: "abstract", title: "Abstract", depth: 1, pageStart: 1, pageEnd: 1 },
					{ id: "method", title: "2 Method", depth: 1, pageStart: 2, pageEnd: 2 },
					{ id: "method-encoder", title: "2.1 Encoder", depth: 2, parentId: "method", pageStart: 2, pageEnd: 2 },
					{ id: "app-a", title: "Appendix A Proofs", depth: 1, pageStart: 3, pageEnd: 3, source: "appendix" },
				],
			},
			sections: {
				overview: { sectionId: "overview", updatedAt: now, messages: [makeMsg("u1", "user", "Overview"), makeMsg("a1", "assistant", "Overview.")] },
				abstract: { sectionId: "abstract", updatedAt: now, title: "Abstract", pageStart: 1, pageEnd: 1, messages: [] },
				"method-encoder": { sectionId: "method-encoder", updatedAt: now, title: "2.1 Encoder", pageStart: 2, pageEnd: 2, messages: [] },
				"app-a": { sectionId: "app-a", updatedAt: now, title: "Appendix A Proofs", pageStart: 3, pageEnd: 3, source: "appendix", messages: [] },
				synthesis: { sectionId: "synthesis", updatedAt: now, messages: [] },
			},
		};

		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			if (url.includes("/paper/document")) {
				return Response.json({
					title: "Test Paper",
					pageCount: 3,
					hasPdf: false,
					bilingual: true,
					sections: [
						{ id: "abstract", title: "Abstract", depth: 1, pageStart: 1, pageEnd: 1, paragraphStart: 1, paragraphEnd: 2, images: [] },
						{ id: "method-encoder", title: "2.1 Encoder", depth: 2, pageStart: 2, pageEnd: 2, paragraphStart: 3, paragraphEnd: 4, images: [] },
						{ id: "app-a", title: "Appendix A Proofs", depth: 1, pageStart: 3, pageEnd: 3, paragraphStart: 5, paragraphEnd: 5, images: [] },
					],
					paragraphs: [
						{ index: 1, id: "p1", page: 1, sectionId: "abstract", sectionTitle: "Abstract", text: "Abstract p1.", images: [] },
						{ index: 2, id: "p2", page: 1, sectionId: "abstract", sectionTitle: "Abstract", text: "Abstract p2.", images: [] },
						{ index: 3, id: "p3", page: 2, sectionId: "method-encoder", sectionTitle: "2.1 Encoder", text: "Encoder p3.", images: [] },
						{ index: 4, id: "p4", page: 2, sectionId: "method-encoder", sectionTitle: "2.1 Encoder", text: "Encoder p4.", images: [] },
						{ index: 5, id: "p5", page: 3, sectionId: "app-a", sectionTitle: "Appendix A Proofs", text: "Appendix p5.", images: [] },
					],
					figures: [],
					ignoredFigures: [],
					figureCalibration: { running: false, total: 0, completed: 0 },
					translations: {},
					paragraphTurnMap: {},
					shownFigures: [],
				});
			}
			if (url.includes("/side-chats")) return Response.json({ threads: [] });
			if (url.includes("/paper") && method === "PATCH") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { activeSectionId?: string };
				if (body.activeSectionId) paperState.activeSectionId = body.activeSectionId;
				return Response.json({ ok: true, activeSectionId: body.activeSectionId });
			}
			if (url.startsWith("/api/chats/paper_sync_1")) {
				const active = paperState.activeSectionId ?? "overview";
				return Response.json({
					id: "paper_sync_1",
					title: "Test Paper",
					kind: "paper",
					paper: paperState,
					messages: paperState.sections?.[active]?.messages ?? [],
					turns: [],
					pricing: { totalCost: 0, byModel: {} },
					turnInFlight: false,
					compacting: false,
				});
			}
			return Response.json({ plugins: [], providers: [], models: [], chats: [], jobs: [] });
		}) as typeof fetch;

		try {
			const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
			const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
			const router = { bfcacheId: "test", back: () => {}, forward: () => {}, refresh: () => {}, push: () => {}, replace: () => {}, prefetch: async () => {} };
			const { Chat } = await import("../components/chat.tsx");
			const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
			const { ServerEventsProvider } = await import("../components/server-events.tsx");
			const { PluginsProvider } = await import("../components/plugins.tsx");
			const { AppearanceProvider } = await import("../components/settings/appearance.tsx");
			const { SettingsDialogProvider } = await import("../components/settings/settings-dialog.tsx");
			const { DEFAULT_THEME } = await import("../src/core/themes.ts");
			const { SidebarProvider } = await import("../components/sidebar.tsx");
			const { ActivityProvider } = await import("../components/activity-dock.tsx");

			const container = env.dom.document.getElementById("root")!;
			root = createRoot(container);

			const wrapChat = (node: React.ReactNode) => (
				<AppRouterContext.Provider value={router as never}>
					<PathnameContext.Provider value="/c/paper_sync_1">
						<ServerEventsProvider connect={() => ({ onEvent: () => () => {}, onOpen: () => () => {}, close: () => {} }) as never}>
							<PluginsProvider>
								<AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}>
									<SidebarProvider>
										<ActivityProvider>
											<InteractionLayersProvider>
												<SettingsDialogProvider>{node}</SettingsDialogProvider>
											</InteractionLayersProvider>
										</ActivityProvider>
									</SidebarProvider>
								</AppearanceProvider>
							</PluginsProvider>
						</ServerEventsProvider>
					</PathnameContext.Provider>
				</AppRouterContext.Provider>
			);

			await act(async () => {
				root!.render(
					wrapChat(
						<Chat
							chatId="paper_sync_1"
							title="Test Paper"
							kind="paper"
							initialConfigured={true}
							initialPaper={paperState}
							initialMessages={paperState.sections!.overview!.messages}
						/>,
					),
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 30));
			});

			const selectFromDirectory = async (sectionId: string) => {
				const toggle = container.querySelector('[data-testid="paper-section-directory-toggle"]') as HTMLButtonElement;
				await act(async () => {
					toggle.click();
				});
				const item = container.querySelector(`[data-section-item="${sectionId}"]`) as HTMLButtonElement;
				assert.ok(item, `Missing directory item for ${sectionId}`);
				await act(async () => {
					item.click();
				});
				await act(async () => {
					await new Promise((r) => setTimeout(r, 30));
				});
			};

			// 1. Switch to body section "abstract" -> scrolls left pane to p1
			scrolledParagraphs.length = 0;
			await selectFromDirectory("abstract");
			assert.ok(scrolledParagraphs.includes("p1"), "Switching to abstract should scroll left pane to p1");

			// 2. Switch to "synthesis" -> must NOT scroll left pane
			scrolledParagraphs.length = 0;
			await selectFromDirectory("synthesis");
			assert.equal(scrolledParagraphs.length, 0, "Switching to synthesis must not scroll left pane");

			// 3. Switch to appendix section "app-a" -> scrolls left pane to p5
			scrolledParagraphs.length = 0;
			await selectFromDirectory("app-a");
			assert.ok(scrolledParagraphs.includes("p5"), "Switching to appendix app-a should scroll left pane to p5");

			// 4. Simulate manual scroll on left pane -> detached state -> switch to "method-encoder" must NOT steal scroll
			const leftScroller = container.querySelector('[data-testid="paper-structured-reader"]')!;
			await act(async () => {
				leftScroller.dispatchEvent(new env.dom.window.Event("scroll", { bubbles: true }));
			});
			assert.ok(container.querySelector('[data-testid="paper-follow-return"]'), "Manual scroll should show follow-return pill");

			scrolledParagraphs.length = 0;
			await selectFromDirectory("method-encoder");
			assert.equal(scrolledParagraphs.length, 0, "Detached follow state must prevent right->left scroll steal");
			assert.ok(container.querySelector('[data-testid="paper-follow-return"]'), "Follow-return pill should stay visible");
		} finally {
			if (root) {
				await act(async () => {
					root!.unmount();
				});
			}
		}
	});

	it("unifies top-bar PaperOutlineChip and PaperOutlineDrawer with right-pane PaperSectionSwitcher", async () => {
		const env = installDom();
		restoreDom = env.restore;
		let root: Root | null = null;

		const now = new Date().toISOString();
		const chatPostCalls: unknown[] = [];
		const paperState: PaperSessionState = {
			source: { kind: "mineru-cache", cacheKey: "c".repeat(64) + "_standard", label: "paper.pdf" },
			status: "ready",
			artifacts: { markdownPath: "/tmp/paper.md", pageCount: 3 },
			sectionMode: "threads",
			activeSectionId: "overview",
			outline: {
				version: 2,
				sections: [
					{ id: "abstract", title: "Abstract", depth: 1, pageStart: 1, pageEnd: 1 },
					{ id: "method", title: "2 Method", depth: 1, pageStart: 2, pageEnd: 2 },
					{ id: "method-encoder", title: "2.1 Encoder", depth: 2, parentId: "method", pageStart: 2, pageEnd: 2 },
				],
			},
			sections: {
				overview: { sectionId: "overview", updatedAt: now, messages: [makeMsg("u1", "user", "Overview"), makeMsg("a1", "assistant", "Overview.")] },
				abstract: { sectionId: "abstract", updatedAt: now, title: "Abstract", pageStart: 1, pageEnd: 1, messages: [makeMsg("u2", "user", "Abs"), makeMsg("a2", "assistant", "Abs body.")] },
				"method-encoder": { sectionId: "method-encoder", updatedAt: now, title: "2.1 Encoder", pageStart: 2, pageEnd: 2, messages: [] },
				"old-sec": { sectionId: "old-sec", updatedAt: now, archived: true, title: "Old Archived", pageStart: 3, pageEnd: 3, messages: [makeMsg("u3", "user", "Old"), makeMsg("a3", "assistant", "Old body.")] },
				synthesis: { sectionId: "synthesis", updatedAt: now, messages: [] },
			},
		};

		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			if (url.includes("/paper/document")) {
				return Response.json({
					title: "Test Paper",
					pageCount: 3,
					hasPdf: false,
					bilingual: true,
					sections: [],
					paragraphs: [],
					figures: [],
					ignoredFigures: [],
					figureCalibration: { running: false, total: 0, completed: 0 },
					translations: {},
					paragraphTurnMap: {},
					shownFigures: [],
				});
			}
			if (url.includes("/side-chats")) return Response.json({ threads: [] });
			if (url.includes("/paper") && method === "PATCH") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { activeSectionId?: string };
				if (body.activeSectionId) paperState.activeSectionId = body.activeSectionId;
				return Response.json({ ok: true, activeSectionId: body.activeSectionId });
			}
			if (url === "/api/chat" && method === "POST") {
				chatPostCalls.push(init?.body);
				return Response.json({ ok: true });
			}
			if (url.startsWith("/api/chats/paper_outline_sync")) {
				const active = paperState.activeSectionId ?? "overview";
				return Response.json({
					id: "paper_outline_sync",
					title: "Test Paper",
					kind: "paper",
					paper: paperState,
					messages: paperState.sections?.[active]?.messages ?? [],
					turns: [],
					pricing: { totalCost: 0, byModel: {} },
					turnInFlight: false,
					compacting: false,
				});
			}
			return Response.json({ plugins: [], providers: [], models: [], chats: [], jobs: [] });
		}) as typeof fetch;

		try {
			const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
			const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
			const router = { bfcacheId: "test", back: () => {}, forward: () => {}, refresh: () => {}, push: () => {}, replace: () => {}, prefetch: async () => {} };
			const { Chat } = await import("../components/chat.tsx");
			const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
			const { ServerEventsProvider } = await import("../components/server-events.tsx");
			const { PluginsProvider } = await import("../components/plugins.tsx");
			const { AppearanceProvider } = await import("../components/settings/appearance.tsx");
			const { SettingsDialogProvider } = await import("../components/settings/settings-dialog.tsx");
			const { DEFAULT_THEME } = await import("../src/core/themes.ts");
			const { SidebarProvider } = await import("../components/sidebar.tsx");
			const { ActivityProvider } = await import("../components/activity-dock.tsx");

			const container = env.dom.document.getElementById("root")!;
			root = createRoot(container);

			await act(async () => {
				root!.render(
					<AppRouterContext.Provider value={router as never}>
						<PathnameContext.Provider value="/c/paper_outline_sync">
							<ServerEventsProvider connect={() => ({ onEvent: () => () => {}, onOpen: () => () => {}, close: () => {} }) as never}>
								<PluginsProvider>
									<AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}>
										<SidebarProvider>
											<ActivityProvider>
												<InteractionLayersProvider>
													<SettingsDialogProvider>
														<Chat
															chatId="paper_outline_sync"
															title="Test Paper"
															kind="paper"
															initialConfigured={true}
															initialPaper={paperState}
															initialMessages={paperState.sections!.overview!.messages}
														/>
													</SettingsDialogProvider>
												</InteractionLayersProvider>
											</ActivityProvider>
										</SidebarProvider>
									</AppearanceProvider>
								</PluginsProvider>
							</ServerEventsProvider>
						</PathnameContext.Provider>
					</AppRouterContext.Provider>,
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 30));
			});

			const chip = container.querySelector('[data-testid="paper-outline-chip"]') as HTMLButtonElement;
			assert.ok(chip, "Top-bar PaperOutlineChip should render");
			assert.ok(chip.textContent?.includes("全篇鸟瞰"), "Chip should show active section title");
			assert.ok(chip.textContent?.includes("1/2"), "Chip should show unified 1/2 body section progress");

			await act(async () => {
				chip.click();
			});

			const drawer = container.querySelector('[data-testid="paper-outline-drawer"]');
			assert.ok(drawer, "PaperOutlineDrawer should open");
			assert.ok(drawer.querySelector('[data-section-group="method"]'), "Parent group 'method' should be non-clickable group");
			assert.equal(drawer.querySelector('[data-testid="paper-outline-section-method"]'), null);
			const archivedItem = drawer.querySelector('[data-testid="paper-outline-section-old-sec"]');
			assert.ok(archivedItem?.textContent?.includes("已归档"), "Drawer should show archived section");

			const encoderBtn = drawer.querySelector('[data-testid="paper-outline-section-method-encoder"]') as HTMLButtonElement;
			assert.ok(encoderBtn);
			await act(async () => {
				encoderBtn.click();
			});

			assert.equal(chatPostCalls.length, 0, "Clicking unread section in drawer must not auto-fire POST /api/chat");
			assert.equal(container.querySelector('[data-testid="paper-outline-drawer"]'), null, "Drawer should close on section select");
			assert.ok(container.querySelector('[data-testid="paper-section-empty-state"]'), "Should enter empty-state preview for unread section");
			assert.ok(container.querySelector('[data-testid="paper-section-switcher"]')?.textContent?.includes("2.1 Encoder"));
			assert.ok(container.querySelector('[data-testid="paper-outline-chip"]')?.textContent?.includes("2.1 Encoder"));
		} finally {
			if (root) {
				await act(async () => {
					root!.unmount();
				});
			}
		}
	});
});

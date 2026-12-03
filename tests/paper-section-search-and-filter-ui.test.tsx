/**
 * Ticket 05 UI integration tests (linkedom + React client mount seam):
 * 1. Instant section title filter in PaperSectionSwitcher directory & PaperOutlineDrawer
 * 2. Cross-section Ctrl+F / toolbar find across all section threads + grouped results + click-to-switch-and-highlight
 * 3. Spoiler guard (never leaks unanswered check question answers or internal tool noise)
 * 4. Legacy single-stream paper, teach, and practice find zero regression
 */

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import React, { act } from "react";
import type { Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import type { PaperSessionState } from "../src/core/contracts/chat.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function installDom() {
	const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
	Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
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
		scrollTo?: (...args: unknown[]) => void;
	};
	(dom.window.HTMLInputElement.prototype as unknown as { select: () => void }).select = () => {};
	(dom.HTMLElement.prototype as unknown as { animate: () => unknown }).animate = () => ({ cancel() {}, finished: Promise.resolve() });
	origProto.scrollIntoView = () => {};
	origProto.getAnimations = () => [];
	origProto.scrollTo = () => {};

	const prev = {
		window: globalThis.window,
		document: globalThis.document,
		Node: globalThis.Node,
		Element: globalThis.Element,
		HTMLElement: globalThis.HTMLElement,
		HTMLInputElement: globalThis.HTMLInputElement,
		localStorage: globalThis.localStorage,
		ResizeObserver: globalThis.ResizeObserver,
		MutationObserver: globalThis.MutationObserver,
		fetch: globalThis.fetch,
		getComputedStyle: globalThis.getComputedStyle,
		Event: globalThis.Event,
		CustomEvent: globalThis.CustomEvent,
		KeyboardEvent: globalThis.KeyboardEvent,
		requestAnimationFrame: globalThis.requestAnimationFrame,
		cancelAnimationFrame: globalThis.cancelAnimationFrame,
		CSS: (globalThis as Record<string, unknown>).CSS,
		Highlight: (globalThis as Record<string, unknown>).Highlight,
	};

	class MockResizeObserver {
		observe() {}
		unobserve() {}
		disconnect() {}
	}

	class MockHighlight {
		priority = 0;
		ranges = new Set<unknown>();
		add(r: unknown) { this.ranges.add(r); }
	}
	const mockHighlights = new Map<string, MockHighlight>();
	const mockCSS = { highlights: mockHighlights };

	const mockLocation = { hash: "", pathname: "/c/test", search: "", href: "http://localhost/c/test" };
	(globalThis as Record<string, unknown>).location = mockLocation;
	Object.assign(dom.window, {
		location: mockLocation,
		innerWidth: 1280,
		localStorage: localStorageMock,
		ResizeObserver: MockResizeObserver,
		CSS: mockCSS,
		Highlight: MockHighlight,
	});
	Object.assign(globalThis, {
		window: dom.window,
		document: dom.document,
		Node: dom.Node,
		Element: dom.Element,
		HTMLElement: dom.HTMLElement,
		HTMLInputElement: dom.window.HTMLInputElement,
		localStorage: localStorageMock,
		ResizeObserver: MockResizeObserver,
		MutationObserver: dom.window.MutationObserver,
		getComputedStyle: () => ({ userSelect: "text" }),
		Event: dom.window.Event,
		CustomEvent: dom.window.CustomEvent,
		KeyboardEvent: dom.window.KeyboardEvent,
		requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number,
		cancelAnimationFrame: (id: number) => clearTimeout(id),
		CSS: mockCSS,
		Highlight: MockHighlight,
	});

	return {
		dom,
		highlights: mockHighlights,
		restore: () => Object.assign(globalThis, prev),
	};
}

function setInputValue(input: HTMLInputElement, value: string) {
	input.focus();
	const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
	if (setter) setter.call(input, value);
	else input.value = value;
	input.dispatchEvent(new window.Event("input", { bubbles: true }));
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
		artifacts: { markdownPath: "/tmp/paper.md", pageCount: 5 },
		sectionMode: "threads",
		activeSectionId,
		outline: {
			version: 1,
			sections: [
				{ id: "abstract", title: "Abstract", depth: 1, pageStart: 1, pageEnd: 1 },
				{ id: "method", title: "2 Method", depth: 1, pageStart: 2, pageEnd: 4 },
				{ id: "method-encoder", title: "2.1 Encoder", depth: 2, parentId: "method", pageStart: 2, pageEnd: 3 },
				{ id: "method-decoder", title: "2.2 Decoder", depth: 2, parentId: "method", pageStart: 3, pageEnd: 4 },
				{ id: "app-a", title: "Appendix A Proofs", depth: 1, pageStart: 5, pageEnd: 5, source: "appendix" },
			],
		},
		sections: {
			overview: {
				sectionId: "overview",
				updatedAt: new Date().toISOString(),
				messages: [
					makeMsg("u1", "user", "Start overview"),
					makeMsg("a1", "assistant", "Overview introduces multi-head attention."),
				],
			},
			abstract: {
				sectionId: "abstract",
				updatedAt: new Date().toISOString(),
				title: "Abstract",
				pageStart: 1,
				pageEnd: 1,
				messages: [
					makeMsg("a2", "assistant", "Abstract discusses sequence transduction."),
				],
			},
			"method-encoder": {
				sectionId: "method-encoder",
				updatedAt: new Date().toISOString(),
				title: "2.1 Encoder",
				pageStart: 2,
				pageEnd: 3,
				messages: [
					makeMsg("a3", "assistant", "Encoder uses stacked self-attention layers."),
				],
			},
			"method-decoder": {
				sectionId: "method-decoder",
				updatedAt: new Date().toISOString(),
				title: "2.2 Decoder",
				pageStart: 3,
				pageEnd: 4,
				messages: [],
			},
			"app-a": {
				sectionId: "app-a",
				updatedAt: new Date().toISOString(),
				title: "Appendix A Proofs",
				pageStart: 5,
				pageEnd: 5,
				source: "appendix",
				messages: [],
			},
			synthesis: {
				sectionId: "synthesis",
				updatedAt: new Date().toISOString(),
				messages: [],
			},
			"old-related": {
				sectionId: "old-related",
				archived: true,
				title: "Related Work (Archived)",
				updatedAt: new Date().toISOString(),
				messages: [
					makeMsg("a4", "assistant", "Archived section compares recurrent attention."),
				],
			},
		},
	};
}

function installFetchMock(paperState: PaperSessionState) {
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const method = init?.method ?? "GET";
		if (url.includes("/paper/document")) {
			return Response.json({
				title: "Test Paper",
				pageCount: 5,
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
			if (body.activeSectionId) paperState.activeSectionId = body.activeSectionId;
			return Response.json({ ok: true, activeSectionId: body.activeSectionId });
		}
		if (url.startsWith("/api/chats/")) {
			const active = paperState.activeSectionId ?? "overview";
			return Response.json({
				id: "paper_sec_filter",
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
}

async function mountChat(
	container: HTMLElement,
	props: {
		chatId: string;
		title: string;
		kind: "paper" | "teach" | "practice";
		initialPaper?: PaperSessionState;
		initialMessages: LhMessage[];
	},
): Promise<Root> {
	const { createRoot } = await import("react-dom/client");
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

	const root = createRoot(container);
	await act(async () => {
		root.render(
			<AppRouterContext.Provider value={router}>
				<PathnameContext.Provider value="/c/test">
					<ServerEventsProvider connect={() => ({ onEvent: () => () => {}, onOpen: () => () => {}, close: () => {} }) as never}>
						<PluginsProvider>
							<AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}>
								<SidebarProvider>
									<ActivityProvider>
										<InteractionLayersProvider>
											<SettingsDialogProvider>
												<Chat
													key={props.chatId}
													chatId={props.chatId}
													title={props.title}
													kind={props.kind}
													initialConfigured={true}
													initialPaper={props.initialPaper}
													initialMessages={props.initialMessages}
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
	return root;
}

describe("Paper directory filter & cross-section search UI (Ticket 05)", () => {
	let restoreDom: (() => void) | null = null;

	afterEach(() => {
		restoreDom?.();
		restoreDom = null;
	});

	it("filters section directory in switcher and outline drawer with parent preservation, empty state, and instant restore", async () => {
		const env = installDom();
		restoreDom = env.restore;
		const paperState = makeSectionedPaper("overview");
		installFetchMock(paperState);

		const container = env.dom.document.getElementById("root")!;
		const root = await mountChat(container, {
			chatId: "paper_sec_filter",
			title: "Test Paper",
			kind: "paper",
			initialPaper: paperState,
			initialMessages: paperState.sections!.overview!.messages,
		});

		try {
			// Open switcher directory
			const toggle = container.querySelector('[data-testid="paper-section-directory-toggle"]') as HTMLElement;
			assert.ok(toggle);
			await act(async () => { toggle.click(); });

			const dirFilter = container.querySelector('[data-testid="paper-section-directory-filter"]') as HTMLInputElement;
			assert.ok(dirFilter, "Switcher directory should render filter input");

			// Filter by "encoder" -> keeps parent group "method" and child "method-encoder"
			await act(async () => { setInputValue(dirFilter, "encoder"); });
			const directory = container.querySelector('[data-testid="paper-section-directory"]')!;
			assert.ok(directory.querySelector('[data-section-group="method"]'), "Parent group must be preserved");
			assert.ok(directory.querySelector('[data-section-item="method-encoder"]'), "Matched child must be visible");
			assert.ok(!directory.querySelector('[data-section-item="method-decoder"]'), "Unmatched sibling hidden");
			assert.ok(!directory.querySelector('[data-section-item="abstract"]'), "Unmatched section hidden");

			// No match -> clear empty state
			await act(async () => { setInputValue(dirFilter, "zzzz-missing"); });
			assert.ok(directory.querySelector('[data-testid="paper-section-directory-empty"]'), "Empty state must render");

			// Clear -> restores full tree
			await act(async () => { setInputValue(dirFilter, ""); });
			assert.ok(!directory.querySelector('[data-testid="paper-section-directory-empty"]'));
			assert.ok(directory.querySelector('[data-section-item="abstract"]'), "Full tree restored on clear");
			assert.ok(directory.querySelector('[data-section-item="method-decoder"]'));

			// Open PaperOutlineDrawer from top bar chip
			const outlineChip = container.querySelector('[data-testid="paper-outline-chip"]') as HTMLElement;
			assert.ok(outlineChip);
			await act(async () => { outlineChip.click(); });

			const drawer = container.querySelector('[data-testid="paper-outline-drawer"]')!;
			assert.ok(drawer);
			const outlineFilter = drawer.querySelector('[data-testid="paper-outline-filter"]') as HTMLInputElement;
			assert.ok(outlineFilter, "Outline drawer should render filter input");

			await act(async () => { setInputValue(outlineFilter, "encoder"); });
			assert.ok(drawer.querySelector('[data-section-group="method"]'), "Parent preserved in drawer");
			assert.ok(drawer.querySelector('[data-testid="paper-outline-section-method-encoder"]'));
			assert.ok(!drawer.querySelector('[data-testid="paper-outline-section-abstract"]'));

			await act(async () => { setInputValue(outlineFilter, "zzzz-missing"); });
			assert.ok(drawer.querySelector('[data-testid="paper-outline-empty"]'), "Empty state in drawer");

			await act(async () => { setInputValue(outlineFilter, ""); });
			assert.ok(drawer.querySelector('[data-testid="paper-outline-section-abstract"]'), "Drawer full tree restored");
		} finally {
			await act(async () => { root.unmount(); });
		}
	});

	it("supports cross-section Ctrl+F & toolbar find, grouped results, click-to-switch-and-highlight, and spoiler guard", async () => {
		const env = installDom();
		restoreDom = env.restore;
		const paperState = makeSectionedPaper("overview");
		// Add an unanswered quiz with a hidden answer key + tool noise to method-encoder
		paperState.sections!["method-encoder"]!.messages.push({
			id: "a3_quiz",
			role: "assistant",
			content: [
				{ type: "toolCall", id: "tc_read_1", name: "paper_read", arguments: { query: "secret-tool-arg" } },
				{
					type: "toolCall",
					id: "tc_quiz_1",
					name: "quiz",
					arguments: {
						question: "Check question about attention?",
						options: [{ label: "Option A" }, { label: "Option B" }],
						correctAnswer: "Option A",
						explanation: "SECRET_HIDDEN_ANSWER_KEY",
					},
				},
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "toolUse",
			timestamp: Date.now(),
		});
		installFetchMock(paperState);

		const container = env.dom.document.getElementById("root")!;
		const root = await mountChat(container, {
			chatId: "paper_sec_search",
			title: "Test Paper",
			kind: "paper",
			initialPaper: paperState,
			initialMessages: paperState.sections!.overview!.messages,
		});

		try {
			// Toolbar find trigger opens SessionFind
			const findTrigger = container.querySelector('[data-testid="paper-section-find-trigger"]') as HTMLButtonElement;
			assert.ok(findTrigger, "Switcher bar should render toolbar find trigger");
			await act(async () => { findTrigger.click(); });

			const findBar = container.querySelector('[data-testid="session-find"]');
			assert.ok(findBar, "SessionFind bar should open");
			const findInput = findBar.querySelector("input") as HTMLInputElement;
			assert.ok(findInput);

			// Search "attention" across all sections (overview, method-encoder, old-related archived)
			await act(async () => { setInputValue(findInput, "attention"); });
			const results = container.querySelector('[data-testid="session-find-results"]');
			assert.ok(results, "Cross-section grouped results panel should render");
			assert.ok(container.querySelector('[data-testid="session-find-total-count"]')?.textContent?.includes("4"));
			assert.ok(results.querySelector('[data-testid="session-find-group-overview"]'));
			assert.ok(results.querySelector('[data-testid="session-find-group-method-encoder"]'));
			assert.ok(results.querySelector('[data-testid="session-find-group-old-related"]'));
			assert.ok(results.querySelector("mark")?.textContent?.toLowerCase() === "attention");

			// Click match in method-encoder -> switches active section, keeps query & highlights
			const targetMatch = results.querySelector('[data-testid="session-find-match-method-encoder-0"]') as HTMLButtonElement;
			assert.ok(targetMatch);
			await act(async () => { targetMatch.click(); });

			const switcher = container.querySelector('[data-testid="paper-section-switcher"]');
			assert.ok(switcher?.textContent?.includes("2.1 Encoder"), "Should switch to target section");
			assert.equal((container.querySelector('[data-testid="session-find"] input') as HTMLInputElement).value, "attention");
			const activeHighlight = env.highlights.get("lh-session-find-active");
			assert.ok(activeHighlight && activeHighlight.ranges.size > 0, "Should highlight matched range in target section");

			// Spoiler guard: hidden answer key & tool noise must not match
			await act(async () => { setInputValue(findInput, "SECRET_HIDDEN_ANSWER_KEY"); });
			assert.ok(!container.querySelector('[data-testid="session-find-results"]'));
			await act(async () => { setInputValue(findInput, "secret-tool-arg"); });
			assert.ok(!container.querySelector('[data-testid="session-find-results"]'));
		} finally {
			await act(async () => { root.unmount(); });
		}
	});

	it("locates the selected one of identical matches in different messages", async () => {
		const env = installDom();
		restoreDom = env.restore;
		const paperState = makeSectionedPaper("overview");
		paperState.sections!["method-encoder"]!.messages = [makeMsg("first-identical", "assistant", "Identical attention passage."), makeMsg("second-identical", "assistant", "Identical attention passage.")];
		installFetchMock(paperState);
		const container = env.dom.document.getElementById("root")!;
		const root = await mountChat(container, { chatId: "paper_sec_search", title: "Test Paper", kind: "paper", initialPaper: paperState, initialMessages: paperState.sections!.overview!.messages });
		try {
			await act(async () => { (container.querySelector('[data-testid="paper-section-find-trigger"]') as HTMLButtonElement).click(); });
			await act(async () => { setInputValue(container.querySelector('[data-testid="session-find"] input') as HTMLInputElement, "attention"); });
			await act(async () => { (container.querySelector('[data-testid="session-find-match-method-encoder-1"]') as HTMLButtonElement).click(); });
			const range = [...env.highlights.get("lh-session-find-active")!.ranges][0] as Range;
			assert.equal(range.startContainer.parentElement?.closest("[data-source-message-id]")?.getAttribute("data-source-message-id"), "second-identical");
		} finally { await act(async () => { root.unmount(); }); }
	});

	it("locates a result by context when an unrelated question title repeats the query", async () => {
		const env = installDom();
		restoreDom = env.restore;
		const { sessionFindRanges, bestSessionRangeIndex } = await import("../components/session-find-dom.ts");
		const root = env.dom.document.getElementById("root")!;
		root.innerHTML = '<div data-session-find-root><div>Question about attention</div><p>Encoder uses stacked self-attention layers.</p></div>';
		const ranges = sessionFindRanges(root as unknown as HTMLElement, "attention");
		assert.equal(ranges.length, 2);
		const text = "Encoder uses stacked self-attention layers.";
		const start = text.indexOf("attention");
		const index = bestSessionRangeIndex(ranges, text, start, start + "attention".length);
		assert.equal(index, 1);
		assert.match(ranges[index]!.startContainer.textContent ?? "", /Encoder uses/);
	});

	it("preserves legacy single-stream paper, teach, and practice find with zero regression", async () => {
		const env = installDom();
		restoreDom = env.restore;
		const { kbdEventForAction } = await import("../src/core/keyboard.ts");

		for (const kind of ["paper", "teach", "practice"] as const) {
			globalThis.fetch = (async (input: RequestInfo | URL) =>
				Response.json(String(input).includes("/paper/document") ? { paragraphs: [], figures: [], sections: [], translations: {} } : {
					threads: [],
					plugins: [],
					providers: [{ id: "openrouter", name: "OpenRouter", keyPresent: true }],
					models: [],
					chats: [],
					jobs: [],
				})) as typeof fetch;

			const container = env.dom.document.getElementById("root")!;
			const root = await mountChat(container, {
				chatId: `legacy_${kind}`,
				title: `Legacy ${kind}`,
				kind,
				initialPaper: kind === "paper"
					? { source: { kind: "pdf", sourcePath: "/tmp/a.pdf", label: "a.pdf" }, status: "ready", artifacts: { markdownPath: "/tmp/a.md" } }
					: undefined,
				initialMessages: [makeMsg("m1", "assistant", "This contains a legacy needle here.")],
			});

			try {
				await act(async () => {
					window.dispatchEvent(new window.CustomEvent(kbdEventForAction("find")));
				});
				const findBar = container.querySelector('[data-testid="session-find"]');
				assert.ok(findBar, `SessionFind should open for ${kind}`);
				const findInput = findBar.querySelector("input") as HTMLInputElement;
				await act(async () => { setInputValue(findInput, "needle"); });
				assert.equal(container.querySelector('[data-testid="session-find-count"]')?.textContent, "1/1");
				assert.ok(!container.querySelector('[data-testid="session-find-results"]'), `No cross-section panel for ${kind}`);
				assert.ok(!container.querySelector('[data-testid="session-find-total-count"]'));
			} finally {
				await act(async () => { root.unmount(); });
			}
		}
	});
});

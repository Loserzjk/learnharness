/**
 * Paper section-threads lifecycle & non-blocking switch frontend UI tests (Ticket 03).
 * Mounts top-level <Chat> in linkedom + React with mocked fetch and verifies:
 * - Sequential "继续 / 下一节" pacing + empty-Enter + early manual "生成收尾复盘"
 * - Non-blocking switch during streaming + runningSectionId badge + stream reattach + 409 jump-back
 * - Section-scoped pending checks (dock isolated to owning section + directory badge)
 * - "重讲本节" append + confirmed "重置本节"
 * - Collapsible read-only "已归档分节" section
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
		KeyboardEvent: globalThis.KeyboardEvent,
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
		KeyboardEvent: dom.window.KeyboardEvent,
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

function makeQuizAssistantMsg(id: string, callId: string): LhMessage {
	return {
		id,
		role: "assistant",
		content: [
			{ type: "text", text: "请回答以下检验题：" },
			{
				type: "toolCall",
				id: callId,
				name: "quiz",
				arguments: {
					question: "Which component encodes the input?",
					options: [{ label: "Encoder" }, { label: "Decoder" }, { label: "Loss" }],
					correctAnswer: "Encoder",
					explanation: "The encoder processes the input.",
					type: "check",
				},
			},
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

function sseResponse(events: Record<string, unknown>[]): Response {
	const body = `${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(body, {
		status: 200,
		headers: { "Content-Type": "text/event-stream" },
	});
}

function makePaperState(overrides?: Partial<PaperSessionState>): PaperSessionState {
	return {
		source: { kind: "mineru-cache", cacheKey: "c".repeat(64) + "_standard", label: "paper.pdf" },
		status: "ready",
		sectionMode: "threads",
		activeSectionId: "overview",
		artifacts: { markdownPath: "/tmp/p.md", pageCount: 2, title: "Lifecycle Paper" },
		outline: {
			version: 1,
			sections: [
				{ id: "abstract", title: "Abstract", depth: 1, pageStart: 1, pageEnd: 1 },
				{ id: "method-encoder", title: "1.1 Encoder", depth: 1, pageStart: 2, pageEnd: 2 },
			],
		},
		sections: {
			overview: {
				sectionId: "overview",
				messages: [makeMsg("ov_u1", "user", "开始"), makeMsg("ov_a1", "assistant", "全篇鸟瞰讲解")],
				updatedAt: new Date().toISOString(),
			},
			abstract: {
				sectionId: "abstract",
				messages: [],
				updatedAt: new Date().toISOString(),
				title: "Abstract",
				pageStart: 1,
				pageEnd: 1,
			},
			"method-encoder": {
				sectionId: "method-encoder",
				messages: [],
				updatedAt: new Date().toISOString(),
				title: "1.1 Encoder",
				pageStart: 2,
				pageEnd: 2,
			},
			synthesis: {
				sectionId: "synthesis",
				messages: [],
				updatedAt: new Date().toISOString(),
			},
		},
		...overrides,
	};
}

let restoreDom: (() => void) | null = null;
afterEach(() => {
	restoreDom?.();
	restoreDom = null;
});

describe("Paper section-threads lifecycle UI (Ticket 03)", () => {
	it("supports sequential continue + empty-Enter, early synthesis, reread, confirmed reset, pending check isolation, archived read-only, and 409 jump-back", async () => {
		const { dom, restore } = installDom();
		restoreDom = restore;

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

		const chatId = "paper_life_1";
		let paperState = makePaperState({
			sections: {
				...makePaperState().sections!,
				"old-intro": {
					sectionId: "old-intro",
					archived: true,
					title: "Old Intro (Archived)",
					pageStart: 1,
					pageEnd: 1,
					messages: [makeMsg("arch_u1", "user", "旧版问题"), makeMsg("arch_a1", "assistant", "旧版归档讲解内容")],
					updatedAt: new Date().toISOString(),
				},
			},
		});

		const chatPosts: Array<{ url: string; body: Record<string, unknown> }> = [];
		const paperPosts: Array<{ url: string; body: Record<string, unknown> }> = [];
		const streamCalls: string[] = [];
		let simulate409RunningSection: string | null = null;
		let resolveReset: ((response: Response) => void) | undefined;
		let delayReset = false;

		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.includes("/api/chats/") && url.endsWith("/paper") && method === "PATCH") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { activeSectionId: string };
				paperState = { ...paperState, activeSectionId: body.activeSectionId };
				return new Response(JSON.stringify({ ok: true, activeSectionId: body.activeSectionId }), { status: 200 });
			}
			if (url.includes("/api/chats/") && url.endsWith("/paper") && method === "POST") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string; sectionId?: string };
				paperPosts.push({ url, body });
				if (body.action === "reset-section" && body.sectionId) {
					const sec = paperState.sections?.[body.sectionId];
					if (sec) {
						paperState = {
							...paperState,
							sections: {
								...paperState.sections!,
								[body.sectionId]: { ...sec, messages: [], digest: undefined },
							},
						};
					}
					const response = new Response(JSON.stringify({ ok: true, paper: paperState }), { status: 200 });
					if (delayReset) return await new Promise<Response>((resolve) => { resolveReset = () => resolve(response); });
					return response;
				}
				return new Response(JSON.stringify({ ok: true, paper: paperState }), { status: 200 });
			}
			if (url.endsWith("/api/chat") && method === "POST") {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				chatPosts.push({ url, body });
				if (simulate409RunningSection && body.sectionId !== simulate409RunningSection) {
					return new Response(
						JSON.stringify({ error: "A turn is already running", runningSectionId: simulate409RunningSection }),
						{ status: 409, headers: { "Content-Type": "application/json" } },
					);
				}
				if (typeof body.sectionId === "string") paperState = { ...paperState, activeSectionId: body.sectionId };
				return new Response(JSON.stringify({ ok: true, sectionId: body.sectionId }), { status: 200 });
			}
			if (url.includes("/api/chats/") && url.includes("/stream")) {
				streamCalls.push(url);
				if (simulate409RunningSection) {
					return sseResponse([
						{ type: "turn-meta", runningSectionId: simulate409RunningSection },
						{ type: "message_update", message: makeMsg("stream_a1", "assistant", "续接到的实时流内容") },
						{ type: "turn-settled" },
					]);
				}
				return sseResponse([{ type: "turn-settled" }]);
			}
			if (url.includes("/api/chats/") && url.includes("view=stats")) {
				return new Response(JSON.stringify({ turns: [], pricing: { totalCost: 0, totalTokens: 0 } }), { status: 200 });
			}
			if (url.includes(`/api/chats/${chatId}`) && !url.includes("/side-chats") && !url.includes("/paper/document") && method === "GET") {
				const activeId = paperState.activeSectionId ?? "overview";
				return new Response(
					JSON.stringify({
						id: chatId,
						title: "Lifecycle Paper",
						kind: "paper",
						paper: paperState,
						messages: paperState.sections?.[activeId]?.messages ?? [],
						turns: [],
						pricing: { totalCost: 0, totalTokens: 0 },
						turnInFlight: Boolean(simulate409RunningSection),
						runningSectionId: simulate409RunningSection,
						compacting: false,
						coverage: null,
					}),
					{ status: 200 },
				);
			}
			if (url.includes("/paper/document")) {
				return new Response(
					JSON.stringify({
						title: "Lifecycle Paper",
						pageCount: 2,
						hasPdf: false,
						bilingual: false,
						sections: [],
						paragraphs: [{ id: "p1", index: 1, page: 1, text: "Abstract text.", sectionId: "abstract" }],
						figures: [],
						ignoredFigures: [],
						translations: {},
					}),
					{ status: 200 },
				);
			}
			if (url.includes("/side-chats")) {
				return new Response(JSON.stringify({ threads: [] }), { status: 200 });
			}
			if (url.includes("/api/jobs") || url.includes("/api/plugins") || url.includes("/api/settings") || url.includes("/api/models")) {
				return new Response(
					JSON.stringify({
						jobs: [],
						plugins: [],
						providers: [{ id: "openrouter", name: "OpenRouter", keyPresent: true }],
						models: [],
						slots: { strong: { model: "test" }, cheap: { model: "test" }, vision: { model: "test" } },
					}),
					{ status: 200 },
				);
			}
			return new Response(JSON.stringify({}), { status: 200 });
		}) as typeof globalThis.fetch;

		const container = dom.document.getElementById("root")!;
		let root: Root | null = null;
		const wrapChat = (el: React.ReactElement) => (
			<AppRouterContext.Provider value={router}>
				<PathnameContext.Provider value="/c/test">
					<ServerEventsProvider connect={() => ({ onEvent: () => () => {}, onOpen: () => () => {}, close: () => {} }) as never}>
						<PluginsProvider>
							<AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}>
								<SidebarProvider>
									<ActivityProvider>
										<InteractionLayersProvider>
											<SettingsDialogProvider>{el}</SettingsDialogProvider>
										</InteractionLayersProvider>
									</ActivityProvider>
								</SidebarProvider>
							</AppearanceProvider>
						</PluginsProvider>
					</ServerEventsProvider>
				</PathnameContext.Provider>
			</AppRouterContext.Provider>
		);

		try {
			await act(async () => {
				root = createRoot(container);
				root.render(
					wrapChat(
						<Chat
							key={chatId}
							chatId={chatId}
							title="Lifecycle Paper"
							kind="paper"
							initialConfigured={true}
							initialPaper={paperState}
							initialMessages={paperState.sections!.overview!.messages}
						/>,
					),
				);
			});

			// 1. "继续 / 下一节" button renders on overview & clicking it advances to "abstract"
			const continueBtn = container.querySelector('[data-testid="paper-continue-button"]') as HTMLButtonElement | null;
			assert.ok(continueBtn, "Continue/Next section button should render when overview has assistant turn");
			await act(async () => {
				continueBtn.closest("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
			});
			assert.equal(chatPosts.at(-1)?.body.input && (chatPosts.at(-1)!.body.input as { type?: string }).type, "paper-continue");
			assert.ok(container.querySelector('[data-testid="paper-section-switcher"]')?.textContent?.includes("Abstract"));

			// 2. Empty-Enter also triggers "继续 / 下一节" when idle
			const prevPosts = chatPosts.length;
			await act(async () => {
				const enterEv = Object.assign(new dom.window.Event("keydown", { bubbles: true }), { key: "Enter" });
				dom.window.dispatchEvent(enterEv);
			});
			// Note: since abstract is empty after optimistic switch, continueReady is false there; test Enter on overview:
			// Switch back to overview and press Enter
			const dirToggle = container.querySelector('[data-testid="paper-section-directory-toggle"]') as HTMLElement;
			await act(async () => { dirToggle.click(); });
			const ovBtn = container.querySelector('[data-section-item="overview"]') as HTMLButtonElement;
			await act(async () => { ovBtn.click(); });
			await act(async () => {
				const enterEv = Object.assign(new dom.window.Event("keydown", { bubbles: true }), { key: "Enter" });
				dom.window.dispatchEvent(enterEv);
			});
			assert.ok(chatPosts.length > prevPosts, "Pressing Enter on empty composer should trigger paper-continue");

			// 3. Early manual "生成收尾复盘"
			await act(async () => { dirToggle.click(); });
			const synBtn = container.querySelector('[data-section-item="synthesis"]') as HTMLButtonElement;
			await act(async () => { synBtn.click(); });
			const startSynBtn = container.querySelector('[data-testid="paper-section-start-button"]') as HTMLButtonElement;
			assert.ok(startSynBtn?.textContent?.includes("生成收尾复盘"));
			await act(async () => { startSynBtn.click(); });
			assert.equal((chatPosts.at(-1)?.body.input as { type?: string; sectionId?: string }).sectionId, "synthesis");

			// 4. Reread & Confirmed Reset on a populated section ("abstract")
			paperState = makePaperState({
				activeSectionId: "abstract",
				sections: {
					...paperState.sections!,
					abstract: {
						sectionId: "abstract",
						title: "Abstract",
						pageStart: 1,
						pageEnd: 1,
						messages: [
							makeMsg("abs_u1", "user", "开始"),
							makeQuizAssistantMsg("abs_q1", "call_quiz_1"),
						],
						updatedAt: new Date().toISOString(),
					},
				},
			});

			await act(async () => {
				root!.render(
					wrapChat(
						<Chat
							key={`${chatId}_pending`}
							chatId={chatId}
							title="Lifecycle Paper"
							kind="paper"
							initialConfigured={true}
							initialPaper={paperState}
							initialMessages={paperState.sections!.abstract!.messages}
						/>,
					),
				);
			});

			// 5. Pending check is scoped to abstract: dock renders on abstract, directory marks abstract, switching to method-encoder unblocks!
			assert.ok(container.textContent?.includes("Which component encodes the input?"), "Pending quiz should render on abstract");
			await act(async () => {
				(container.querySelector('[data-testid="paper-section-directory-toggle"]') as HTMLElement).click();
			});
			const absDirItem = container.querySelector('[data-section-item="abstract"]');
			assert.equal(absDirItem?.getAttribute("data-section-pending-check"), "true");

			// Collapsible archived section check while directory is open
			const archToggle = container.querySelector('[data-testid="paper-section-archived-toggle"]') as HTMLButtonElement;
			assert.ok(archToggle, "Archived sections toggle should render at bottom of directory");
			assert.equal(container.querySelector('[data-section-item="old-intro"]'), null, "Archived section should be collapsed initially");
			await act(async () => { archToggle.click(); });
			const oldIntroBtn = container.querySelector('[data-section-item="old-intro"]') as HTMLButtonElement;
			assert.ok(oldIntroBtn, "Archived section should appear when expanded");

			// Click archived section -> read-only banner + history visible + no send
			await act(async () => { oldIntroBtn.click(); });
			assert.ok(container.querySelector('[data-testid="paper-section-archived-banner"]'), "Archived banner should render");
			assert.ok(container.textContent?.includes("旧版归档讲解内容"));
			assert.equal(container.querySelector('[data-testid="paper-continue-button"]'), null);

			// Switch to method-encoder -> pending quiz dock is NOT shown
			await act(async () => {
				(container.querySelector('[data-testid="paper-section-directory-toggle"]') as HTMLElement).click();
			});
			await act(async () => {
				(container.querySelector('[data-section-item="method-encoder"]') as HTMLButtonElement).click();
			});
			assert.ok(!container.textContent?.includes("Which component encodes the input?"), "Pending quiz must not block method-encoder");

			// Switch back to abstract -> pending quiz dock is still intact!
			await act(async () => {
				(container.querySelector('[data-testid="paper-section-directory-toggle"]') as HTMLElement).click();
			});
			await act(async () => {
				(container.querySelector('[data-section-item="abstract"]') as HTMLButtonElement).click();
			});
			assert.ok(container.textContent?.includes("Which component encodes the input?"), "Pending quiz should reappear when returning to abstract");

			// 6. Reread & Confirmed Reset (use a non-pending abstract state)
			paperState = makePaperState({
				activeSectionId: "abstract",
				sections: {
					...paperState.sections!,
					abstract: {
						sectionId: "abstract",
						title: "Abstract",
						pageStart: 1,
						pageEnd: 1,
						messages: [makeMsg("abs_u2", "user", "讲解"), makeMsg("abs_a2", "assistant", "Abstract 讲解正文")],
						updatedAt: new Date().toISOString(),
					},
				},
			});
			await act(async () => {
				root!.render(
					wrapChat(
						<Chat
							key={`${chatId}_reread`}
							chatId={chatId}
							title="Lifecycle Paper"
							kind="paper"
							initialConfigured={true}
							initialPaper={paperState}
							initialMessages={paperState.sections!.abstract!.messages}
						/>,
					),
				);
			});

			// Reread button
			await act(async () => {
				(container.querySelector('[data-testid="paper-section-menu-toggle"]') as HTMLButtonElement).click();
			});
			await act(async () => {
				(container.querySelector('[data-testid="paper-section-reread-button"]') as HTMLButtonElement).click();
			});
			assert.equal((chatPosts.at(-1)?.body.input as { type?: string }).type, "paper-reread");

			// Reset with confirmation cancel then confirm
			await act(async () => {
				(container.querySelector('[data-testid="paper-section-menu-toggle"]') as HTMLButtonElement).click();
			});
			await act(async () => {
				(container.querySelector('[data-testid="paper-section-reset-button"]') as HTMLButtonElement).click();
			});
			assert.ok(container.querySelector('[data-testid="paper-section-reset-confirm-dialog"]'));
			await act(async () => {
				(container.querySelector('[data-testid="paper-section-reset-cancel"]') as HTMLButtonElement).click();
			});
			assert.equal(paperPosts.length, 0, "Cancelling reset must not call POST /paper");

			await act(async () => {
				(container.querySelector('[data-testid="paper-section-menu-toggle"]') as HTMLButtonElement).click();
			});
			await act(async () => {
				(container.querySelector('[data-testid="paper-section-reset-button"]') as HTMLButtonElement).click();
			});
			delayReset = true;
			await act(async () => {
				(container.querySelector('[data-testid="paper-section-reset-confirm"]') as HTMLButtonElement).click();
			});
			assert.equal(paperPosts.at(-1)?.body.action, "reset-section");
			assert.equal(paperPosts.at(-1)?.body.sectionId, "abstract");
			await act(async () => { (container.querySelector('[data-testid="paper-section-directory-toggle"]') as HTMLButtonElement).click(); });
			await act(async () => { (container.querySelector('[data-section-item="overview"]') as HTMLButtonElement).click(); });
			await act(async () => { resolveReset!(new Response()); });
			assert.ok(container.querySelector('[data-testid="paper-section-switcher"]')?.textContent?.includes("\u5168\u7bc7\u9e1f\u77b0"), "Late reset must preserve the selected section");
			assert.ok(container.textContent?.includes("\u5168\u7bc7\u9e1f\u77b0\u8bb2\u89e3"), "Late reset must preserve the selected section messages");
			await act(async () => { (container.querySelector('[data-testid="paper-section-directory-toggle"]') as HTMLButtonElement).click(); });
			await act(async () => { (container.querySelector('[data-section-item="abstract"]') as HTMLButtonElement).click(); });
			assert.ok(container.querySelector('[data-testid="paper-section-empty-state"]'), "Returning to the reset section should show its empty state");

			// 7. Non-blocking switch during background generation + 409 conflict jump-back + stream reattach
			simulate409RunningSection = "abstract";
			paperState = makePaperState({ activeSectionId: "method-encoder" });
			await act(async () => {
				root!.render(
					wrapChat(
						<Chat
							key={`${chatId}_running`}
							chatId={chatId}
							title="Lifecycle Paper"
							kind="paper"
							initialConfigured={true}
							initialPaper={paperState}
							initialMessages={[]}
							initiallyInFlight={true}
							initialRunningSectionId="abstract"
						/>,
					),
				);
			});

			const jumpRunningBtn = container.querySelector('[data-testid="paper-section-jump-running"]') as HTMLButtonElement;
			assert.ok(jumpRunningBtn, "Switcher bar should show jump-to-running pill when another section is generating");

			// Try starting method-encoder while abstract is running -> 409 conflict banner
			const startEncBtn = container.querySelector('[data-testid="paper-section-start-button"]') as HTMLButtonElement;
			assert.ok(startEncBtn);
			await act(async () => {
				startEncBtn.click();
			});
			const conflictBanner = container.querySelector('[data-testid="paper-section-conflict-banner"]');
			assert.ok(conflictBanner, "409 conflict banner should render when another section is running");

			// Click jump-back button -> switches to abstract and reattaches to /stream
			const streamCallsBefore = streamCalls.length;
			await act(async () => {
				(container.querySelector('[data-testid="paper-section-conflict-jump"]') as HTMLButtonElement).click();
			});
			assert.ok(streamCalls.length > streamCallsBefore, "Switching back to running section should reattach to /stream");
		} finally {
			if (root) {
				await act(async () => {
					root!.unmount();
				});
			}
		}
	});
});

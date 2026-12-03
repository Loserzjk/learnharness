/**
 * Frontend seam tests for on-demand paragraph & section translation UI (Ticket 04):
 * - Cross-language vs same-language visibility of 「译此段」 / 「译本节」
 * - Loading state preventing duplicate submit & immediate render below original
 * - Error state + retry without losing scroll position
 */

import React from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";

function installDom() {
	const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
	const storageMap = new Map<string, string>();
	const localStorageMock = {
		getItem: (k: string) => storageMap.get(k) ?? null,
		setItem: (k: string, v: string) => storageMap.set(k, v),
		removeItem: (k: string) => storageMap.delete(k),
		clear: () => storageMap.clear(),
	};
	const mockLocation = { hash: "", pathname: "/c/test", search: "", href: "http://localhost/c/test" };

	class MockResizeObserver {
		observe() {}
		unobserve() {}
		disconnect() {}
	}

	(dom.HTMLElement.prototype as unknown as { getAnimations?: () => unknown[] }).getAnimations = () => [];
	(globalThis as Record<string, unknown>).location = mockLocation;
	Object.assign(dom.window, {
		location: mockLocation,
		innerWidth: 1280,
		localStorage: localStorageMock,
		ResizeObserver: MockResizeObserver,
	});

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

const BILINGUAL_DOC = {
	title: "On-Demand Paper",
	pageCount: 2,
	hasPdf: false,
	bilingual: true,
	sections: [
		{ id: "sec-1", title: "1 Introduction", depth: 2, pageStart: 1, pageEnd: 1, paragraphStart: 1, paragraphEnd: 3, images: [] },
		{ id: "sec-2", title: "2 Method", depth: 2, pageStart: 2, pageEnd: 2, paragraphStart: 4, paragraphEnd: 6, images: [] },
	],
	paragraphs: [
		{ index: 1, id: "p1", page: 1, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "## 1 Introduction", images: [] },
		{ index: 2, id: "p2", page: 1, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "Already translated paragraph.", images: [] },
		{ index: 3, id: "p3", page: 1, sectionId: "sec-1", sectionTitle: "1 Introduction", text: "Untranslated intro paragraph.", images: [] },
		{ index: 4, id: "p4", page: 2, sectionId: "sec-2", sectionTitle: "2 Method", text: "## 2 Method", images: [] },
		{ index: 5, id: "p5", page: 2, sectionId: "sec-2", sectionTitle: "2 Method", text: "Method paragraph one.", images: [] },
		{ index: 6, id: "p6", page: 2, sectionId: "sec-2", sectionTitle: "2 Method", text: "Method paragraph two.", images: [] },
	],
	translations: {
		p2: "已翻译的引言段。",
	},
};

describe("On-demand paragraph & section translation UI (Ticket 04)", () => {
	it("treats anchored native headings as section controls and excludes them from translation requests", async () => {
		const { dom, restore } = installDom();
		const document = {
			...BILINGUAL_DOC,
			paragraphs: BILINGUAL_DOC.paragraphs.map(p => p.id === "p1" ? { ...p, text: '<a id="introduction"></a>\n## 1 Introduction' } : p),
		};
		const requests: unknown[] = [];
		globalThis.fetch = async (input, init) => {
			if (String(input).endsWith("/paper/document")) return Response.json(document);
			if (String(input).endsWith("/paper/translate")) {
				requests.push(JSON.parse(String(init?.body)));
				return Response.json({ translations: { p3: "引言译文。" }, cached: false });
			}
			return new Response("Not found", { status: 404 });
		};
		let root: ReturnType<typeof createRoot> | undefined;
		try {
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const container = dom.document.getElementById("root")!;
			root = createRoot(container);
			await act(async () => root!.render(
				<PaperWorkbench chatId="anchored-heading" paperState={{ source: { kind: "pdf", sourcePath: "/tmp/a.pdf" }, status: "ready" }} messages={[]}>
					<div>Discussion</div>
				</PaperWorkbench>,
			));
			assert.ok(!container.querySelector('[data-testid="paper-translate-paragraph-p1"]'), "A heading must not offer paragraph translation");
			const sectionButton = container.querySelector('[data-testid="paper-translate-section-sec-1"]') as HTMLButtonElement;
			assert.ok(sectionButton);
			await act(async () => sectionButton.click());
			assert.deepEqual(requests, [{ paragraphId: "p3" }]);
			assert.equal(container.querySelector('[data-testid="paper-translate-section-sec-1"]'), null);
		} finally {
			await act(async () => root?.unmount());
			restore();
		}
	});

	it("shows 「译此段」/「译本节」 in cross-language sessions, prevents duplicate submits while loading, and renders translations", async () => {
		const { dom, restore } = installDom();
		const translateCalls: Array<{ url: string; body: unknown }> = [];
		let resolvePending: ((res: Response) => void) | null = null;

		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/paper/document")) {
				return new Response(JSON.stringify(BILINGUAL_DOC), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url.endsWith("/paper/translate")) {
				const body = init?.body ? JSON.parse(String(init.body)) : {};
				translateCalls.push({ url, body });
				if ((body as { paragraphId?: string }).paragraphId === "p3") {
					return new Promise<Response>((resolve) => {
						resolvePending = resolve;
					});
				}
				return new Response(
					JSON.stringify({
						translations: {
							p5: "方法第一段译文。",
							p6: "方法第二段译文。",
						},
						cached: false,
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response("Not found", { status: 404 });
		}) as typeof fetch;

		let root: ReturnType<typeof createRoot> | null = null;
		try {
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const container = dom.document.getElementById("root")!;
			root = createRoot(container);

			await act(async () => {
				root!.render(
					<PaperWorkbench
						chatId="chat_od_1"
						paperState={{ source: { kind: "pdf", sourcePath: "/tmp/a.pdf", label: "a.pdf" }, status: "ready" }}
						messages={[]}
					>
						<div>Right pane</div>
					</PaperWorkbench>,
				);
			});

			// p2 already has translation -> no 「译此段」; p3 untranslated -> has 「译此段」
			assert.equal(container.querySelector('[data-testid="paper-translate-paragraph-p2"]'), null);
			const btnP3 = container.querySelector('[data-testid="paper-translate-paragraph-p3"]') as HTMLButtonElement | null;
			assert.ok(btnP3, "Untranslated paragraph p3 should show 「译此段」");
			assert.match(btnP3.textContent ?? "", /译此段/);

			// sec-1 has untranslated p3 and sec-2 has p5, p6 -> both show 「译本节」
			const btnSec1 = container.querySelector('[data-testid="paper-translate-section-sec-1"]') as HTMLButtonElement | null;
			const btnSec2 = container.querySelector('[data-testid="paper-translate-section-sec-2"]') as HTMLButtonElement | null;
			assert.ok(btnSec1 && btnSec2);
			assert.match(btnSec2.textContent ?? "", /译本节/);

			// Click 「译此段」 on p3 -> enters loading state and prevents duplicate click
			await act(async () => {
				btnP3.click();
			});
			const loadingBtnP3 = container.querySelector('[data-testid="paper-translate-paragraph-p3"]') as HTMLButtonElement | null;
			assert.ok(loadingBtnP3?.disabled, "Button should be disabled while translating");
			assert.match(loadingBtnP3?.textContent ?? "", /翻译中/);

			// Duplicate click while loading does not fire a second request
			await act(async () => {
				loadingBtnP3!.click();
			});
			assert.equal(translateCalls.length, 1);

			// Resolve p3 translation
			await act(async () => {
				resolvePending!(
					new Response(JSON.stringify({ translations: { p3: "按需翻译的引言段。" }, cached: false }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
				);
			});

			const p3Trans = container.querySelector('[data-paper-translation-id="p3"]');
			assert.ok(p3Trans, "Translated p3 should render immediately below original");
			assert.match(p3Trans.textContent ?? "", /按需翻译的引言段。/);
			// sec-1 now has all body paragraphs translated -> 「译本节」 disappears
			assert.equal(container.querySelector('[data-testid="paper-translate-section-sec-1"]'), null);

			// Click 「译本节」 on sec-2 -> sends paragraphIds: ["p5", "p6"] and renders both
			await act(async () => {
				btnSec2.click();
			});
			assert.equal(translateCalls.length, 2);
			assert.deepEqual((translateCalls[1]!.body as { paragraphIds?: string[] }).paragraphIds, ["p5", "p6"]);
			assert.match(container.querySelector('[data-paper-translation-id="p5"]')?.textContent ?? "", /方法第一段译文。/);
			assert.match(container.querySelector('[data-paper-translation-id="p6"]')?.textContent ?? "", /方法第二段译文。/);
			assert.equal(container.querySelector('[data-testid="paper-translate-section-sec-2"]'), null);
		} finally {
			if (root) {
				await act(async () => {
					root!.unmount();
				});
			}
			restore();
		}
	});

	it("hides translate buttons in same-language sessions and supports error + retry without losing scrollTop", async () => {
		const { dom, restore } = installDom();
		let mode: "same-lang" | "fail-then-succeed" = "same-lang";
		let attempt = 0;

		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/paper/document")) {
				return new Response(
					JSON.stringify({
						...BILINGUAL_DOC,
						bilingual: mode !== "same-lang",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url.endsWith("/paper/translate")) {
				attempt += 1;
				if (attempt === 1) {
					return new Response(
						JSON.stringify({ code: "models_not_configured", error: "No model configured — set up your models first" }),
						{ status: 503, headers: { "Content-Type": "application/json" } },
					);
				}
				return new Response(
					JSON.stringify({ translations: { p3: "重试成功后的译文。" }, cached: false }),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response("Not found", { status: 404 });
		}) as typeof fetch;

		let root: ReturnType<typeof createRoot> | null = null;
		try {
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const container = dom.document.getElementById("root")!;
			root = createRoot(container);

			// 1. Same-language session hides 「译此段」 and 「译本节」
			await act(async () => {
				root!.render(
					<PaperWorkbench
						chatId="chat_same_lang"
						paperState={{ source: { kind: "pdf", sourcePath: "/tmp/zh.pdf", label: "zh.pdf" }, status: "ready" }}
						messages={[]}
					>
						<div>Right</div>
					</PaperWorkbench>,
				);
			});
			assert.equal(container.querySelector('[data-testid="paper-translate-paragraph-p3"]'), null);
			assert.equal(container.querySelector('[data-testid="paper-translate-section-sec-1"]'), null);

			// 2. Bilingual session: failure shows error + retry and preserves scrollTop
			mode = "fail-then-succeed";
			await act(async () => {
				root!.render(
					<PaperWorkbench
						chatId="chat_retry"
						paperState={{ source: { kind: "pdf", sourcePath: "/tmp/en.pdf", label: "en.pdf" }, status: "ready" }}
						messages={[]}
					>
						<div>Right</div>
					</PaperWorkbench>,
				);
			});

			const scroller = container.querySelector('[data-testid="paper-structured-reader"]') as HTMLElement;
			scroller.scrollTop = 420;

			const btnP3 = container.querySelector('[data-testid="paper-translate-paragraph-p3"]') as HTMLButtonElement;
			await act(async () => {
				btnP3.click();
			});

			const errorEl = container.querySelector('[data-testid="paper-translate-error-p3"]');
			assert.ok(errorEl, "Should show inline error on failed translation");
			assert.match(errorEl.textContent ?? "", /No model configured/);
			assert.equal(scroller.scrollTop, 420, "Scroll position must not be lost on error");

			const retryBtn = container.querySelector('[data-testid="paper-translate-retry-p3"]') as HTMLButtonElement;
			assert.ok(retryBtn);
			await act(async () => {
				retryBtn.click();
			});

			assert.equal(container.querySelector('[data-testid="paper-translate-error-p3"]'), null);
			assert.match(container.querySelector('[data-paper-translation-id="p3"]')?.textContent ?? "", /重试成功后的译文。/);
			assert.equal(scroller.scrollTop, 420, "Scroll position must not be lost on retry success");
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

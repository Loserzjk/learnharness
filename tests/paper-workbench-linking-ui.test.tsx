/**
 * Frontend seam tests for Ticket 05:
 * - Inline 定位锚点 ([¶N], [¶N–M], [Fig. X] / [图 X]) chips, hover preview & cross-view linking
 * - Historical Paper session figure mention conservative matching (skipping code & math)
 * - Smart follow state machine (following vs detached + 「回到当前精读位置」)
 * - Narrow viewport (< 960px) 「返回精读」 return flow
 * - Reverse linking in 精排双语视图 (「查看讲解」)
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

const SNAP_1D = "d".repeat(64);
const SNAP_1E = "e".repeat(64);
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function makePdfLoader() {
	return async () => ({
		pageCount: 2,
		getPageSize: () => ({ width: 600, height: 800 }),
		renderPage: async () => {},
	});
}

function makeDocPayload(opts?: { hasPdf?: boolean }) {
	return {
		title: "Test Paper",
		pageCount: 2,
		hasPdf: opts?.hasPdf ?? true,
		bilingual: true,
		sections: [
			{
				id: "sec-1",
				title: "1 Introduction",
				depth: 1,
				pageStart: 1,
				pageEnd: 2,
				paragraphStart: 1,
				paragraphEnd: 3,
				images: [],
			},
		],
		paragraphs: [
			{
				index: 1,
				id: "p1",
				page: 1,
				sectionId: "sec-1",
				sectionTitle: "1 Introduction",
				text: "Attention mechanisms allow modeling dependencies without recurrence. This is the second sentence.",
				images: [],
			},
			{
				index: 2,
				id: "p2",
				page: 1,
				sectionId: "sec-1",
				sectionTitle: "1 Introduction",
				text: "Self-attention relates different positions of a single sequence.",
				images: [],
			},
			{
				index: 3,
				id: "p3",
				page: 2,
				sectionId: "sec-1",
				sectionTitle: "1 Introduction",
				text: "Experimental results in Fig. 1d show strong accuracy gains.",
				images: ["images/fig1d.png"],
			},
		],
		figures: [
			{
				page: 2,
				items: [
					{
						id: "p3#0",
						page: 2,
						path: "images/fig1d.png",
						assetUrl: "/api/chats/c1/paper/asset?kind=image&path=images%2Ffig1d.png",
						caption: "Fig. 1d: Accuracy gains across benchmarks.",
						label: "Fig. 1d",
						paragraphId: "p3",
					},
					{
						id: "p3#1",
						page: 2,
						path: "images/fig1e.png",
						assetUrl: "/api/chats/c1/paper/asset?kind=image&path=images%2Ffig1e.png",
						caption: "图 1e 消融实验对比。",
						label: "图 1e",
						paragraphId: "p3",
					},
				],
			},
		],
		translations: {},
	};
}

function installFetchMock(docPayload: ReturnType<typeof makeDocPayload>) {
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = typeof input === "string" ? input : input.toString();
		if (url.includes("/paper/document")) {
			return new Response(JSON.stringify(docPayload), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}
		if (url.includes("/images/")) {
			return new Response(
				JSON.stringify({ mimeType: "image/png", data: PNG_B64, width: 10, height: 10 }),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}
		return new Response("{}", { status: 404 });
	}) as typeof fetch;
}

describe("PaperWorkbench bidirectional linking, inline anchors & smart follow (Ticket 05)", () => {
	it("renders inline [¶N], [¶N–M], and [Fig. X] anchors as clickable chips with hover preview and cross-view linking", async () => {
		const env = installDom();
		try {
			installFetchMock(makeDocPayload({ hasPdf: true }));
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const { MessageResponse } = await import("../components/ai-elements/message.tsx");
			const { PaperFigureStage } = await import("../components/paper-figure-stage.tsx");
			void PaperFigureStage;

			const messages: LhViewMessage[] = [
				{
					id: "msg-1",
					role: "assistant",
					parts: [
						{
							type: "tool-show_image",
							state: "output-available",
							toolCallId: "img-1d",
							output: {
								path: "images/fig1d.png",
								caption: "Fig. 1d: Accuracy gains across benchmarks.",
								mimeType: "image/png",
								snapshotId: SNAP_1D,
								width: 100,
								height: 100,
							},
						} as LhViewMessage["parts"][number],
						{
							type: "tool-show_image",
							state: "output-available",
							toolCallId: "img-1e",
							output: {
								path: "images/fig1e.png",
								caption: "图 1e 消融实验对比。",
								mimeType: "image/png",
								snapshotId: SNAP_1E,
								width: 100,
								height: 100,
							},
						} as LhViewMessage["parts"][number],
						{
							type: "text",
							id: "msg-1-text",
							text: "核心思路见 [¶1]，延伸推导见 [¶2–3]，实验曲线见 [Fig. 1d] 与 [图 1e]。",
						},
					],
				},
			];

			const container = env.dom.document.getElementById("root")!;
			const root = createRoot(container);
			const scrolledIds: string[] = [];

			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="c1"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: "a".repeat(64) + "_standard" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/paper.md", pdfPath: "/tmp/paper.pdf" },
						}}
						messages={messages}
						pdfLoader={makePdfLoader()}
					>
						<div data-testid="right-chat">
							<MessageResponse>
								{(messages[0]!.parts[2] as { text: string }).text}
							</MessageResponse>
						</div>
					</PaperWorkbench>,
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});

			// Stub scrollIntoView on paragraphs to verify scroll invocation
			for (const el of Array.from(container.querySelectorAll("[data-paper-paragraph-id]"))) {
				(el as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {
					scrolledIds.push((el as HTMLElement).getAttribute("data-paper-paragraph-id") ?? "");
				};
			}

			const anchors = Array.from(container.querySelectorAll('[data-testid="paper-inline-anchor"]')) as HTMLButtonElement[];
			assert.equal(anchors.length, 4, "should render 4 inline anchor chips");

			const p1Anchor = anchors.find((a) => a.textContent?.includes("¶1"))!;
			assert.ok(p1Anchor, "should find [¶1] anchor");
			assert.equal(p1Anchor.getAttribute("data-anchor-kind"), "paragraph");
			const p1Preview = p1Anchor.getAttribute("data-anchor-preview") ?? p1Anchor.getAttribute("title") ?? "";
			assert.ok(p1Preview.includes("Attention mechanisms"), `hover preview should include paragraph first sentence, got: ${p1Preview}`);
			assert.ok(p1Preview.includes("p. 1"), `hover preview should include page number, got: ${p1Preview}`);

			// Click [¶1] -> activates & pulses p1 and scrolls to p1
			await act(async () => {
				p1Anchor.click();
				await new Promise((r) => setTimeout(r, 20));
			});
			const p1Block = container.querySelector('[data-paper-paragraph-id="p1"]')!;
			assert.equal(p1Block.getAttribute("data-paper-active"), "true");
			assert.equal(p1Block.getAttribute("data-paper-pulse"), "true");
			assert.ok(scrolledIds.includes("p1"), "clicking [¶1] should scroll to p1");

			// Click [Fig. 1d] -> pins Fig. 1d in PaperFigureStage
			const fig1dAnchor = anchors.find((a) => a.textContent?.includes("Fig. 1d"))!;
			assert.ok(fig1dAnchor, "should find [Fig. 1d] anchor");
			assert.equal(fig1dAnchor.getAttribute("data-anchor-kind"), "figure");
			const figPreview = fig1dAnchor.getAttribute("data-anchor-preview") ?? fig1dAnchor.getAttribute("title") ?? "";
			assert.ok(figPreview.includes("Accuracy gains"), `figure preview should include caption, got: ${figPreview}`);

			// First collapse stage so we verify clicking [Fig. 1d] expands & switches to it
			const collapseStageBtn = container.querySelector('[data-testid="paper-figure-stage-collapse"]') as HTMLButtonElement | null;
			if (collapseStageBtn) {
				await act(async () => {
					collapseStageBtn.click();
				});
			}
			await act(async () => {
				fig1dAnchor.click();
			});
			const stageCaption = container.querySelector('[data-testid="paper-figure-stage-caption"]');
			assert.ok(stageCaption?.textContent?.includes("Fig. 1d"), "clicking [Fig. 1d] should open & switch stage to Fig. 1d");

			// Switch to PDF view and click [¶2–3] -> jumps PDF to page 1 (start of range)
			const pdfToggle = container.querySelector('[data-testid="paper-view-pdf"]') as HTMLButtonElement;
			await act(async () => {
				pdfToggle.click();
				await new Promise((r) => setTimeout(r, 20));
			});
			const p3Anchor = anchors.find((a) => a.textContent?.includes("¶2–3"))!;
			await act(async () => {
				p3Anchor.click();
				await new Promise((r) => setTimeout(r, 30));
			});
			const pdfReader = container.querySelector('[data-testid="paper-pdf-reader"]');
			assert.ok(pdfReader, "PDF reader should remain active");
			const highlightedPage = container.querySelector('[data-testid="paper-pdf-page"][data-page-located="true"]');
			assert.ok(highlightedPage, "PDF page should be highlighted when clicking paragraph anchor in PDF view");

			// Outside PaperWorkbench, MessageResponse must NOT render paper-inline-anchor
			await act(async () => {
				root.render(<MessageResponse>普通会话中的 [¶1] 和 [Fig. 1d]。</MessageResponse>);
			});
			assert.equal(
				container.querySelectorAll('[data-testid="paper-inline-anchor"]').length,
				0,
				"outside PaperWorkbench, anchors should not render as paper chips",
			);

			await act(async () => {
				root.unmount();
			});
		} finally {
			env.restore();
		}
	});

	it("conservatively upgrades historical session figure mentions (Fig. 1d, 图1e) while skipping unshown figures, code blocks, and math", async () => {
		const env = installDom();
		try {
			installFetchMock(makeDocPayload({ hasPdf: false }));
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const { MessageResponse } = await import("../components/ai-elements/message.tsx");

			const historicalText = [
				"在 Fig. 1d 中可以看到准确率上升，而 图1e 展示了消融对比；未展示的 Fig. 9z 不应升级。",
				"",
				"行内代码 `Fig. 1d` 与行内公式 $Fig. 1d$ 不应升级。",
				"",
				"```python",
				"# Fig. 1d and 图1e inside code block",
				"plot('Fig. 1d')",
				"```",
				"",
				"$$",
				"Fig. 1d + 图1e",
				"$$",
			].join("\n");

			const messages: LhViewMessage[] = [
				{
					id: "hist-1",
					role: "assistant",
					parts: [
						{
							type: "tool-show_image",
							state: "output-available",
							toolCallId: "img-1d",
							output: {
								path: "images/fig1d.png",
								caption: "Fig. 1d: Accuracy gains across benchmarks.",
								mimeType: "image/png",
								snapshotId: SNAP_1D,
								width: 100,
								height: 100,
							},
						} as LhViewMessage["parts"][number],
						{
							type: "tool-show_image",
							state: "output-available",
							toolCallId: "img-1e",
							output: {
								path: "images/fig1e.png",
								caption: "图 1e 消融实验对比。",
								mimeType: "image/png",
								snapshotId: SNAP_1E,
								width: 100,
								height: 100,
							},
						} as LhViewMessage["parts"][number],
						{
							type: "text",
							id: "hist-1-text",
							text: historicalText,
						},
					],
				},
			];

			const container = env.dom.document.getElementById("root")!;
			const root = createRoot(container);

			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="c1"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: "a".repeat(64) + "_standard" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/paper.md" },
						}}
						messages={messages}
					>
						<div data-testid="right-chat">
							<MessageResponse>{historicalText}</MessageResponse>
						</div>
					</PaperWorkbench>,
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});

			const anchors = Array.from(container.querySelectorAll('[data-testid="paper-inline-anchor"]')) as HTMLButtonElement[];
			assert.equal(anchors.length, 2, `expected only 2 prose figure anchors, got ${anchors.length}`);
			assert.ok(anchors.some((a) => a.textContent === "Fig. 1d"));
			assert.ok(anchors.some((a) => a.textContent === "图1e"));

			// Ensure no anchor inside code, pre, or math
			assert.equal(container.querySelectorAll('pre [data-testid="paper-inline-anchor"]').length, 0);
			assert.equal(container.querySelectorAll('code [data-testid="paper-inline-anchor"]').length, 0);
			assert.equal(container.querySelectorAll('.katex [data-testid="paper-inline-anchor"]').length, 0);

			// Clicking upgraded 图1e chip switches stage to 图 1e
			const fig1eBtn = anchors.find((a) => a.textContent === "图1e")!;
			await act(async () => {
				fig1eBtn.click();
			});
			const stageCaption = container.querySelector('[data-testid="paper-figure-stage-caption"]');
			assert.ok(stageCaption?.textContent?.includes("图 1e"), "clicking upgraded 图1e should switch stage to 图 1e");

			await act(async () => {
				root.unmount();
			});
		} finally {
			env.restore();
		}
	});

	it("auto-follows new turn excerpts, pauses on manual left-pane scroll without stealing scroll, and resumes on 「回到当前精读位置」", async () => {
		const env = installDom();
		try {
			installFetchMock(makeDocPayload({ hasPdf: false }));
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const { BilingualExcerptCard } = await import("../components/artifacts/bilingual-excerpt-card.tsx");

			const makeExcerptMsg = (id: string, pStart: number, pEnd: number): LhViewMessage => ({
				id,
				role: "assistant",
				parts: [
					{
						type: "tool-paper_bilingual_excerpt",
						state: "output-available",
						toolCallId: `call-${id}`,
						sourceMessageId: `src-${id}`,
						output: {
							paragraphStart: pStart,
							paragraphEnd: pEnd,
							pageStart: 1,
							pageEnd: 1,
							sectionTitle: "1 Introduction",
							bilingual: true,
							items: [{ id: `p${pStart}`, page: 1, original: `Orig ${pStart}`, translation: `译文 ${pStart}` }],
						},
					} as LhViewMessage["parts"][number],
				],
			});

			const msg1 = makeExcerptMsg("m1", 1, 1);
			const msg2 = makeExcerptMsg("m2", 2, 2);
			const msg3 = makeExcerptMsg("m3", 3, 3);

			const container = env.dom.document.getElementById("root")!;
			const root = createRoot(container);
			const scrolledIds: string[] = [];

			const renderWithMessages = async (msgs: LhViewMessage[]) => {
				await act(async () => {
					root.render(
						<PaperWorkbench
							chatId="c1"
							paperState={{
								source: { kind: "mineru-cache", cacheKey: "a".repeat(64) + "_standard" },
								status: "ready",
								artifacts: { markdownPath: "/tmp/paper.md" },
							}}
							messages={msgs}
						>
							<div>
								{msgs.map((m) => (
									<div key={m.id} data-message-id={m.id}>
										<BilingualExcerptCard part={m.parts[0] as never} />
									</div>
								))}
							</div>
						</PaperWorkbench>,
					);
				});
				await act(async () => {
					await new Promise((r) => setTimeout(r, 20));
				});
				for (const el of Array.from(container.querySelectorAll("[data-paper-paragraph-id]"))) {
					(el as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {
						scrolledIds.push((el as HTMLElement).getAttribute("data-paper-paragraph-id") ?? "");
					};
				}
			};

			// Turn 1
			await renderWithMessages([msg1]);
			assert.equal(container.querySelector('[data-testid="paper-follow-return"]'), null);

			// Turn 2 arrives while following -> auto-follows p2
			scrolledIds.length = 0;
			await renderWithMessages([msg1, msg2]);
			assert.ok(scrolledIds.includes("p2"), "new turn should auto-follow to p2 while following");
			assert.equal(
				container.querySelector('[data-paper-paragraph-id="p2"]')?.getAttribute("data-paper-active"),
				"true",
			);

			// User manually scrolls left pane away -> immediately detaches & shows 「回到当前精读位置」
			const leftScroller = container.querySelector('[data-testid="paper-structured-reader"]') as HTMLElement;
			await act(async () => {
				leftScroller.dispatchEvent(new env.dom.window.Event("scroll"));
			});
			const returnBtn = container.querySelector('[data-testid="paper-follow-return"]') as HTMLButtonElement | null;
			assert.ok(returnBtn, "should show 「回到当前精读位置」 button after manual scroll");
			assert.ok(returnBtn.textContent?.includes("回到当前精读位置"));

			// Turn 3 arrives while detached -> must NOT steal scroll
			scrolledIds.length = 0;
			await renderWithMessages([msg1, msg2, msg3]);
			assert.equal(scrolledIds.length, 0, "detached state must not steal scroll on new turn");
			assert.ok(container.querySelector('[data-testid="paper-follow-return"]'), "return button should remain visible");

			// Click 「回到当前精读位置」 -> jumps to p3, hides button, resumes following
			await act(async () => {
				(container.querySelector('[data-testid="paper-follow-return"]') as HTMLButtonElement).click();
				await new Promise((r) => setTimeout(r, 20));
			});
			assert.ok(scrolledIds.includes("p3"), "clicking return should scroll to latest reading position p3");
			assert.equal(
				container.querySelector('[data-paper-paragraph-id="p3"]')?.getAttribute("data-paper-active"),
				"true",
			);
			assert.equal(container.querySelector('[data-testid="paper-follow-return"]'), null);

			await act(async () => {
				root.unmount();
			});
		} finally {
			env.restore();
		}
	});

	it("shows 「返回精读」 floating button on narrow (< 960px) viewports after jumping from 精读 tab via anchor or figure chip", async () => {
		const env = installDom({ innerWidth: 720 });
		try {
			installFetchMock(makeDocPayload({ hasPdf: false }));
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const { MessageResponse } = await import("../components/ai-elements/message.tsx");
			const { ImageCard } = await import("../components/artifacts/image-card.tsx");

			const messages: LhViewMessage[] = [
				{
					id: "m1",
					role: "assistant",
					parts: [
						{
							type: "tool-show_image",
							state: "output-available",
							toolCallId: "img-1d",
							output: {
								path: "images/fig1d.png",
								caption: "Fig. 1d: Accuracy gains.",
								mimeType: "image/png",
								snapshotId: SNAP_1D,
								width: 100,
								height: 100,
							},
						} as LhViewMessage["parts"][number],
						{
							type: "text",
							id: "m1-text",
							text: "详见 [¶1] 的阐述。",
						},
					],
				},
			];

			const container = env.dom.document.getElementById("root")!;
			const root = createRoot(container);

			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="c1"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: "a".repeat(64) + "_standard" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/paper.md" },
						}}
						messages={messages}
					>
						<div data-testid="right-chat">
							<ImageCard part={messages[0]!.parts[0] as never} />
							<MessageResponse>{(messages[0]!.parts[1] as { text: string }).text}</MessageResponse>
						</div>
					</PaperWorkbench>,
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});

			assert.equal(
				container.querySelector('[data-testid="paper-workbench"]')?.getAttribute("data-layout"),
				"narrow",
			);
			const paperTab = container.querySelector('[data-testid="paper-narrow-tabs"] [data-tab="paper"]')!;
			const chatTab = container.querySelector('[data-testid="paper-narrow-tabs"] [data-tab="chat"]')!;
			assert.equal(chatTab.getAttribute("aria-selected"), "true");
			assert.equal(container.querySelector('[data-testid="paper-narrow-return"]'), null);

			// Click inline anchor [¶1] from 精读 tab -> switches to 论文 tab & shows 「返回精读」
			const p1Anchor = container.querySelector('[data-testid="paper-inline-anchor"]') as HTMLButtonElement;
			await act(async () => {
				p1Anchor.click();
				await new Promise((r) => setTimeout(r, 20));
			});
			assert.equal(paperTab.getAttribute("aria-selected"), "true");
			const narrowReturnBtn = container.querySelector('[data-testid="paper-narrow-return"]') as HTMLButtonElement | null;
			assert.ok(narrowReturnBtn, "should show 「返回精读」 floating button");
			assert.ok(narrowReturnBtn.textContent?.includes("返回精读"));

			// Click 「返回精读」 -> returns to 精读 tab and hides button
			await act(async () => {
				narrowReturnBtn.click();
			});
			assert.equal(chatTab.getAttribute("aria-selected"), "true");
			assert.equal(container.querySelector('[data-testid="paper-narrow-return"]'), null);

			// Clicking figure chip on narrow viewport opens floating stage over active 精读 tab without switching tabs
			const figChip = container.querySelector('[data-testid="paper-figure-chip"]') as HTMLButtonElement;
			await act(async () => {
				figChip.click();
			});
			assert.equal(chatTab.getAttribute("aria-selected"), "true");
			assert.equal(paperTab.getAttribute("aria-selected"), "false");
			assert.ok(container.querySelector('[data-testid="paper-figure-stage"]'));

			await act(async () => {
				root.unmount();
			});
		} finally {
			env.restore();
		}
	});

	it("shows 「查看讲解」 on explained paragraphs and reverse-links to the corresponding right-pane turn (and switches to 精读 on narrow)", async () => {
		const env = installDom({ innerWidth: 720 });
		try {
			installFetchMock(makeDocPayload({ hasPdf: false }));
			const { PaperWorkbench } = await import("../components/paper-workbench.tsx");
			const { BilingualExcerptCard } = await import("../components/artifacts/bilingual-excerpt-card.tsx");

			const messages: LhViewMessage[] = [
				{
					id: "turn-1",
					role: "assistant",
					parts: [
						{
							type: "tool-paper_bilingual_excerpt",
							state: "output-available",
							toolCallId: "call-1",
							sourceMessageId: "src-turn-1",
							output: {
								paragraphStart: 1,
								paragraphEnd: 2,
								pageStart: 1,
								pageEnd: 1,
								sectionTitle: "1 Introduction",
								bilingual: true,
								items: [
									{ id: "p1", page: 1, original: "Orig 1", translation: "译文 1" },
									{ id: "p2", page: 1, original: "Orig 2", translation: "译文 2" },
								],
							},
						} as LhViewMessage["parts"][number],
						{
							type: "text",
							id: "src-turn-1-0",
							text: "这里讲解了第 1–2 段的核心思想。",
						},
					],
				},
			];

			const container = env.dom.document.getElementById("root")!;
			const root = createRoot(container);

			await act(async () => {
				root.render(
					<PaperWorkbench
						chatId="c1"
						paperState={{
							source: { kind: "mineru-cache", cacheKey: "a".repeat(64) + "_standard" },
							status: "ready",
							artifacts: { markdownPath: "/tmp/paper.md" },
						}}
						messages={messages}
					>
						<div>
							<div data-message-id="turn-1" data-source-message-id="src-turn-1">
								<BilingualExcerptCard part={messages[0]!.parts[0] as never} />
								<p>这里讲解了第 1–2 段的核心思想。</p>
							</div>
						</div>
					</PaperWorkbench>,
				);
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});

			const viewP1 = container.querySelector('[data-testid="paper-view-explanation-p1"]') as HTMLButtonElement | null;
			const viewP2 = container.querySelector('[data-testid="paper-view-explanation-p2"]') as HTMLButtonElement | null;
			const viewP3 = container.querySelector('[data-testid="paper-view-explanation-p3"]') as HTMLButtonElement | null;
			assert.ok(viewP1 && viewP1.textContent?.includes("查看讲解"), "p1 should have 「查看讲解」 button");
			assert.ok(viewP2 && viewP2.textContent?.includes("查看讲解"), "p2 should have 「查看讲解」 button");
			assert.equal(viewP3, null, "unexplained p3 should not have 「查看讲解」 button");

			// Switch to 论文 tab on narrow viewport, stub scrollIntoView on right-pane turn
			const paperTab = container.querySelector('[data-testid="paper-narrow-tabs"] [data-tab="paper"]') as HTMLButtonElement;
			const chatTab = container.querySelector('[data-testid="paper-narrow-tabs"] [data-tab="chat"]') as HTMLButtonElement;
			await act(async () => {
				paperTab.click();
			});
			assert.equal(paperTab.getAttribute("aria-selected"), "true");

			let rightScrolled = false;
			const turnEl = container.querySelector('[data-message-id="turn-1"]') as HTMLElement;
			(turnEl as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {
				rightScrolled = true;
			};

			await act(async () => {
				viewP2.click();
				await new Promise((r) => setTimeout(r, 20));
			});

			assert.equal(chatTab.getAttribute("aria-selected"), "true", "clicking 「查看讲解」 on narrow should switch back to 精读 tab");
			assert.ok(rightScrolled, "clicking 「查看讲解」 should scroll right pane to turn-1");

			await act(async () => {
				root.unmount();
			});
		} finally {
			env.restore();
		}
	});
});

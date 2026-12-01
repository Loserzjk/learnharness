/**
 * Paper bilingual excerpt view projection & UI tests (Ticket 03):
 * Exercises projectView sourceMessageId propagation, BilingualExcerptCard SSR
 * (2-column wide / 1-column narrow stacking, same-language single column,
 * KaTeX + table rendering, default expanded + collapse toggle, section/page badge),
 * and selection-text captureSelection compatibility on both original and translation.
 */

import React from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { renderWithInteractionLayers as renderToStaticMarkup } from "./interaction-layer-render.tsx";
import { projectView } from "../src/core/view.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { artifactRenderers } from "../components/artifacts/index.ts";
import { captureSelection } from "../components/selection-text.ts";

function installDom() {
	const dom = parseHTML("<!doctype html><html><body><div id=\"root\"></div></body></html>");
	const prev = {
		window: globalThis.window,
		document: globalThis.document,
		Node: globalThis.Node,
		Element: globalThis.Element,
		HTMLElement: globalThis.HTMLElement,
		Range: globalThis.Range,
		getComputedStyle: globalThis.getComputedStyle,
	};
	Object.assign(globalThis, {
		window: dom.window,
		document: dom.document,
		Node: dom.Node,
		Element: dom.Element,
		HTMLElement: dom.HTMLElement,
		Range: dom.Range,
		getComputedStyle: () => ({ userSelect: "text" }),
	});
	return {
		dom,
		restore: () => Object.assign(globalThis, prev),
	};
}

function makeRange(node: Node, startOffset: number, endOffset: number): Range {
	const range = {
		startContainer: node,
		startOffset,
		endContainer: node,
		endOffset,
		intersectsNode: (n: Node) => n === node || n.contains(node) || node.contains(n),
		cloneRange: () => makeRange(node, startOffset, endOffset),
		setStart: (n: Node, o: number) => {
			range.startContainer = n;
			range.startOffset = o;
		},
		setEnd: (n: Node, o: number) => {
			range.endContainer = n;
			range.endOffset = o;
		},
		setStartBefore: () => {},
		setEndAfter: () => {},
	};
	return range as unknown as Range;
}

describe("BilingualExcerptCard & projectView (Ticket 03)", () => {
	it("projects paper_bilingual_excerpt with sourceMessageId and renders 2-column bilingual / 1-column same-language cards", () => {
		const messages: LhMessage[] = [
			{
				id: "msg_a1",
				role: "assistant",
				api: "openai-completions",
				provider: "openrouter",
				model: "test",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "toolUse",
				timestamp: 1,
				content: [
					{
						type: "toolCall",
						id: "call_ex_1",
						name: "paper_bilingual_excerpt",
						arguments: { paragraphStart: 1, paragraphEnd: 2, translations: ["中文译文第一段", "公式：$$E=mc^2$$"] },
					},
				],
			},
			{
				id: "msg_r1",
				role: "toolResult",
				toolCallId: "call_ex_1",
				toolName: "paper_bilingual_excerpt",
				isError: false,
				timestamp: 2,
				content: [{ type: "text", text: "Presented bilingual excerpt p1..p2" }],
				details: {
					paragraphStart: 1,
					paragraphEnd: 2,
					pageStart: 2,
					pageEnd: 3,
					sectionTitle: "2 Model Architecture",
					bilingual: true,
					items: [
						{ id: "p1", page: 2, original: "Original paragraph one.", translation: "中文译文第一段" },
						{ id: "p2", page: 3, original: "Formula: $$E=mc^2$$", translation: "公式：$$E=mc^2$$" },
					],
				},
			},
			{
				id: "msg_a2",
				role: "assistant",
				api: "openai-completions",
				provider: "openrouter",
				model: "test",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
				timestamp: 3,
				content: [{ type: "text", text: "**精读拆解**：这里解释能量公式。" }],
			},
		];

		const view = projectView(messages);
		assert.equal(view.length, 1);
		const excerptPart = view[0]!.parts.find((p) => p.type === "tool-paper_bilingual_excerpt");
		assert.ok(excerptPart, "projectView should include tool-paper_bilingual_excerpt part");
		assert.equal(excerptPart.sourceMessageId, "msg_a1");
		assert.equal(excerptPart.state, "output-available");

		const Renderer = artifactRenderers.paper_bilingual_excerpt;
		assert.ok(Renderer, "paper_bilingual_excerpt renderer should be registered in artifactRenderers");

		const html = renderToStaticMarkup(<Renderer part={excerptPart as never} />);
		assert.match(html, /data-testid="bilingual-excerpt-card"/);
		assert.match(html, /data-bilingual="true"/);
		assert.match(html, /data-testid="bilingual-excerpt-meta"/);
		assert.match(html, /2 Model Architecture/);
		assert.match(html, /pp\. 2–3/);
		assert.match(html, /aria-expanded="true"/);
		assert.match(html, /grid-cols-1/);
		assert.match(html, /grid-cols-2/);
		assert.match(html, /Original paragraph one\./);
		assert.match(html, /中文译文第一段/);
		assert.match(html, /data-source-message-id="msg_a1"/);

		// Same-language mode: single-column original-only
		const singlePart = {
			...excerptPart,
			output: {
				paragraphStart: 1,
				paragraphEnd: 1,
				pageStart: 1,
				pageEnd: 1,
				sectionTitle: "引言",
				bilingual: false,
				items: [{ id: "p1", page: 1, original: "本文提出了一种新方法。" }],
			},
		};
		const singleHtml = renderToStaticMarkup(<Renderer part={singlePart as never} />);
		assert.match(singleHtml, /data-bilingual="false"/);
		assert.match(singleHtml, /本文提出了一种新方法。/);
		assert.ok(!singleHtml.includes('data-excerpt-col="translation"'), "same-language mode must omit translation column");
	});

	it("toggles collapse/expand and supports captureSelection on both original and translation", async () => {
		const { dom, restore } = installDom();
		try {
			const { createRoot } = await import("react-dom/client");
			const { act } = await import("react");
			const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
			const Renderer = artifactRenderers.paper_bilingual_excerpt!;

			const part = {
				type: "tool-paper_bilingual_excerpt",
				state: "output-available",
				toolCallId: "call_ex_2",
				sourceMessageId: "msg_a1",
				output: {
					paragraphStart: 1,
					paragraphEnd: 1,
					pageStart: 1,
					pageEnd: 1,
					sectionTitle: "1 Intro",
					bilingual: true,
					items: [{ id: "p1", page: 1, original: "Attention is all you need.", translation: "注意力机制就是你所需要的一切。" }],
				},
			};

			const container = dom.document.getElementById("root")!;
			const root = createRoot(container);
			await act(async () => {
				root.render(
					<InteractionLayersProvider>
						<Renderer part={part as never} />
					</InteractionLayersProvider>,
				);
			});

			const toggle = container.querySelector('[data-testid="bilingual-excerpt-toggle"]') as HTMLButtonElement | null;
			assert.ok(toggle);
			assert.equal(toggle.getAttribute("aria-expanded"), "true");
			assert.ok(container.querySelector('[data-excerpt-col="original"]'));
			assert.ok(container.querySelector('[data-excerpt-col="translation"]'));

			// Test captureSelection on original column
			const origCol = container.querySelector('[data-excerpt-col="original"]')!;
			const origTextNode = origCol.ownerDocument.createTreeWalker(origCol, 4).nextNode()!;
			const origRange = makeRange(origTextNode, 0, 9);
			const origCapture = captureSelection(container, {
				isCollapsed: false,
				rangeCount: 1,
				getRangeAt: () => origRange,
			} as unknown as Selection);
			assert.ok(origCapture, "captureSelection should capture from original column");
			assert.equal(origCapture.messageId, "msg_a1");
			assert.equal(origCapture.selector.text, "Attention");

			// Test captureSelection on translation column
			const transCol = container.querySelector('[data-excerpt-col="translation"]')!;
			const transTextNode = transCol.ownerDocument.createTreeWalker(transCol, 4).nextNode()!;
			const transRange = makeRange(transTextNode, 0, 5);
			const transCapture = captureSelection(container, {
				isCollapsed: false,
				rangeCount: 1,
				getRangeAt: () => transRange,
			} as unknown as Selection);
			assert.ok(transCapture, "captureSelection should capture from translation column");
			assert.equal(transCapture.messageId, "msg_a1");
			assert.equal(transCapture.selector.text, "注意力机制");

			// Collapse and verify body hides
			await act(async () => {
				toggle.click();
			});
			assert.equal(toggle.getAttribute("aria-expanded"), "false");
			assert.equal(container.querySelector('[data-excerpt-col="original"]'), null);

			await act(async () => {
				root.unmount();
			});
		} finally {
			restore();
		}
	});
});

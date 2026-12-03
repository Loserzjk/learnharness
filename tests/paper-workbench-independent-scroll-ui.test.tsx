import React, { act } from "react";
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { createRoot } from "react-dom/client";
import { PaperWorkbench } from "../components/paper-workbench.tsx";
import { installPaperWorkbenchDom } from "./helpers/paper-workbench-dom.ts";

const paragraph = {
	index: 1, id: "p1", page: 1, sectionId: "s1", sectionTitle: "Introduction",
	text: "Neural networks learn hierarchical representations.", images: [],
};
const document = {
	title: "Independent readers", pageCount: 1, hasPdf: true, bilingual: false,
	sections: [{ id: "s1", title: "Introduction", depth: 1, pageStart: 1, pageEnd: 1, paragraphStart: 1, paragraphEnd: 1, images: [] }],
	paragraphs: [paragraph], figures: [], translations: {},
};

async function mountReaders(t: TestContext, legacySyncPreference?: string) {
	const env = installPaperWorkbenchDom({ document, outerWidth: 1280 });
	if (legacySyncPreference !== undefined) env.storage.set("lh-paper-dual-scroll-sync", legacySyncPreference);
	const element = env.dom.document.getElementById("root")!;
	const root = createRoot(element);
	const movements: Array<{ reader: "markdown" | "pdf"; text: string }> = [];
	env.dom.HTMLElement.prototype.scrollIntoView = function () {
		movements.push({
			reader: this.hasAttribute("data-paper-paragraph-id") ? "markdown" : "pdf",
			text: this.textContent ?? "",
		});
	};
	t.after(async () => {
		await act(async () => root.unmount());
		env.restore();
	});
	await act(async () => {
		root.render(<PaperWorkbench chatId="independent-readers" paperState={{
			source: { kind: "mineru-cache", cacheKey: `${"a".repeat(64)}_standard`, label: "paper.pdf" },
			status: "ready", artifacts: { markdownPath: "/tmp/markdown.md", pdfPath: "/tmp/original.pdf" },
		}} messages={[]} pdfLoader={() => ({
			pageCount: 1, getPageSize: () => ({ width: 600, height: 800 }),
			renderPage: (_, { textLayer }) => {
				const span = textLayer.ownerDocument.createElement("span");
				span.textContent = paragraph.text;
				textLayer.replaceChildren(span);
			},
		})}><div /></PaperWorkbench>);
	});
	await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
	await act(async () => { (element.querySelector('[data-testid="paper-view-dual"]') as HTMLElement).click(); });
	await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
	const markdown = element.querySelector('[data-testid="paper-structured-reader"]') as HTMLElement;
	const pdf = element.querySelector('[data-testid="paper-pdf-reader"]') as HTMLElement;
	for (const node of [markdown, pdf, element.querySelector('[data-paper-paragraph-id="p1"]'), element.querySelector('[data-testid="paper-pdf-page"]')]) {
		(node as HTMLElement).getBoundingClientRect = () => ({ top: 100, bottom: 700, left: 0, right: 400, width: 400, height: 600, x: 0, y: 100, toJSON: () => ({}) });
	}
	movements.length = 0;
	return { env, element, markdown, pdf, movements };
}

for (const preference of [undefined, "true", "false"]) {
	it(`keeps both readers independent with legacy sync preference ${preference ?? "unset"}`, async t => {
		const { env, element, markdown, pdf, movements } = await mountReaders(t, preference);
		for (const scroller of [markdown, pdf]) {
			for (const input of ["wheel", "touchmove", "pointerdown", "keydown"]) {
				await act(async () => {
					const event = new env.dom.window.Event(input, { bubbles: true });
					if (input === "keydown") Object.assign(event, { key: "PageDown" });
					scroller.dispatchEvent(event);
					scroller.dispatchEvent(new env.dom.window.Event("scroll"));
				});
				await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
				assert.deepEqual([...movements], [], `${scroller === markdown ? "Markdown" : "PDF"} ${input} must not navigate the other reader`);
			}
		}
		assert.equal(element.querySelector('[data-testid="paper-dual-scroll-sync-toggle"]'), null);
		await act(async () => { (element.querySelector('[data-testid="paper-view-structured"]') as HTMLElement).click(); });
		await act(async () => { (element.querySelector('[data-testid="paper-view-dual"]') as HTMLElement).click(); });
		await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
		movements.length = 0;
		await act(async () => {
			for (const id of ["paper-structured-reader", "paper-pdf-reader"]) {
				const scroller = element.querySelector(`[data-testid="${id}"]`)!;
				scroller.dispatchEvent(new env.dom.window.Event("wheel"));
				scroller.dispatchEvent(new env.dom.window.Event("scroll"));
			}
		});
		await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
		assert.deepEqual([...movements], [], "switching views must not restore automatic synchronization");
	});
}

it("locates PDF only on explicit Markdown clicks and ignores selection and delayed scroll feedback", async t => {
	const { env, element, markdown, pdf, movements } = await mountReaders(t);
	const body = element.querySelector('[data-paper-original-id="p1"]') as HTMLElement;
	Object.assign(env.dom.window, { getSelection: () => ({ isCollapsed: false, toString: () => "selected text" }) });
	await act(async () => body.click());
	assert.deepEqual([...movements], [], "selecting text must not locate PDF");
	Object.assign(env.dom.window, { getSelection: () => null });
	for (const target of [body, element.querySelector('[data-testid="paper-paragraph-pdf-jump-p1"]') as HTMLElement]) {
		await act(async () => target.click());
		await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
		assert.ok(movements.some(move => move.reader === "pdf" && move.text === paragraph.text));
		assert.ok(movements.every(move => move.reader === "pdf"), "locating PDF must not move Markdown");
		assert.equal(element.querySelector('[data-testid="paper-pdf-text-layer"] span')?.getAttribute("data-paper-pdf-highlight"), "true");
		movements.length = 0;
		await act(async () => {
			for (const scroller of [markdown, pdf]) {
				scroller.dispatchEvent(new env.dom.window.Event("wheel"));
				scroller.dispatchEvent(new env.dom.window.Event("scroll"));
			}
			await new Promise(resolve => setTimeout(resolve, 400));
			pdf.dispatchEvent(new env.dom.window.Event("scroll"));
		});
		assert.deepEqual([...movements], [], "explicit location must not enable immediate or delayed scroll synchronization");
	}
});

import React, { act } from "react";
import assert from "node:assert/strict";
import { it } from "node:test";
import { installPaperWorkbenchDom } from "./helpers/paper-workbench-dom.ts";

it("lets the reader drag in both axes, cancels cleanly, and suppresses locate clicks in pan mode", async () => {
	const env = installPaperWorkbenchDom({ document: {}, surfaceGeometry: true });
	const { createRoot } = await import("react-dom/client");
	const { PaperPdfReader } = await import("../components/paper-pdf-reader.tsx");
	const rootEl = env.dom.document.getElementById("root")!;
	const root = createRoot(rootEl);
	let located = 0;
	try {
		await act(async () => root.render(<PaperPdfReader pdfUrl="/fixture.pdf"
			pdfLoader={() => ({ pageCount: 1, getPageSize: () => ({ width: 600, height: 800 }), renderPage: () => {} })}
			paragraphs={[{ id: "p1", index: 1, page: 1, text: "Paragraph", regions: [{ page: 1, bbox: [0, 0, 1, 1], blockType: "paragraph", blockIndex: 0 }] }]}
			reverseLocateMode="direct" onReverseLocateParagraph={() => located++} />));
		const toggle = rootEl.querySelector('[data-testid="paper-pdf-pan"]') as HTMLButtonElement;
		assert.ok(toggle, "PDF must expose an explicit drag tool");
		const scroller = rootEl.querySelector('[data-testid="paper-pdf-reader"]') as HTMLElement;
		let capture: number | null = null;
		scroller.setPointerCapture = id => { capture = id; };
		scroller.hasPointerCapture = id => capture === id;
		scroller.releasePointerCapture = () => { capture = null; };
		const pointer = (type: string, x: number, y: number) => {
			const event = new env.dom.window.Event(type, { bubbles: true, cancelable: true });
			Object.assign(event, { pointerId: 1, button: 0, clientX: x, clientY: y });
			scroller.dispatchEvent(event);
		};
		scroller.scrollLeft = 100; scroller.scrollTop = 200;
		await act(async () => pointer("pointerdown", 100, 100));
		assert.equal(capture, null, "selection mode must remain available");
		await act(async () => toggle.click());
		assert.equal(toggle.getAttribute("aria-pressed"), "true");
		await act(async () => pointer("pointerdown", 100, 100));
		await act(async () => pointer("pointermove", 60, 40));
		assert.equal(scroller.scrollLeft, 140);
		assert.equal(scroller.scrollTop, 260);
		assert.equal(capture, 1);
		await act(async () => pointer("pointercancel", 60, 40));
		assert.equal(capture, null);
		await act(async () => pointer("pointermove", 0, 0));
		assert.equal(scroller.scrollTop, 260, "cancel must stop dragging");
		const surface = rootEl.querySelector('[data-testid="paper-pdf-surface"]') as HTMLElement;
		await act(async () => {
			const click = new env.dom.window.Event("click", { bubbles: true, cancelable: true });
			Object.assign(click, { clientX: 100, clientY: 100 });
			surface.dispatchEvent(click);
		});
		assert.equal(located, 0, "drag mode must not reverse-locate on release");
		await act(async () => toggle.click());
		assert.equal(toggle.getAttribute("aria-pressed"), "false");
	} finally {
		await act(async () => root.unmount());
		env.restore();
	}
});

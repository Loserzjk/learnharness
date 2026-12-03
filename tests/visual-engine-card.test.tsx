import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { VisualCard, VisualOutputCard } from "../components/artifacts/visual-card.tsx";
import { SessionMermaidContext } from "../components/session-overlay.tsx";
import { applyVisualThemeToSvg } from "../components/visual-engine/theme-tokens.ts";
import type { EChartsVisualSpec } from "../src/core/index.ts";

const ELK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180"><rect x="0" y="0" width="320" height="180" fill="var(--lh-bg, #ffffff)" /></svg>`;

describe("Visual Engine — frontend card, theme sync & PNG export", () => {
	it("injects light and dark semantic theme tokens into theme-aware SVGs", () => {
		const light = applyVisualThemeToSvg(ELK_SVG, "light");
		const dark = applyVisualThemeToSvg(ELK_SVG, "dark");
		assert.match(light, /--lh-bg:\s*#/);
		assert.match(dark, /--lh-bg:\s*#/);
		assert.notEqual(light, dark, "light and dark themed SVGs carry distinct palette tokens");
	});

	it("renders SVG and PNG download buttons on VisualOutputCard and omits legacy invert for theme-aware figures", () => {
		const html = renderToStaticMarkup(
			<VisualOutputCard
				output={{
					svg: ELK_SVG,
					renderMeta: { engine: "elk", themeAware: true, width: 320, height: 180 },
				}}
			/>,
		);
		assert.match(html, /data-testid="visual-download"/);
		assert.match(html, /data-testid="visual-download-png"/);
		assert.doesNotMatch(html, /Invert figure brightness/, "theme-aware figures sync natively instead of using invert filter");
	});

	it("preserves legacy invert toggle and applies persisted initialInverted for inline historical visual parts", () => {
		const html = renderToStaticMarkup(
			<VisualCard
				part={{
					type: "tool-visual",
					state: "output-available",
					toolCallId: "vis1",
					sourceMessageId: "tr_vis_1",
					output: {
						svg: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="80"></svg>',
						ui: { inverted: true },
					},
				}}
			/>,
		);
		assert.match(html, /Invert figure brightness/);
		assert.match(html, /invert\(1\) hue-rotate\(180deg\)/);
		assert.match(html, /data-testid="visual-download"/);
		assert.match(html, /data-testid="visual-download-png"/);
	});

	it("renders ECharts teaching visuals with interactive container, download buttons, and fullscreen hook", async () => {
		const echartsSpec: EChartsVisualSpec = {
			kind: "echarts",
			title: "Accuracy",
			xAxis: { type: "category", data: ["A", "B"] },
			yAxis: { type: "value" },
			series: [{ name: "Score", type: "bar", data: [80, 92] }],
		};

		const html = renderToStaticMarkup(
			<VisualOutputCard
				output={{
					svg: ELK_SVG,
					spec: echartsSpec,
					renderMeta: { engine: "echarts", themeAware: true, width: 640, height: 380 },
				}}
			/>,
		);
		assert.match(html, /data-testid="visual-echarts"/);
		assert.match(html, /data-testid="visual-download"/);
		assert.match(html, /data-testid="visual-download-png"/);
		assert.doesNotMatch(html, /Invert figure brightness/);

		const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
		const prevWin = globalThis.window;
		const prevDoc = globalThis.document;
		(globalThis as Record<string, unknown>).window = dom.window;
		(globalThis as Record<string, unknown>).document = dom.document;
		(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

		let openedSpec: EChartsVisualSpec | undefined;
		const rootEl = dom.document.getElementById("root")!;
		const root = createRoot(rootEl);
		try {
			await act(async () => {
				root.render(
					<SessionMermaidContext.Provider
						value={{
							openMermaid: () => {},
							openFigure: (_svg, _inv, spec) => {
								openedSpec = spec;
							},
						}}
					>
						<VisualOutputCard
							output={{
								svg: ELK_SVG,
								spec: echartsSpec,
								renderMeta: { engine: "echarts", themeAware: true, width: 640, height: 380 },
							}}
						/>
					</SessionMermaidContext.Provider>,
				);
			});

			const openBtn = rootEl.querySelector('[data-testid="visual-open"]') as HTMLButtonElement | null;
			assert.ok(openBtn, "fullscreen button should render when SessionMermaidContext is present");
			await act(async () => {
				openBtn.click();
			});
			assert.deepEqual(openedSpec, echartsSpec);
		} finally {
			await act(async () => {
				root.unmount();
			});
			(globalThis as Record<string, unknown>).window = prevWin;
			(globalThis as Record<string, unknown>).document = prevDoc;
		}
	});
});

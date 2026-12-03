import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	getOfflineKitManifest,
	listOfflineKits,
	resolveOfflineKitBundle,
} from "../src/visual-engine/index.ts";
import { assembleDemoDocument } from "../src/core/index.ts";

describe("Visual Engine — offline kit manifest & bundles", () => {
	it("registers elk, mermaid, echarts, katex, math-plot, and lh-visual-kit in the offline kit manifest", () => {
		const kits = listOfflineKits();
		const ids = kits.map((k) => k.id);
		assert.ok(ids.includes("elk"));
		assert.ok(ids.includes("mermaid"));
		assert.ok(ids.includes("echarts"));
		assert.ok(ids.includes("katex"));
		assert.ok(ids.includes("math-plot"));
		assert.ok(ids.includes("lh-visual-kit"));

		for (const id of ["elk", "mermaid", "echarts", "katex", "math-plot", "lh-visual-kit"] as const) {
			const meta = getOfflineKitManifest(id);
			assert.ok(meta, `manifest missing for ${id}`);
			assert.equal(meta.offlineOnly, true);
		}
	});

	it("loads local echarts, mermaid, katex (with inlined woff2 fonts), and lh-visual-kit with zero external URLs", () => {
		const echartsBundle = resolveOfflineKitBundle("echarts");
		assert.ok(echartsBundle.js.length > 50_000, "echarts.min.js should be loaded from local node_modules");
		assert.doesNotMatch(echartsBundle.js, /https?:\/\/cdn\./i);

		const mermaidBundle = resolveOfflineKitBundle("mermaid");
		assert.ok(mermaidBundle.js.length > 50_000, "mermaid.min.js should be loaded from local node_modules");
		assert.doesNotMatch(mermaidBundle.js, /https?:\/\/cdn\./i);

		const katexBundle = resolveOfflineKitBundle("katex");
		assert.ok(katexBundle.js.length > 50_000, "katex.min.js should be loaded from local node_modules");
		assert.ok(katexBundle.css && katexBundle.css.length > 10_000, "katex.min.css should be loaded locally");
		assert.match(katexBundle.css, /data:font\/woff2;base64,/, "katex font URLs should be inlined as local data URIs for offline use");
		assert.doesNotMatch(katexBundle.css, /url\(["']?fonts\//, "no relative unresolved font paths should remain");
		assert.doesNotMatch(katexBundle.css, /https?:\/\//i, "katex CSS must contain zero external network URLs");

		const lhKit = resolveOfflineKitBundle("lh-visual-kit");
		assert.ok(lhKit.css && lhKit.css.includes("--lh-bg"), "lh-visual-kit CSS should define semantic theme variables");
		assert.ok(lhKit.css.includes(".lh-shell"), "lh-visual-kit CSS should define responsive container classes");
		assert.ok(lhKit.js.includes("LHVisualKit"), "lh-visual-kit JS should expose LHVisualKit");
		for (const api of ["slider", "toggle", "stepper", "playPause", "legend", "canvas", "svg", "coords", "theme", "onTheme", "ready"]) {
			assert.ok(lhKit.js.includes(api), `lh-visual-kit JS should provide ${api}`);
		}
		assert.doesNotMatch(lhKit.js.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, ""), /https?:\/\//i);
		assert.doesNotMatch(lhKit.css, /https?:\/\//i);

		const mathPlotKit = resolveOfflineKitBundle("math-plot");
		assert.ok(mathPlotKit.js.length > 500, "math-plot JS should provide standalone coordinate & plotting helpers");
		assert.ok(mathPlotKit.js.includes("LHMathPlot"), "math-plot JS should expose window.LHMathPlot");
		for (const api of ["coords", "setupHiDPICanvas", "drawGrid", "drawAxes", "drawCurve", "drawParametric", "drawTangent", "drawVector", "drawPoint", "shadeArea"]) {
			assert.ok(mathPlotKit.js.includes(api), `math-plot JS should provide ${api}`);
		}
		assert.doesNotMatch(mathPlotKit.js, /https?:\/\//i, "math-plot JS must contain zero external network URLs");

		const assembled = assembleDemoDocument({
			html: "<!doctype html><html><head></head><body><canvas id='c'></canvas></body></html>",
			kits: ["math-plot"],
		});
		assert.match(assembled, /data-lh-kit="math-plot"/);
		assert.match(assembled, /LHMathPlot/);
	});
});

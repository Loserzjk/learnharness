import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	getOfflineKitManifest,
	listOfflineKits,
	resolveOfflineKitBundle,
} from "../src/visual-engine/index.ts";

describe("Visual Engine — offline echarts & katex kit integration", () => {
	it("registers elk, echarts, katex, and math-plot in the offline kit manifest", () => {
		const kits = listOfflineKits();
		const ids = kits.map((k) => k.id);
		assert.ok(ids.includes("elk"));
		assert.ok(ids.includes("echarts"));
		assert.ok(ids.includes("katex"));
		assert.ok(ids.includes("math-plot"));

		const echartsMeta = getOfflineKitManifest("echarts");
		assert.ok(echartsMeta);
		assert.equal(echartsMeta.offlineOnly, true);

		const katexMeta = getOfflineKitManifest("katex");
		assert.ok(katexMeta);
		assert.equal(katexMeta.offlineOnly, true);
	});

	it("loads local echarts script and katex script + CSS with inlined local fonts and zero external URLs", () => {
		const echartsBundle = resolveOfflineKitBundle("echarts");
		assert.ok(echartsBundle.js.length > 50_000, "echarts.min.js should be loaded from local node_modules");
		assert.doesNotMatch(echartsBundle.js, /https?:\/\/cdn\./i);

		const katexBundle = resolveOfflineKitBundle("katex");
		assert.ok(katexBundle.js.length > 50_000, "katex.min.js should be loaded from local node_modules");
		assert.ok(katexBundle.css && katexBundle.css.length > 10_000, "katex.min.css should be loaded locally");
		assert.match(katexBundle.css, /data:font\/woff2;base64,/, "katex font URLs should be inlined as local data URIs for offline use");
		assert.doesNotMatch(katexBundle.css, /url\(["']?fonts\//, "no relative unresolved font paths should remain");
		assert.doesNotMatch(katexBundle.css, /https?:\/\//i, "katex CSS must contain zero external network URLs");
	});
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	assembleDemoDocument,
	OFFLINE_SANDBOX_CSP,
	resolveVisualThemePalette,
	type DemoResult,
} from "../src/core/index.ts";

describe("Visual Engine — on-demand inline demo assembler", () => {
	it("injects strict offline CSP and bridge for legacy HTML without bundling any undeclared kits", () => {
		const legacy: DemoResult = {
			title: "Legacy Demo",
			html: "<!doctype html><html><head><title>Legacy</title></head><body><div>Hello</div></body></html>",
			tested: true,
		};
		const doc = assembleDemoDocument({ html: legacy.html, kits: legacy.kits });
		assert.ok(doc.includes(OFFLINE_SANDBOX_CSP), "strict offline CSP meta tag should be injected");
		assert.match(doc, /connect-src 'none'/);
		assert.match(doc, /demo-resize/);
		assert.match(doc, /demo-error/);
		assert.match(doc, /demo-theme/);
		assert.doesNotMatch(doc, /data-lh-kit="lh-visual-kit"/);
		assert.doesNotMatch(doc, /data-lh-kit="echarts"/);
	});

	it("injects ONLY declared kits and escapes </script> inside kit bundles", () => {
		const doc = assembleDemoDocument({
			html: "<!doctype html><html><head></head><body><div id='app'></div></body></html>",
			kits: ["lh-visual-kit", "echarts"],
			kitBundles: {
				echarts: { js: "window.echarts={version:'test'};/*</script>*/" },
				elk: { js: "window.ELK_SHOULD_NOT_APPEAR=true;" },
				mermaid: { js: "window.MERMAID_SHOULD_NOT_APPEAR=true;" },
			},
		});

		assert.match(doc, /data-lh-kit="lh-visual-kit"/);
		assert.match(doc, /data-lh-kit="echarts"/);
		assert.match(doc, /LHVisualKit/);
		assert.match(doc, /window\.echarts=\{version:'test'\}/);
		assert.doesNotMatch(doc, /\/\*<\/script>\*\//, "raw </script> inside kit JS must be escaped");
		assert.ok(doc.includes("<\\/script>"), "escaped <\\/script> should be present");
		assert.doesNotMatch(doc, /ELK_SHOULD_NOT_APPEAR/, "undeclared elk kit must not be injected");
		assert.doesNotMatch(doc, /MERMAID_SHOULD_NOT_APPEAR/, "undeclared mermaid kit must not be injected");
	});

	it("injects initial light/dark semantic theme variables and theme-sync listener", () => {
		const darkPalette = resolveVisualThemePalette("dark");
		const doc = assembleDemoDocument({
			html: "<div>Stage</div>",
			kits: ["lh-visual-kit"],
			initialTheme: { mode: "dark", palette: darkPalette },
		});
		assert.match(doc, /dataset\.lhTheme="dark"/);
		assert.ok(doc.includes(`--lh-bg:${darkPalette.bg}`), "dark background token should be injected");
		assert.match(doc, /lh:themechange/, "bridge should dispatch lh:themechange on host theme updates");
	});
});

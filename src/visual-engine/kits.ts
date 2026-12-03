import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

export type VisualKitId = "elk" | "echarts" | "katex" | "math-plot";

export interface OfflineKitManifest {
	id: VisualKitId;
	name: string;
	description: string;
	offlineOnly: true;
}

export interface OfflineKitBundle {
	id: VisualKitId;
	js: string;
	css?: string;
}

const KIT_MANIFESTS: Record<VisualKitId, OfflineKitManifest> = {
	elk: {
		id: "elk",
		name: "ELK.js",
		description: "Deterministic layered architecture and flowchart layout engine.",
		offlineOnly: true,
	},
	echarts: {
		id: "echarts",
		name: "Apache ECharts",
		description: "Statistical and scientific data charts with interactive hover tooltips.",
		offlineOnly: true,
	},
	katex: {
		id: "katex",
		name: "KaTeX",
		description: "Offline LaTeX math typesetting with local fonts and styles.",
		offlineOnly: true,
	},
	"math-plot": {
		id: "math-plot",
		name: "LH Math Plot",
		description: "Deterministic coordinate system, function curves, tangents, vectors, and shaded area SVG primitives.",
		offlineOnly: true,
	},
};

const require = createRequire(import.meta.url);
const bundleCache = new Map<VisualKitId, OfflineKitBundle>();

function resolvePackageFile(specifier: string): string {
	return require.resolve(specifier);
}

function buildInlineKatexCss(katexCssPath: string): string {
	const raw = fs.readFileSync(katexCssPath, "utf8");
	const distDir = path.dirname(katexCssPath);
	// Replace local font URLs with inline base64 woff2 data URIs and drop redundant woff/ttf fallbacks
	// so offline documents have zero relative or external font requests.
	const strippedFallbacks = raw.replace(
		/,url\(fonts\/[^)]+\.(?:woff|ttf)\) format\("(?:woff|truetype)"\)/g,
		"",
	);
	return strippedFallbacks.replace(/url\(["']?fonts\/([^)"']+\.woff2)["']?\)/g, (_match, fontFile: string) => {
		const fontPath = path.join(distDir, "fonts", fontFile);
		const b64 = fs.readFileSync(fontPath).toString("base64");
		return `url(data:font/woff2;base64,${b64})`;
	});
}

export function listOfflineKits(): OfflineKitManifest[] {
	return Object.values(KIT_MANIFESTS);
}

export function getOfflineKitManifest(id: VisualKitId): OfflineKitManifest | undefined {
	return KIT_MANIFESTS[id];
}

export function resolveOfflineKitBundle(id: VisualKitId): OfflineKitBundle {
	const cached = bundleCache.get(id);
	if (cached) return cached;

	let bundle: OfflineKitBundle;
	if (id === "echarts") {
		const js = fs.readFileSync(resolvePackageFile("echarts/dist/echarts.min.js"), "utf8");
		bundle = { id, js };
	} else if (id === "katex") {
		const js = fs.readFileSync(resolvePackageFile("katex/dist/katex.min.js"), "utf8");
		const css = buildInlineKatexCss(resolvePackageFile("katex/dist/katex.min.css"));
		bundle = { id, js, css };
	} else if (id === "elk") {
		const js = fs.readFileSync(resolvePackageFile("elkjs/lib/elk.bundled.js"), "utf8");
		bundle = { id, js };
	} else {
		bundle = { id: "math-plot", js: "" };
	}

	bundleCache.set(id, bundle);
	return bundle;
}

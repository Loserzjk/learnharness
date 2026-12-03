import ELKImport from "elkjs/lib/elk.bundled.js";
import type { ElkVisualEdge, ElkVisualNode, ElkVisualSpec, VisualNodeTone } from "../core/contracts/jobs.ts";

// elkjs CJS/ESM interop: default export is either the constructor or { default: constructor }.
type ElkConstructor = new () => { layout: (graph: ElkGraphInput) => Promise<ElkGraphLayout> };
const ELK: ElkConstructor =
	typeof ELKImport === "function"
		? (ELKImport as unknown as ElkConstructor)
		: ((ELKImport as unknown as { default: ElkConstructor }).default);

interface ElkGraphInput {
	id: string;
	layoutOptions?: Record<string, string>;
	children?: ElkNodeInput[];
	edges?: ElkEdgeInput[];
}

interface ElkNodeInput {
	id: string;
	width: number;
	height: number;
	layoutOptions?: Record<string, string>;
	labels?: Array<{ text: string; width: number; height: number }>;
	children?: ElkNodeInput[];
}

interface ElkEdgeInput {
	id: string;
	sources: string[];
	targets: string[];
	labels?: Array<{ text: string; width: number; height: number }>;
}

interface ElkPoint {
	x: number;
	y: number;
}

interface ElkEdgeSection {
	startPoint: ElkPoint;
	bendPoints?: ElkPoint[];
	endPoint: ElkPoint;
}

interface ElkEdgeLayout {
	id: string;
	sections?: ElkEdgeSection[];
	labels?: Array<{ text?: string; x?: number; y?: number; width?: number; height?: number }>;
}

interface ElkNodeLayout {
	id: string;
	x?: number;
	y?: number;
	width?: number;
	height?: number;
	children?: ElkNodeLayout[];
	edges?: ElkEdgeLayout[];
}

interface ElkGraphLayout {
	id: string;
	width?: number;
	height?: number;
	children?: ElkNodeLayout[];
	edges?: ElkEdgeLayout[];
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function estimateTextWidth(text: string, charPx: number): number {
	let width = 0;
	for (const ch of text) {
		const code = ch.codePointAt(0) ?? 0;
		// Wide CJK / fullwidth characters take ~1.7x ASCII width.
		width += code > 0x2e7f ? charPx * 1.65 : charPx;
	}
	return Math.ceil(width);
}

function wrapLines(text: string, maxCharsPerLine = 26): string[] {
	const trimmed = text.trim();
	if (!trimmed) return [];
	const words = trimmed.split(/\s+/);
	if (words.length === 1 && trimmed.length <= maxCharsPerLine) return [trimmed];

	const lines: string[] = [];
	let current = "";
	for (const word of words) {
		if (!current) {
			current = word;
		} else if (current.length + 1 + word.length <= maxCharsPerLine) {
			current += ` ${word}`;
		} else {
			lines.push(current);
			current = word;
		}
	}
	if (current) lines.push(current);
	return lines;
}

function measureNode(node: ElkVisualNode): { width: number; height: number; labelLines: string[]; sublabelLines: string[] } {
	const labelLines = wrapLines(node.label, 28);
	const sublabelLines = node.sublabel ? wrapLines(node.sublabel, 34) : [];
	const maxLabelW = Math.max(0, ...labelLines.map((l) => estimateTextWidth(l, 8.2)));
	const maxSubW = Math.max(0, ...sublabelLines.map((l) => estimateTextWidth(l, 7.0)));
	const contentW = Math.max(maxLabelW, maxSubW);
	const width = node.width ?? Math.max(128, Math.min(340, contentW + 36));
	const lineCount = labelLines.length * 18 + (sublabelLines.length > 0 ? sublabelLines.length * 15 + 4 : 0);
	const height = node.height ?? Math.max(48, lineCount + 24);
	return { width, height, labelLines, sublabelLines };
}

function toElkNode(
	node: ElkVisualNode,
	nodeMeta: Map<string, { node: ElkVisualNode; labelLines: string[]; sublabelLines: string[] }>,
): ElkNodeInput {
	const measured = measureNode(node);
	nodeMeta.set(node.id, { node, labelLines: measured.labelLines, sublabelLines: measured.sublabelLines });
	const hasChildren = Array.isArray(node.children) && node.children.length > 0;
	return {
		id: node.id,
		width: measured.width,
		height: measured.height,
		...(hasChildren
			? {
					layoutOptions: {
						"elk.padding": "[top=42,left=20,bottom=20,right=20]",
						"elk.spacing.nodeNode": "28",
					},
					children: node.children!.map((child) => toElkNode(child, nodeMeta)),
				}
			: {}),
	};
}

function toneColors(tone: VisualNodeTone | undefined): { fill: string; stroke: string; text: string } {
	switch (tone) {
		case "accent":
			return {
				fill: "var(--lh-accent-soft, #eff6ff)",
				stroke: "var(--lh-accent, #2563eb)",
				text: "var(--lh-fg, #0f172a)",
			};
		case "muted":
			return {
				fill: "var(--lh-muted-soft, #f1f5f9)",
				stroke: "var(--lh-border, #cbd5e1)",
				text: "var(--lh-muted, #475569)",
			};
		case "success":
			return {
				fill: "var(--lh-success-soft, #ecfdf5)",
				stroke: "var(--lh-success, #16a34a)",
				text: "var(--lh-fg, #0f172a)",
			};
		case "warn":
			return {
				fill: "var(--lh-warn-soft, #fffbeb)",
				stroke: "var(--lh-warn, #d97706)",
				text: "var(--lh-fg, #0f172a)",
			};
		case "neutral":
		default:
			return {
				fill: "var(--lh-surface, #f8fafc)",
				stroke: "var(--lh-border, #94a3b8)",
				text: "var(--lh-fg, #0f172a)",
			};
	}
}

export async function compileElkToSvg(spec: ElkVisualSpec): Promise<{ svg: string; width: number; height: number }> {
	const nodeMeta = new Map<string, { node: ElkVisualNode; labelLines: string[]; sublabelLines: string[] }>();
	const edgeMeta = new Map<string, ElkVisualEdge>();

	const edges: ElkEdgeInput[] = (spec.edges ?? []).map((edge, idx) => {
		const id = edge.id ?? `e_${idx}`;
		edgeMeta.set(id, edge);
		const labelText = edge.label?.trim();
		return {
			id,
			sources: [edge.from],
			targets: [edge.to],
			...(labelText
				? {
						labels: [
							{
								text: labelText,
								width: Math.max(36, estimateTextWidth(labelText, 7.2) + 14),
								height: 20,
							},
						],
					}
				: {}),
		};
	});

	const graph: ElkGraphInput = {
		id: "root",
		layoutOptions: {
			"elk.algorithm": "layered",
			"elk.direction": spec.direction ?? "DOWN",
			"elk.edgeRouting": "ORTHOGONAL",
			"elk.spacing.nodeNode": "36",
			"elk.layered.spacing.nodeNodeBetweenLayers": "52",
			"elk.layered.spacing.edgeNodeBetweenLayers": "24",
			"elk.padding": "[top=24,left=24,bottom=24,right=24]",
		},
		children: spec.nodes.map((node) => toElkNode(node, nodeMeta)),
		edges,
	};

	const elk = new ELK();
	const layout = await elk.layout(graph);

	const titleOffset = spec.title?.trim() ? 38 : 0;
	const graphWidth = Math.max(240, Math.ceil(layout.width ?? 400));
	const graphHeight = Math.max(120, Math.ceil(layout.height ?? 240));
	const totalWidth = graphWidth;
	const totalHeight = graphHeight + titleOffset;

	const nodeParts: string[] = [];
	const edgeParts: string[] = [];

	function renderNode(n: ElkNodeLayout, offsetX: number, offsetY: number): void {
		const meta = nodeMeta.get(n.id);
		const x = Math.round((n.x ?? 0) + offsetX);
		const y = Math.round((n.y ?? 0) + offsetY);
		const w = Math.round(n.width ?? 120);
		const h = Math.round(n.height ?? 48);
		const hasChildren = Array.isArray(n.children) && n.children.length > 0;
		const colors = toneColors(meta?.node.tone);

		nodeParts.push(
			`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" ry="10" fill="${colors.fill}" stroke="${colors.stroke}" stroke-width="1.5"${hasChildren ? ' fill-opacity="0.55"' : ""} />`,
		);

		if (meta) {
			const { labelLines, sublabelLines } = meta;
			const cx = x + w / 2;
			if (hasChildren) {
				let ty = y + 22;
				for (const line of labelLines) {
					nodeParts.push(
						`<text x="${cx}" y="${ty}" text-anchor="middle" font-size="13" font-weight="600" fill="${colors.text}">${escapeXml(line)}</text>`,
					);
					ty += 16;
				}
			} else {
				const totalTextH = labelLines.length * 17 + (sublabelLines.length > 0 ? sublabelLines.length * 14 + 3 : 0);
				let ty = y + (h - totalTextH) / 2 + 13;
				for (const line of labelLines) {
					nodeParts.push(
						`<text x="${cx}" y="${ty}" text-anchor="middle" font-size="13.5" font-weight="600" fill="${colors.text}">${escapeXml(line)}</text>`,
					);
					ty += 17;
				}
				if (sublabelLines.length > 0) {
					ty += 3;
					for (const sub of sublabelLines) {
						nodeParts.push(
							`<text x="${cx}" y="${ty}" text-anchor="middle" font-size="11.5" fill="var(--lh-muted, #64748b)">${escapeXml(sub)}</text>`,
						);
						ty += 14;
					}
				}
			}
		}

		for (const child of n.children ?? []) {
			renderNode(child, x, y);
		}
		for (const edge of n.edges ?? []) {
			renderEdge(edge, x, y);
		}
	}

	function renderEdge(e: ElkEdgeLayout, offsetX: number, offsetY: number): void {
		const meta = edgeMeta.get(e.id);
		const dashed = meta?.style === "dashed" ? ' stroke-dasharray="5 4"' : "";
		for (const sec of e.sections ?? []) {
			const points = [sec.startPoint, ...(sec.bendPoints ?? []), sec.endPoint];
			const d = points
				.map((pt, idx) => `${idx === 0 ? "M" : "L"}${Math.round(pt.x + offsetX)} ${Math.round(pt.y + offsetY)}`)
				.join(" ");
			edgeParts.push(
				`<path d="${d}" fill="none" stroke="var(--lh-edge, #64748b)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"${dashed} marker-end="url(#lh-arrow)" />`,
			);
		}
		for (const lbl of e.labels ?? []) {
			if (!lbl.text) continue;
			const lx = Math.round((lbl.x ?? 0) + offsetX);
			const ly = Math.round((lbl.y ?? 0) + offsetY);
			const lw = Math.round(lbl.width ?? 48);
			const lh = Math.round(lbl.height ?? 20);
			edgeParts.push(
				`<rect x="${lx}" y="${ly}" width="${lw}" height="${lh}" rx="5" ry="5" fill="var(--lh-bg, #ffffff)" stroke="var(--lh-border, #e2e8f0)" stroke-width="1" />`,
			);
			edgeParts.push(
				`<text x="${lx + lw / 2}" y="${ly + lh / 2 + 4}" text-anchor="middle" font-size="11.5" fill="var(--lh-muted, #475569)">${escapeXml(lbl.text)}</text>`,
			);
		}
	}

	for (const child of layout.children ?? []) {
		renderNode(child, 0, titleOffset);
	}
	for (const edge of layout.edges ?? []) {
		renderEdge(edge, 0, titleOffset);
	}

	const titlePart = spec.title?.trim()
		? `<text x="${Math.round(totalWidth / 2)}" y="28" text-anchor="middle" font-size="16" font-weight="700" fill="var(--lh-fg, #0f172a)">${escapeXml(spec.title.trim())}</text>`
		: "";

	const svg = [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${totalHeight}" viewBox="0 0 ${totalWidth} ${totalHeight}" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif">`,
		`<defs><marker id="lh-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="var(--lh-edge, #64748b)" /></marker></defs>`,
		`<rect x="0" y="0" width="${totalWidth}" height="${totalHeight}" fill="var(--lh-bg, #ffffff)" />`,
		titlePart,
		...edgeParts,
		...nodeParts,
		`</svg>`,
	]
		.filter(Boolean)
		.join("\n");

	return { svg, width: totalWidth, height: totalHeight };
}

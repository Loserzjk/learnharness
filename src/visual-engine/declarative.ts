import type {
	EChartsVisualSpec,
	ElkVisualNode,
	ElkVisualSpec,
	MathVisualSpec,
	MermaidVisualSpec,
	VisualDeclarativeSpec,
	VisualRenderMeta,
} from "../core/contracts/jobs.ts";
import { compileEChartsToSvg, validateEChartsSpec } from "./echarts-compiler.ts";
import { compileElkToSvg } from "./elk-compiler.ts";
import { compileMathToSvg, validateMathSpec } from "./math-compiler.ts";

export interface SpecValidationResult {
	ok: boolean;
	errors: string[];
}

export type DeclarativeCompileResult =
	| { ok: true; svg: string; renderMeta: VisualRenderMeta }
	| { ok: false; errors: string[] };

const VALID_DIRECTIONS = new Set(["DOWN", "RIGHT", "UP", "LEFT"]);
const MERMAID_HEADER_RE = /^(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie|mindmap|timeline|gitGraph|quadrantChart|xychart-beta)\b/i;

function collectNodeIds(nodes: ElkVisualNode[], seen: Set<string>, errors: string[]): void {
	for (const node of nodes) {
		if (!node || typeof node !== "object") {
			errors.push("Each node must be an object with id and label.");
			continue;
		}
		if (typeof node.id !== "string" || node.id.trim().length === 0) {
			errors.push("Each node must have a non-empty string id.");
		} else if (seen.has(node.id)) {
			errors.push(`Duplicate node id: "${node.id}".`);
		} else {
			seen.add(node.id);
		}
		if (typeof node.label !== "string" || node.label.trim().length === 0) {
			errors.push(`Node "${node.id || "?"}" must have a non-empty string label.`);
		}
		if (node.children !== undefined) {
			if (!Array.isArray(node.children)) {
				errors.push(`Node "${node.id}" children must be an array.`);
			} else {
				collectNodeIds(node.children, seen, errors);
			}
		}
	}
}

export function validateVisualSpec(spec: unknown): SpecValidationResult {
	if (!spec || typeof spec !== "object") {
		return { ok: false, errors: ["Spec must be a JSON object with kind: \"elk\" or \"mermaid\"."] };
	}
	const s = spec as Partial<VisualDeclarativeSpec>;
	if (s.kind === "elk") {
		const elk = s as Partial<ElkVisualSpec>;
		const errors: string[] = [];
		if (elk.direction !== undefined && !VALID_DIRECTIONS.has(elk.direction)) {
			errors.push(`Invalid direction "${String(elk.direction)}". Expected DOWN, RIGHT, UP, or LEFT.`);
		}
		if (!Array.isArray(elk.nodes) || elk.nodes.length === 0) {
			errors.push("ELK spec must include a non-empty nodes array.");
			return { ok: false, errors };
		}
		const seenIds = new Set<string>();
		collectNodeIds(elk.nodes, seenIds, errors);
		if (elk.edges !== undefined) {
			if (!Array.isArray(elk.edges)) {
				errors.push("ELK spec edges must be an array.");
			} else {
				for (const [idx, edge] of elk.edges.entries()) {
					if (!edge || typeof edge !== "object") {
						errors.push(`Edge at index ${idx} must be an object with from and to.`);
						continue;
					}
					if (typeof edge.from !== "string" || !seenIds.has(edge.from)) {
						errors.push(`Edge ${idx} references unknown source node "${String(edge.from)}".`);
					}
					if (typeof edge.to !== "string" || !seenIds.has(edge.to)) {
						errors.push(`Edge ${idx} references unknown target node "${String(edge.to)}".`);
					}
				}
			}
		}
		return errors.length === 0 ? { ok: true, errors: [] } : { ok: false, errors };
	}

	if (s.kind === "mermaid") {
		const m = s as Partial<MermaidVisualSpec>;
		const errors: string[] = [];
		if (typeof m.code !== "string" || m.code.trim().length === 0) {
			errors.push("Mermaid spec must include a non-empty code string.");
		} else {
			const firstLine = m.code.trim().split(/\r?\n/)[0]?.trim() ?? "";
			if (!MERMAID_HEADER_RE.test(firstLine)) {
				errors.push(`Unrecognized Mermaid diagram header: "${firstLine}".`);
			}
			if (/<script\b/i.test(m.code)) {
				errors.push("Mermaid spec must not contain <script> tags.");
			}
		}
		return errors.length === 0 ? { ok: true, errors: [] } : { ok: false, errors };
	}

	if (s.kind === "echarts") {
		const errors = validateEChartsSpec(s as Partial<EChartsVisualSpec>);
		return errors.length === 0 ? { ok: true, errors: [] } : { ok: false, errors };
	}

	if (s.kind === "math") {
		const errors = validateMathSpec(s as Partial<MathVisualSpec>);
		return errors.length === 0 ? { ok: true, errors: [] } : { ok: false, errors };
	}

	return { ok: false, errors: [`Unsupported spec kind "${String((s as { kind?: unknown }).kind)}". Expected "elk", "mermaid", "echarts", or "math".`] };
}

/** Parse simple Mermaid flowchart/graph edges into an ELK spec for deterministic server-side SVG compilation. */
function mermaidToElkFallback(spec: MermaidVisualSpec): ElkVisualSpec | null {
	const lines = spec.code
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.length > 0 && !l.startsWith("%%"));
	const header = lines[0];
	if (!header) return null;
	const dirMatch = /^(?:flowchart|graph)\s+(TD|TB|LR|RL|BT)\b/i.exec(header);
	if (!dirMatch) return null;

	const dirMap: Record<string, ElkVisualSpec["direction"]> = {
		TD: "DOWN",
		TB: "DOWN",
		LR: "RIGHT",
		RL: "LEFT",
		BT: "UP",
	};
	const direction = dirMap[dirMatch[1]!.toUpperCase()] ?? "DOWN";
	const nodes = new Map<string, ElkVisualNode>();
	const edges: NonNullable<ElkVisualSpec["edges"]> = [];

	const registerNode = (raw: string): string | null => {
		const m = /^([A-Za-z0-9_-]+)(?:\[(.*?)\]|\((.*?)\)|\{(.*?)\})?$/.exec(raw.trim());
		if (!m) return null;
		const id = m[1]!;
		const label = (m[2] ?? m[3] ?? m[4] ?? id).replace(/^["']|["']$/g, "").trim() || id;
		if (!nodes.has(id)) {
			nodes.set(id, { id, label });
		} else if (m[2] ?? m[3] ?? m[4]) {
			nodes.set(id, { id, label });
		}
		return id;
	};

	for (const line of lines.slice(1)) {
		const edgeMatch = /^(.+?)\s*(-->|-\.->|==>)(?:\|([^|]+)\|)?\s*(.+)$/.exec(line);
		if (edgeMatch) {
			const from = registerNode(edgeMatch[1]!);
			const to = registerNode(edgeMatch[4]!);
			if (from && to) {
				edges.push({
					from,
					to,
					...(edgeMatch[3]?.trim() ? { label: edgeMatch[3].trim() } : {}),
					...(edgeMatch[2] === "-.->" ? { style: "dashed" } : {}),
				});
			}
			continue;
		}
		registerNode(line);
	}

	if (nodes.size === 0) return null;
	return {
		kind: "elk",
		title: spec.title,
		direction,
		nodes: Array.from(nodes.values()),
		edges,
	};
}

export function validateCompiledSvg(svg: string): string[] {
	const errors: string[] = [];
	if (!/<svg\b[^>]*>/i.test(svg) || !/<\/svg>\s*$/i.test(svg)) {
		errors.push("Compiled SVG is missing root <svg> element.");
	}
	if (!/\bviewBox="0 0 \d+(?:\.\d+)? \d+(?:\.\d+)?"/.test(svg)) {
		errors.push("Compiled SVG is missing a valid viewBox.");
	}
	if (/\bNaN\b/.test(svg)) {
		errors.push("Compiled SVG contains NaN coordinates.");
	}
	return errors;
}

export async function compileDeclarativeVisual(spec: VisualDeclarativeSpec): Promise<DeclarativeCompileResult> {
	const validation = validateVisualSpec(spec);
	if (!validation.ok) {
		return { ok: false, errors: validation.errors };
	}

	if (spec.kind === "elk") {
		try {
			const { svg, width, height } = await compileElkToSvg(spec);
			const svgErrors = validateCompiledSvg(svg);
			if (svgErrors.length > 0) return { ok: false, errors: svgErrors };
			return {
				ok: true,
				svg,
				renderMeta: { engine: "elk", themeAware: true, width, height },
			};
		} catch (err) {
			return { ok: false, errors: [err instanceof Error ? err.message : String(err)] };
		}
	}

	if (spec.kind === "echarts") {
		try {
			const { svg, width, height } = compileEChartsToSvg(spec);
			const svgErrors = validateCompiledSvg(svg);
			if (svgErrors.length > 0) return { ok: false, errors: svgErrors };
			return {
				ok: true,
				svg,
				renderMeta: { engine: "echarts", themeAware: true, width, height },
			};
		} catch (err) {
			return { ok: false, errors: [err instanceof Error ? err.message : String(err)] };
		}
	}

	if (spec.kind === "math") {
		try {
			const { svg, width, height } = compileMathToSvg(spec);
			const svgErrors = validateCompiledSvg(svg);
			if (svgErrors.length > 0) return { ok: false, errors: svgErrors };
			return {
				ok: true,
				svg,
				renderMeta: { engine: "math", themeAware: true, width, height },
			};
		} catch (err) {
			return { ok: false, errors: [err instanceof Error ? err.message : String(err)] };
		}
	}

	// Mermaid spec: compile flowchart/graph deterministically via ELK layout engine so it works 100% offline in Node.
	const elkFallback = mermaidToElkFallback(spec);
	if (!elkFallback) {
		return {
			ok: false,
			errors: ["Mermaid server-side compilation currently supports flowchart/graph syntax; for other diagrams use kind: \"elk\"."],
		};
	}
	try {
		const { svg, width, height } = await compileElkToSvg(elkFallback);
		const svgErrors = validateCompiledSvg(svg);
		if (svgErrors.length > 0) return { ok: false, errors: svgErrors };
		return {
			ok: true,
			svg,
			renderMeta: { engine: "mermaid", themeAware: true, width, height },
		};
	} catch (err) {
		return { ok: false, errors: [err instanceof Error ? err.message : String(err)] };
	}
}

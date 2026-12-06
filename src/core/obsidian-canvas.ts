/**
 * Pure, browser-safe Obsidian JSON Canvas 1.0 generator (Ticket 07):
 * - Strictly compliant with JSON Canvas 1.0 (`nodes`, `edges`, `file`, `text`, `group`)
 * - Reuses LearnHarness graph `positions` projected to non-overlapping Canvas coordinates,
 *   with deterministic `inferenceDepths` layered fallback when positions are absent
 * - Renders single-premise chains as direct arrows and multi-premise chains via compact `⟹` confluence nodes
 */

import type { DerivedPlanStatuses, GraphChain, GraphNode, PlanTree, Position } from "./contracts.ts";
import { inferenceDepths, type LayoutEdge } from "./layout.ts";

export type JsonCanvasColor = "1" | "2" | "3" | "4" | "5" | "6" | `#${string}`;
export type JsonCanvasSide = "top" | "right" | "bottom" | "left";
export type JsonCanvasEnd = "none" | "arrow";

export interface JsonCanvasNodeBase {
	id: string;
	x: number;
	y: number;
	width: number;
	height: number;
	color?: JsonCanvasColor;
}

export interface JsonCanvasTextNode extends JsonCanvasNodeBase {
	type: "text";
	text: string;
}

export interface JsonCanvasFileNode extends JsonCanvasNodeBase {
	type: "file";
	file: string;
	subpath?: string;
}

export interface JsonCanvasLinkNode extends JsonCanvasNodeBase {
	type: "link";
	url: string;
}

export interface JsonCanvasGroupNode extends JsonCanvasNodeBase {
	type: "group";
	label?: string;
	background?: string;
	backgroundStyle?: "cover" | "ratio" | "repeat";
}

export type JsonCanvasNode =
	| JsonCanvasTextNode
	| JsonCanvasFileNode
	| JsonCanvasLinkNode
	| JsonCanvasGroupNode;

export interface JsonCanvasEdge {
	id: string;
	fromNode: string;
	fromSide?: JsonCanvasSide;
	fromEnd?: JsonCanvasEnd;
	toNode: string;
	toSide?: JsonCanvasSide;
	toEnd?: JsonCanvasEnd;
	color?: JsonCanvasColor;
	label?: string;
}

export interface JsonCanvasDocument {
	nodes: JsonCanvasNode[];
	edges: JsonCanvasEdge[];
}

export interface CanvasPropositionInput {
	node: GraphNode;
	/** Vault-root-relative path WITH `.md` (e.g. `"LearnHarness/原子笔记/缩放点积注意力.md"`). */
	vaultFilePath: string;
	/** Optional grouping key for cluster/topic `group` boxes. */
	groupKey?: string;
	/** Human-readable group box label. */
	groupLabel?: string;
	/** Highlight proposition node as a weak point. */
	hasWeakPoint?: boolean;
}

export interface RenderTopicCanvasInput {
	propositions: readonly CanvasPropositionInput[];
	chains: readonly GraphChain[];
	positions?: Readonly<Record<string, Position>>;
}

export interface RenderTeachCanvasInput {
	chatId: string;
	title: string;
	tree?: PlanTree;
	planStatuses?: DerivedPlanStatuses;
	/** Optional mapping from proposition nodeId -> PlanNode.id. */
	planNodeByPropId?: ReadonlyMap<string, string>;
	propositions: readonly CanvasPropositionInput[];
	chains: readonly GraphChain[];
	positions?: Readonly<Record<string, Position>>;
}

export interface CanvasPaperSectionStage {
	id: string;
	title: string;
	depth: number;
	kind: "overview" | "section" | "group" | "synthesis" | "archived";
	status: "visited" | "current" | "upcoming";
	pageStart?: number;
	pageEnd?: number;
	source?: "body" | "appendix";
	hasMessages: boolean;
}

export interface RenderPaperCanvasInput {
	chatId: string;
	paperTitle: string;
	stages: readonly CanvasPaperSectionStage[];
	sectionIdByPropId: ReadonlyMap<string, string>;
	propositions: readonly CanvasPropositionInput[];
	chains: readonly GraphChain[];
	positions?: Readonly<Record<string, Position>>;
}

const PROP_WIDTH = 280;
const PROP_HEIGHT = 140;
const IMP_WIDTH = 56;
const IMP_HEIGHT = 44;
const PLAN_WIDTH = 250;
const PLAN_HEIGHT = 110;
const SECTION_WIDTH = 260;
const SECTION_HEIGHT = 96;
const NODE_GAP = 56;
const COL_STEP = PROP_WIDTH + 80;
const ROW_STEP = PROP_HEIGHT + 140;
const GROUP_PAD_X = 36;
const GROUP_PAD_TOP = 60;
const GROUP_PAD_BOTTOM = 36;
const GROUP_GAP = 80;
const MAX_PACK_ROW_WIDTH = 1900;
const GROUP_PALETTE: readonly JsonCanvasColor[] = ["5", "4", "3", "6", "2"];

interface RectBox {
	id: string;
	x: number;
	y: number;
	width: number;
	height: number;
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function rectsOverlap(a: RectBox, b: RectBox, minGap: number): boolean {
	return !(
		a.x + a.width + minGap <= b.x ||
		b.x + b.width + minGap <= a.x ||
		a.y + a.height + minGap <= b.y ||
		b.y + b.height + minGap <= a.y
	);
}

function roundBox(box: RectBox): void {
	box.x = Math.round(box.x);
	box.y = Math.round(box.y);
	box.width = Math.max(1, Math.round(box.width));
	box.height = Math.max(1, Math.round(box.height));
}

/**
 * Deterministic 2D AABB overlap separation with finite sweep fallback:
 * preserves relative arrangement while guaranteeing zero overlapping rectangles.
 */
function resolveRectOverlaps(boxes: RectBox[], minGap: number): void {
	if (boxes.length <= 1) {
		for (const b of boxes) roundBox(b);
		return;
	}
	const ordered = [...boxes].sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id));

	for (let iter = 0; iter < 200; iter++) {
		let moved = false;
		for (let i = 0; i < ordered.length; i++) {
			const a = ordered[i]!;
			for (let j = i + 1; j < ordered.length; j++) {
				const b = ordered[j]!;
				const axc = a.x + a.width / 2;
				const ayc = a.y + a.height / 2;
				const bxc = b.x + b.width / 2;
				const byc = b.y + b.height / 2;
				const reqW = (a.width + b.width) / 2 + minGap;
				const reqH = (a.height + b.height) / 2 + minGap;
				const dx = bxc - axc;
				const dy = byc - ayc;
				const ox = reqW - Math.abs(dx);
				const oy = reqH - Math.abs(dy);
				if (ox > 0 && oy > 0) {
					moved = true;
					if (dx === 0 && dy === 0) {
						const half = Math.ceil(reqW / 2) + 1;
						a.x -= half;
						b.x += half;
					} else if (ox <= oy) {
						const sign = dx >= 0 ? 1 : -1;
						const push = Math.ceil(ox / 2) + 1;
						a.x -= sign * push;
						b.x += sign * push;
					} else {
						const sign = dy >= 0 ? 1 : -1;
						const push = Math.ceil(oy / 2) + 1;
						a.y -= sign * push;
						b.y += sign * push;
					}
				}
			}
		}
		if (!moved) break;
	}

	// Sweep-line fallback guarantees strictly zero overlap even in pathological clusters
	ordered.sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id));
	let sweepGuard = 0;
	while (sweepGuard < ordered.length * ordered.length + 10) {
		sweepGuard++;
		let anyFix = false;
		for (let i = 0; i < ordered.length; i++) {
			const a = ordered[i]!;
			for (let j = i + 1; j < ordered.length; j++) {
				const b = ordered[j]!;
				if (!rectsOverlap(a, b, minGap)) continue;
				const shiftRight = a.x + a.width + minGap - b.x;
				const shiftDown = a.y + a.height + minGap - b.y;
				if (shiftRight <= shiftDown) {
					b.x += shiftRight;
				} else {
					b.y += shiftDown;
				}
				anyFix = true;
			}
		}
		if (!anyFix) break;
	}

	for (const b of boxes) roundBox(b);
}

/** Push movable rects clear of fixed obstacle rects (e.g. ungrouped nodes outside group boxes). */
function resolveMovablesAgainstObstacles(
	movables: RectBox[],
	obstacles: readonly RectBox[],
	minGap: number,
): void {
	if (movables.length === 0) return;
	for (const m of movables) {
		for (let guard = 0; guard < obstacles.length * 4 + 8; guard++) {
			const hit = obstacles.find((obs) => rectsOverlap(m, obs, minGap));
			if (!hit) break;
			const moveLeft = m.x + m.width + minGap - hit.x;
			const moveRight = hit.x + hit.width + minGap - m.x;
			const moveUp = m.y + m.height + minGap - hit.y;
			const moveDown = hit.y + hit.height + minGap - m.y;
			const best = Math.min(moveLeft, moveRight, moveUp, moveDown);
			if (best === moveDown) m.y = hit.y + hit.height + minGap;
			else if (best === moveUp) m.y = hit.y - m.height - minGap;
			else if (best === moveRight) m.x = hit.x + hit.width + minGap;
			else m.x = hit.x - m.width - minGap;
		}
		roundBox(m);
	}
	resolveRectOverlaps(movables, minGap);
	// One more obstacle check if pairwise resolution pushed into an obstacle
	for (const m of movables) {
		for (const obs of obstacles) {
			if (rectsOverlap(m, obs, minGap)) {
				m.y = obs.y + obs.height + minGap;
			}
		}
		roundBox(m);
	}
}

function connectSides(
	from: { x: number; y: number; width: number; height: number },
	to: { x: number; y: number; width: number; height: number },
): { fromSide: JsonCanvasSide; toSide: JsonCanvasSide } {
	const fx = from.x + from.width / 2;
	const fy = from.y + from.height / 2;
	const tx = to.x + to.width / 2;
	const ty = to.y + to.height / 2;
	const dx = tx - fx;
	const dy = ty - fy;
	if (Math.abs(dy) >= Math.abs(dx)) {
		return dy >= 0
			? { fromSide: "bottom", toSide: "top" }
			: { fromSide: "top", toSide: "bottom" };
	}
	return dx >= 0
		? { fromSide: "right", toSide: "left" }
		: { fromSide: "left", toSide: "right" };
}

function filterLiveChains(
	liveIds: ReadonlySet<string>,
	chains: readonly GraphChain[],
): GraphChain[] {
	const deduped = new Map<string, GraphChain>();
	for (const chain of chains) {
		if (!liveIds.has(chain.conclusion)) continue;
		const premises = Array.from(new Set(chain.premises)).filter(
			(pid) => pid !== chain.conclusion && liveIds.has(pid),
		);
		if (premises.length === 0) continue;
		const key = `${[...premises].sort().join("+")}>${chain.conclusion}`;
		if (!deduped.has(key)) {
			deduped.set(key, { ...chain, premises });
		}
	}
	return Array.from(deduped.values()).sort((a, b) => a.id.localeCompare(b.id));
}

function groupColorForKey(key: string): JsonCanvasColor {
	let hash = 0;
	for (let i = 0; i < key.length; i++) {
		hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
	}
	return GROUP_PALETTE[hash % GROUP_PALETTE.length]!;
}

function computeGroupBoundingBox(
	groupId: string,
	memberBoxes: readonly RectBox[],
): RectBox {
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (const m of memberBoxes) {
		minX = Math.min(minX, m.x);
		minY = Math.min(minY, m.y);
		maxX = Math.max(maxX, m.x + m.width);
		maxY = Math.max(maxY, m.y + m.height);
	}
	return {
		id: groupId,
		x: Math.round(minX - GROUP_PAD_X),
		y: Math.round(minY - GROUP_PAD_TOP),
		width: Math.round(maxX - minX + GROUP_PAD_X * 2),
		height: Math.round(maxY - minY + GROUP_PAD_TOP + GROUP_PAD_BOTTOM),
	};
}

function layoutDepthSubset(
	propIds: readonly string[],
	propById: ReadonlyMap<string, CanvasPropositionInput>,
	chains: readonly GraphChain[],
	impIdsInGroup: ReadonlySet<string>,
): Map<string, RectBox> {
	const subSet = new Set(propIds);
	const subLogicalEdges: LayoutEdge[] = [];
	for (const c of chains) {
		if (!subSet.has(c.conclusion)) continue;
		for (const p of c.premises) {
			if (subSet.has(p)) subLogicalEdges.push({ from: p, to: c.conclusion });
		}
	}
	const depths = inferenceDepths(
		propIds.map((id) => ({ id })),
		subLogicalEdges,
	);
	const byDepth = new Map<number, string[]>();
	for (const id of propIds) {
		const d = depths.get(id) ?? 0;
		const list = byDepth.get(d) ?? [];
		list.push(id);
		byDepth.set(d, list);
	}
	const boxes = new Map<string, RectBox>();
	const sortedDepths = Array.from(byDepth.keys()).sort((a, b) => a - b);
	for (const d of sortedDepths) {
		const rowIds = byDepth.get(d)!;
		rowIds.sort((a, b) => {
			const na = propById.get(a)!.node.name;
			const nb = propById.get(b)!.node.name;
			return na.localeCompare(nb) || a.localeCompare(b);
		});
		const rowWidth = (rowIds.length - 1) * COL_STEP + PROP_WIDTH;
		const startX = -Math.round(rowWidth / 2);
		for (let i = 0; i < rowIds.length; i++) {
			const id = rowIds[i]!;
			boxes.set(id, {
				id: `prop:${id}`,
				x: Math.round(startX + i * COL_STEP),
				y: Math.round(d * ROW_STEP),
				width: PROP_WIDTH,
				height: PROP_HEIGHT,
			});
		}
	}

	for (const chain of chains) {
		if (chain.premises.length < 2 || !impIdsInGroup.has(chain.id)) continue;
		const concBox = boxes.get(chain.conclusion);
		const premBoxes = chain.premises.map((pid) => boxes.get(pid)).filter((b): b is RectBox => Boolean(b));
		if (!concBox || premBoxes.length === 0) continue;
		const avgPremX = premBoxes.reduce((s, b) => s + b.x + b.width / 2, 0) / premBoxes.length;
		const maxPremBottom = Math.max(...premBoxes.map((b) => b.y + b.height));
		const targetX = Math.round((avgPremX + (concBox.x + concBox.width / 2)) / 2 - IMP_WIDTH / 2);
		const targetY =
			concBox.y > maxPremBottom + IMP_HEIGHT + 16
				? Math.round(maxPremBottom + (concBox.y - maxPremBottom - IMP_HEIGHT) / 2)
				: Math.round(maxPremBottom + 16);
		boxes.set(chain.id, {
			id: `imp:${chain.id}`,
			x: targetX,
			y: targetY,
			width: IMP_WIDTH,
			height: IMP_HEIGHT,
		});
	}

	resolveRectOverlaps(Array.from(boxes.values()), 36);
	return boxes;
}

function buildMidpointConfluenceRect(
	chain: Pick<GraphChain, "id" | "premises" | "conclusion">,
	rectById: ReadonlyMap<string, RectBox>,
): RectBox {
	const conc = rectById.get(chain.conclusion)!;
	const prems = chain.premises.map((pid) => rectById.get(pid)!);
	const premCx = prems.reduce((s, r) => s + r.x + r.width / 2, 0) / prems.length;
	const premCy = prems.reduce((s, r) => s + r.y + r.height / 2, 0) / prems.length;
	const concCx = conc.x + conc.width / 2;
	const concCy = conc.y + conc.height / 2;
	return {
		id: `imp:${chain.id}`,
		x: Math.round((premCx + concCx) / 2 - IMP_WIDTH / 2),
		y: Math.round((premCy + concCy) / 2 - IMP_HEIGHT / 2),
		width: IMP_WIDTH,
		height: IMP_HEIGHT,
	};
}

function appendPropositionFileNodes(
	canvasNodes: JsonCanvasNode[],
	propositions: readonly CanvasPropositionInput[],
	rectById: ReadonlyMap<string, RectBox>,
): void {
	for (const p of [...propositions].sort((a, b) => a.node.id.localeCompare(b.node.id))) {
		const box = rectById.get(p.node.id)!;
		canvasNodes.push({
			id: box.id,
			type: "file",
			file: p.vaultFilePath,
			x: Math.round(box.x),
			y: Math.round(box.y),
			width: Math.round(box.width),
			height: Math.round(box.height),
			...(p.hasWeakPoint ? { color: "1" } : {}),
		});
	}
}

/**
 * Render a JSON Canvas board for a collection of propositions & reasoning chains
 * (used for Tier 1 root `00-全库知识图谱.canvas` and Tier 2 folder `_知识图谱.canvas`).
 */
export function renderObsidianTopicGraphCanvas(input: RenderTopicCanvasInput): JsonCanvasDocument {
	const { propositions, chains, positions } = input;
	if (propositions.length === 0) {
		return { nodes: [], edges: [] };
	}

	const propById = new Map<string, CanvasPropositionInput>();
	for (const p of propositions) {
		propById.set(p.node.id, p);
	}
	const liveIds = new Set(propById.keys());
	const liveChains = filterLiveChains(liveIds, chains);
	const multiChains = liveChains.filter((c) => c.premises.length >= 2);

	// Group assignment for propositions and internal multi-premise confluence nodes
	const groupInfoByKey = new Map<string, { label: string; propIds: string[]; impIds: string[] }>();
	const groupKeyByPropId = new Map<string, string>();
	const ungroupedPropIds: string[] = [];

	for (const p of propositions) {
		if (p.groupKey && p.groupLabel) {
			groupKeyByPropId.set(p.node.id, p.groupKey);
			let entry = groupInfoByKey.get(p.groupKey);
			if (!entry) {
				entry = { label: p.groupLabel, propIds: [], impIds: [] };
				groupInfoByKey.set(p.groupKey, entry);
			}
			entry.propIds.push(p.node.id);
		} else {
			ungroupedPropIds.push(p.node.id);
		}
	}

	const groupKeyByImpId = new Map<string, string>();
	const ungroupedImpIds: string[] = [];
	for (const c of multiChains) {
		const concGroup = groupKeyByPropId.get(c.conclusion);
		if (concGroup && c.premises.every((pid) => groupKeyByPropId.get(pid) === concGroup)) {
			groupKeyByImpId.set(c.id, concGroup);
			groupInfoByKey.get(concGroup)!.impIds.push(c.id);
		} else {
			ungroupedImpIds.push(c.id);
		}
	}

	const positionedProps = propositions.filter((p) => {
		const pos = positions?.[p.node.id];
		return pos !== undefined && Number.isFinite(pos.x) && Number.isFinite(pos.y);
	});

	const nodeRectById = new Map<string, RectBox>();
	const groupRectByKey = new Map<string, RectBox>();

	if (positionedProps.length > 0 && positions) {
		// Project existing LearnHarness world positions into Canvas coordinates
		let meanX = 0;
		let meanY = 0;
		for (const p of positionedProps) {
			const pos = positions[p.node.id]!;
			meanX += pos.x;
			meanY += pos.y;
		}
		meanX /= positionedProps.length;
		meanY /= positionedProps.length;

		const nnDists: number[] = [];
		for (let i = 0; i < positionedProps.length; i++) {
			const pi = positions[positionedProps[i]!.node.id]!;
			let best = Infinity;
			for (let j = 0; j < positionedProps.length; j++) {
				if (i === j) continue;
				const pj = positions[positionedProps[j]!.node.id]!;
				const d = Math.hypot(pi.x - pj.x, pi.y - pj.y);
				if (d > 1e-3 && d < best) best = d;
			}
			if (Number.isFinite(best)) nnDists.push(best);
		}
		nnDists.sort((a, b) => a - b);
		const medianNn = nnDists.length > 0 ? nnDists[Math.floor(nnDists.length / 2)]! : 45;
		const scale = medianNn > 1e-3 ? clamp(380 / medianNn, 4, 14) : 8;

		let maxProjY = -Infinity;
		for (const p of positionedProps) {
			const pos = positions[p.node.id]!;
			const x = Math.round((pos.x - meanX) * scale - PROP_WIDTH / 2);
			const y = Math.round((pos.y - meanY) * scale - PROP_HEIGHT / 2);
			maxProjY = Math.max(maxProjY, y + PROP_HEIGHT);
			nodeRectById.set(p.node.id, {
				id: `prop:${p.node.id}`,
				x,
				y,
				width: PROP_WIDTH,
				height: PROP_HEIGHT,
			});
		}

		// Seed any unpositioned propositions near positioned neighbors or below positioned core
		let unposOffset = 0;
		for (const p of propositions) {
			if (nodeRectById.has(p.node.id)) continue;
			const neighborRects: RectBox[] = [];
			for (const c of liveChains) {
				if (c.conclusion === p.node.id) {
					for (const prem of c.premises) {
						const r = nodeRectById.get(prem);
						if (r) neighborRects.push(r);
					}
				} else if (c.premises.includes(p.node.id)) {
					const r = nodeRectById.get(c.conclusion);
					if (r) neighborRects.push(r);
				}
			}
			if (neighborRects.length > 0) {
				const avgX = Math.round(neighborRects.reduce((s, r) => s + r.x, 0) / neighborRects.length);
				const avgY = Math.round(neighborRects.reduce((s, r) => s + r.y, 0) / neighborRects.length + ROW_STEP);
				nodeRectById.set(p.node.id, {
					id: `prop:${p.node.id}`,
					x: avgX,
					y: avgY,
					width: PROP_WIDTH,
					height: PROP_HEIGHT,
				});
			} else {
				const baseY = Number.isFinite(maxProjY) ? maxProjY + NODE_GAP : 0;
				nodeRectById.set(p.node.id, {
					id: `prop:${p.node.id}`,
					x: unposOffset * COL_STEP,
					y: baseY,
					width: PROP_WIDTH,
					height: PROP_HEIGHT,
				});
				unposOffset++;
			}
		}

		// Position multi-premise confluence nodes from positions or midpoint of endpoints
		for (const c of multiChains) {
			const pos = positions[c.id];
			if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
				nodeRectById.set(c.id, {
					id: `imp:${c.id}`,
					x: Math.round((pos.x - meanX) * scale - IMP_WIDTH / 2),
					y: Math.round((pos.y - meanY) * scale - IMP_HEIGHT / 2),
					width: IMP_WIDTH,
					height: IMP_HEIGHT,
				});
			} else {
				nodeRectById.set(c.id, buildMidpointConfluenceRect(c, nodeRectById));
			}
		}

		// 1) Separate member nodes inside each group
		for (const [gKey, info] of groupInfoByKey.entries()) {
			const members = [...info.propIds, ...info.impIds].map((id) => nodeRectById.get(id)!);
			resolveRectOverlaps(members, NODE_GAP);
			groupRectByKey.set(gKey, computeGroupBoundingBox(`grp:${gKey}`, members));
		}

		// 2) Separate group boxes rigidly if any overlap
		const groupBoxesBefore = Array.from(groupRectByKey.entries()).map(([k, box]) => ({
			key: k,
			oldX: box.x,
			oldY: box.y,
			box,
		}));
		resolveRectOverlaps(
			groupBoxesBefore.map((g) => g.box),
			GROUP_GAP,
		);
		for (const entry of groupBoxesBefore) {
			const dx = entry.box.x - entry.oldX;
			const dy = entry.box.y - entry.oldY;
			if (dx === 0 && dy === 0) continue;
			const info = groupInfoByKey.get(entry.key)!;
			for (const id of [...info.propIds, ...info.impIds]) {
				const r = nodeRectById.get(id)!;
				r.x += dx;
				r.y += dy;
			}
		}

		// 3) Separate ungrouped nodes against all group boxes and each other
		const ungroupedRects = [...ungroupedPropIds, ...ungroupedImpIds].map((id) => nodeRectById.get(id)!);
		resolveMovablesAgainstObstacles(
			ungroupedRects,
			Array.from(groupRectByKey.values()),
			NODE_GAP,
		);
	} else {
		// Depth-layered deterministic fallback (no positions)
		const localBoxesByGroup = new Map<string, Map<string, RectBox>>();
		const groupDepthOrderKeys = Array.from(groupInfoByKey.keys()).sort((a, b) => a.localeCompare(b));

		// Rank groups by inter-group dependency depth so premise groups pack earlier
		const groupEdges: LayoutEdge[] = [];
		for (const c of liveChains) {
			const cg = groupKeyByPropId.get(c.conclusion);
			if (!cg) continue;
			for (const p of c.premises) {
				const pg = groupKeyByPropId.get(p);
				if (pg && pg !== cg) groupEdges.push({ from: pg, to: cg });
			}
		}
		const groupRanks = inferenceDepths(
			groupDepthOrderKeys.map((k) => ({ id: k })),
			groupEdges,
		);
		groupDepthOrderKeys.sort(
			(a, b) => (groupRanks.get(a) ?? 0) - (groupRanks.get(b) ?? 0) || a.localeCompare(b),
		);

		let cursorX = 0;
		let cursorY = 0;
		let rowMaxH = 0;

		for (const gKey of groupDepthOrderKeys) {
			const info = groupInfoByKey.get(gKey)!;
			const localMap = layoutDepthSubset(
				info.propIds,
				propById,
				liveChains,
				new Set(info.impIds),
			);
			localBoxesByGroup.set(gKey, localMap);
			const rawBox = computeGroupBoundingBox(`grp:${gKey}`, Array.from(localMap.values()));

			if (cursorX > 0 && cursorX + rawBox.width > MAX_PACK_ROW_WIDTH) {
				cursorX = 0;
				cursorY += rowMaxH + GROUP_GAP;
				rowMaxH = 0;
			}
			const dx = cursorX - rawBox.x;
			const dy = cursorY - rawBox.y;
			for (const [id, box] of localMap.entries()) {
				box.x += dx;
				box.y += dy;
				nodeRectById.set(id, box);
			}
			groupRectByKey.set(gKey, {
				id: `grp:${gKey}`,
				x: cursorX,
				y: cursorY,
				width: rawBox.width,
				height: rawBox.height,
			});
			cursorX += rawBox.width + GROUP_GAP;
			rowMaxH = Math.max(rowMaxH, rawBox.height);
		}

		// Lay out ungrouped propositions below all groups
		const baseUngroupedY = groupRectByKey.size > 0 ? cursorY + rowMaxH + GROUP_GAP : 0;
		if (ungroupedPropIds.length > 0) {
			const localUngrouped = layoutDepthSubset(
				ungroupedPropIds,
				propById,
				liveChains,
				new Set(),
			);
			let minU = Infinity;
			for (const b of localUngrouped.values()) minU = Math.min(minU, b.y);
			const shiftY = Number.isFinite(minU) ? baseUngroupedY - minU : baseUngroupedY;
			for (const [id, b] of localUngrouped.entries()) {
				b.y += shiftY;
				nodeRectById.set(id, b);
			}
		}

		// Place cross-group multi-premise confluence nodes at midpoint between endpoints
		for (const impId of ungroupedImpIds) {
			const chain = multiChains.find((c) => c.id === impId)!;
			nodeRectById.set(impId, buildMidpointConfluenceRect(chain, nodeRectById));
		}

		const ungroupedRects = [...ungroupedPropIds, ...ungroupedImpIds].map((id) => nodeRectById.get(id)!);
		resolveMovablesAgainstObstacles(
			ungroupedRects,
			Array.from(groupRectByKey.values()),
			NODE_GAP,
		);
	}

	// Assemble JSON Canvas nodes (groups FIRST per z-order, then file nodes, then confluence text nodes)
	const canvasNodes: JsonCanvasNode[] = [];
	const sortedGroupEntries = Array.from(groupRectByKey.entries()).sort(([a], [b]) => a.localeCompare(b));
	for (const [gKey, box] of sortedGroupEntries) {
		const label = groupInfoByKey.get(gKey)!.label;
		canvasNodes.push({
			id: box.id,
			type: "group",
			label,
			x: Math.round(box.x),
			y: Math.round(box.y),
			width: Math.round(box.width),
			height: Math.round(box.height),
			color: groupColorForKey(gKey),
		});
	}

	appendPropositionFileNodes(canvasNodes, propositions, nodeRectById);
	const canvasEdges: JsonCanvasEdge[] = [];
	appendChainEdgesAndImpNodes(canvasNodes, canvasEdges, liveChains, nodeRectById);

	return {
		nodes: canvasNodes,
		edges: canvasEdges,
	};
}

function appendChainEdgesAndImpNodes(
	canvasNodes: JsonCanvasNode[],
	canvasEdges: JsonCanvasEdge[],
	liveChains: readonly GraphChain[],
	nodeRectById: ReadonlyMap<string, RectBox>,
): void {
	for (const c of liveChains) {
		if (c.premises.length === 1) {
			const premId = c.premises[0]!;
			const fromBox = nodeRectById.get(premId)!;
			const toBox = nodeRectById.get(c.conclusion)!;
			const sides = connectSides(fromBox, toBox);
			canvasEdges.push({
				id: `edge:${c.id}`,
				fromNode: fromBox.id,
				fromSide: sides.fromSide,
				fromEnd: "none",
				toNode: toBox.id,
				toSide: sides.toSide,
				toEnd: "arrow",
			});
		} else {
			const impBox = nodeRectById.get(c.id)!;
			canvasNodes.push({
				id: impBox.id,
				type: "text",
				text: "⟹",
				x: Math.round(impBox.x),
				y: Math.round(impBox.y),
				width: Math.round(impBox.width),
				height: Math.round(impBox.height),
				color: "5",
			});
			for (const premId of [...c.premises].sort()) {
				const fromBox = nodeRectById.get(premId)!;
				const sides = connectSides(fromBox, impBox);
				canvasEdges.push({
					id: `edge:${c.id}:in:${premId}`,
					fromNode: fromBox.id,
					fromSide: sides.fromSide,
					fromEnd: "none",
					toNode: impBox.id,
					toSide: sides.toSide,
					toEnd: "arrow",
				});
			}
			const concBox = nodeRectById.get(c.conclusion)!;
			const outSides = connectSides(impBox, concBox);
			canvasEdges.push({
				id: `edge:${c.id}:out`,
				fromNode: impBox.id,
				fromSide: outSides.fromSide,
				fromEnd: "none",
				toNode: concBox.id,
				toSide: outSides.toSide,
				toEnd: "arrow",
			});
		}
	}
}

/**
 * Render Tier-3 local canvas for a `teach` session, combining PlanTree stages
 * and associated atomic notes + reasoning chains.
 */
export function renderObsidianTeachCanvas(input: RenderTeachCanvasInput): JsonCanvasDocument {
	const { tree, planStatuses, planNodeByPropId, propositions, chains, positions } = input;
	const hasTree = Boolean(tree && tree.nodes.length > 0);
	const hasProps = propositions.length > 0;
	if (!hasTree && !hasProps) {
		return { nodes: [], edges: [] };
	}

	const groupNodes: JsonCanvasGroupNode[] = [];
	const contentNodes: JsonCanvasNode[] = [];
	const edges: JsonCanvasEdge[] = [];

	const planRectById = new Map<string, RectBox>();
	let planGroupBox: RectBox | null = null;

	if (hasTree && tree) {
		const depths = inferenceDepths(tree.nodes, tree.edges);
		const byDepth = new Map<number, typeof tree.nodes>();
		for (const pNode of tree.nodes) {
			const d = depths.get(pNode.id) ?? 0;
			const list = byDepth.get(d) ?? [];
			list.push(pNode);
			byDepth.set(d, list);
		}
		const planColStep = PLAN_WIDTH + 60;
		const planRowStep = PLAN_HEIGHT + 80;
		for (const d of Array.from(byDepth.keys()).sort((a, b) => a - b)) {
			const row = byDepth.get(d)!;
			const rowW = (row.length - 1) * planColStep + PLAN_WIDTH;
			const startX = -Math.round(rowW / 2);
			for (let i = 0; i < row.length; i++) {
				const pNode = row[i]!;
				planRectById.set(pNode.id, {
					id: `plan:${pNode.id}`,
					x: Math.round(startX + i * planColStep),
					y: Math.round(d * planRowStep),
					width: PLAN_WIDTH,
					height: PLAN_HEIGHT,
				});
			}
		}
		resolveRectOverlaps(Array.from(planRectById.values()), 40);
		const rawPlanGroup = computeGroupBoundingBox("grp:plan", Array.from(planRectById.values()));
		const shiftX = -rawPlanGroup.x;
		const shiftY = -rawPlanGroup.y;
		for (const box of planRectById.values()) {
			box.x += shiftX;
			box.y += shiftY;
		}
		planGroupBox = {
			...rawPlanGroup,
			x: 0,
			y: 0,
		};
		groupNodes.push({
			id: planGroupBox.id,
			type: "group",
			label: "教学计划阶段",
			x: planGroupBox.x,
			y: planGroupBox.y,
			width: planGroupBox.width,
			height: planGroupBox.height,
			color: "4",
		});

		for (const pNode of tree.nodes) {
			const box = planRectById.get(pNode.id)!;
			const isCurrent = planStatuses?.current === pNode.id;
			const isVisited = !isCurrent && Boolean(planStatuses?.visited.has(pNode.id));
			const badge = isCurrent ? "🎯 进行中" : isVisited ? "✅ 已学" : "○ 待学";
			const color: JsonCanvasColor | undefined = isCurrent ? "3" : isVisited ? "4" : undefined;
			const textLines = [`### ${badge} ${pNode.title}`];
			if (pNode.summary?.trim()) textLines.push(pNode.summary.trim());
			contentNodes.push({
				id: box.id,
				type: "text",
				text: textLines.join("\n\n"),
				x: box.x,
				y: box.y,
				width: box.width,
				height: box.height,
				...(color ? { color } : {}),
			});
		}

		for (const e of tree.edges) {
			const fromBox = planRectById.get(e.from);
			const toBox = planRectById.get(e.to);
			if (!fromBox || !toBox) continue;
			const sides = connectSides(fromBox, toBox);
			edges.push({
				id: `edge:plan:${e.from}->${e.to}`,
				fromNode: fromBox.id,
				fromSide: sides.fromSide,
				fromEnd: "none",
				toNode: toBox.id,
				toSide: sides.toSide,
				toEnd: "arrow",
			});
		}
	}

	if (hasProps) {
		const propById = new Map(propositions.map((p) => [p.node.id, p]));
		const liveIds = new Set(propById.keys());
		const liveChains = filterLiveChains(liveIds, chains);

		const topicDoc = renderObsidianTopicGraphCanvas({
			propositions: propositions.map((p) => ({
				...p,
				groupKey: undefined,
				groupLabel: undefined,
			})),
			chains: liveChains,
			positions,
		});
		const propRectById = new Map<string, RectBox>();
		for (const node of topicDoc.nodes) {
			if (node.type === "file") {
				const propId = node.id.slice("prop:".length);
				propRectById.set(propId, { id: node.id, x: node.x, y: node.y, width: node.width, height: node.height });
			} else if (node.type === "text" && node.id.startsWith("imp:")) {
				const impId = node.id.slice("imp:".length);
				propRectById.set(impId, { id: node.id, x: node.x, y: node.y, width: node.width, height: node.height });
			}
		}

		const rawAtomicGroup = computeGroupBoundingBox("grp:atomic", Array.from(propRectById.values()));
		const targetX = planGroupBox ? planGroupBox.x + planGroupBox.width + 120 : 0;
		const targetY = 0;
		const dx = targetX - rawAtomicGroup.x;
		const dy = targetY - rawAtomicGroup.y;
		for (const box of propRectById.values()) {
			box.x += dx;
			box.y += dy;
		}
		const atomicGroupBox: RectBox = {
			...rawAtomicGroup,
			x: targetX,
			y: targetY,
		};
		groupNodes.push({
			id: atomicGroupBox.id,
			type: "group",
			label: "本会话原子笔记",
			x: atomicGroupBox.x,
			y: atomicGroupBox.y,
			width: atomicGroupBox.width,
			height: atomicGroupBox.height,
			color: "5",
		});

		appendPropositionFileNodes(contentNodes, propositions, propRectById);
		appendChainEdgesAndImpNodes(contentNodes, edges, liveChains, propRectById);

		// Cross-links from plan stages to produced atomic notes
		if (planNodeByPropId && planRectById.size > 0) {
			for (const p of [...propositions].sort((a, b) => a.node.id.localeCompare(b.node.id))) {
				const planId = planNodeByPropId.get(p.node.id);
				if (!planId) continue;
				const fromBox = planRectById.get(planId);
				const toBox = propRectById.get(p.node.id);
				if (!fromBox || !toBox) continue;
				const sides = connectSides(fromBox, toBox);
				edges.push({
					id: `edge:stage:${planId}->${p.node.id}`,
					fromNode: fromBox.id,
					fromSide: sides.fromSide,
					fromEnd: "none",
					toNode: toBox.id,
					toSide: sides.toSide,
					toEnd: "arrow",
					color: "6",
					label: "产出",
				});
			}
		}
	}

	return {
		nodes: [...groupNodes, ...contentNodes],
		edges,
	};
}

/**
 * Render Tier-3 local canvas for a `paper` session, combining reading-route
 * section structure with section-grouped atomic notes and reasoning chains.
 */
export function renderObsidianPaperCanvas(input: RenderPaperCanvasInput): JsonCanvasDocument {
	const { stages, sectionIdByPropId, propositions, chains, positions } = input;
	if (stages.length === 0 && propositions.length === 0) {
		return { nodes: [], edges: [] };
	}

	// Legacy single-stream paper with no reading-route stages: render unified topic group
	if (stages.length === 0) {
		return renderObsidianTopicGraphCanvas({
			propositions: propositions.map((p) => ({
				...p,
				groupKey: p.groupKey ?? "paper-core",
				groupLabel: p.groupLabel ?? "本论文核心原子笔记",
			})),
			chains,
			positions,
		});
	}

	const groupNodes: JsonCanvasGroupNode[] = [];
	const contentNodes: JsonCanvasNode[] = [];
	const edges: JsonCanvasEdge[] = [];

	// 1. Left column: Reading-route outline stages
	const stageRectById = new Map<string, RectBox>();
	const stageStepY = SECTION_HEIGHT + 44;
	for (let i = 0; i < stages.length; i++) {
		const st = stages[i]!;
		const indentX = Math.max(0, st.depth - 1) * 28;
		stageRectById.set(st.id, {
			id: `stage:${st.id}`,
			x: indentX,
			y: i * stageStepY,
			width: SECTION_WIDTH,
			height: SECTION_HEIGHT,
		});
	}
	const rawRouteBox = computeGroupBoundingBox("grp:route", Array.from(stageRectById.values()));
	const routeShiftX = -rawRouteBox.x;
	const routeShiftY = -rawRouteBox.y;
	for (const b of stageRectById.values()) {
		b.x += routeShiftX;
		b.y += routeShiftY;
	}
	const routeGroupBox: RectBox = { ...rawRouteBox, x: 0, y: 0 };
	groupNodes.push({
		id: routeGroupBox.id,
		type: "group",
		label: "带读路线章节脉络",
		x: routeGroupBox.x,
		y: routeGroupBox.y,
		width: routeGroupBox.width,
		height: routeGroupBox.height,
		color: "6",
	});

	let prevClickableStageBox: RectBox | null = null;
	for (const st of stages) {
		const box = stageRectById.get(st.id)!;
		let badge = "";
		let color: JsonCanvasColor | undefined;
		if (st.kind === "overview") {
			badge = "📖 全篇鸟瞰";
			color = "6";
		} else if (st.kind === "synthesis") {
			badge = "🏁 收尾复盘";
			color = "6";
		} else if (st.kind === "archived") {
			badge = "📦 已归档";
		} else if (st.kind === "group") {
			badge = "📂 章节分组";
		} else if (st.status === "visited") {
			badge = "✅ 已读";
			color = "4";
		} else if (st.status === "current") {
			badge = "🎯 进行中";
			color = "3";
		} else if (st.hasMessages) {
			badge = "📝 已展开";
		} else {
			badge = "○ 未展开";
		}
		const meta: string[] = [];
		if (st.pageStart !== undefined) {
			meta.push(
				st.pageEnd !== undefined && st.pageEnd !== st.pageStart
					? `pp. ${st.pageStart}–${st.pageEnd}`
					: `p. ${st.pageStart}`,
			);
		}
		if (st.source === "appendix") meta.push("附录");
		const titleLine = st.kind === "overview" || st.kind === "synthesis" ? `**${badge}**` : `**${st.title}**`;
		const subLine =
			st.kind === "overview" || st.kind === "synthesis"
				? meta.join(" · ")
				: [badge, ...meta].join(" · ");
		contentNodes.push({
			id: box.id,
			type: "text",
			text: subLine ? `${titleLine}\n${subLine}` : titleLine,
			x: box.x,
			y: box.y,
			width: box.width,
			height: box.height,
			...(color ? { color } : {}),
		});

		if (st.kind !== "group" && st.kind !== "archived") {
			if (prevClickableStageBox) {
				edges.push({
					id: `edge:route:${prevClickableStageBox.id}->${box.id}`,
					fromNode: prevClickableStageBox.id,
					fromSide: "bottom",
					fromEnd: "none",
					toNode: box.id,
					toSide: "top",
					toEnd: "arrow",
				});
			}
			prevClickableStageBox = box;
		}
	}

	// 2. Right column: Section-grouped atomic notes
	if (propositions.length > 0) {
		const propById = new Map(propositions.map((p) => [p.node.id, p]));
		const liveIds = new Set(propById.keys());
		const liveChains = filterLiveChains(liveIds, chains);
		const multiChains = liveChains.filter((c) => c.premises.length >= 2);

		const stageTitleById = new Map(stages.map((s) => [s.id, s.title]));
		const buckets = new Map<string, string[]>();
		for (const p of propositions) {
			const rawSec = sectionIdByPropId.get(p.node.id);
			const bucketKey = rawSec && stageTitleById.has(rawSec) ? rawSec : "__other__";
			const list = buckets.get(bucketKey) ?? [];
			list.push(p.node.id);
			buckets.set(bucketKey, list);
		}

		const orderedBucketKeys = [
			...stages.map((s) => s.id).filter((id) => buckets.has(id)),
			...(buckets.has("__other__") ? ["__other__"] : []),
		];

		const propRectById = new Map<string, RectBox>();
		const sectionGroupBoxById = new Map<string, RectBox>();
		const rightStartX = routeGroupBox.x + routeGroupBox.width + 140;
		let cursorY = 0;

		for (const bKey of orderedBucketKeys) {
			const memberPropIds = buckets.get(bKey)!;
			const memberSet = new Set(memberPropIds);
			const internalImpIds = new Set(
				multiChains
					.filter((c) => memberSet.has(c.conclusion) && c.premises.every((pid) => memberSet.has(pid)))
					.map((c) => c.id),
			);
			const localBoxes = layoutDepthSubset(memberPropIds, propById, liveChains, internalImpIds);
			const rawGrp = computeGroupBoundingBox(`grp:sec:${bKey}`, Array.from(localBoxes.values()));
			const dx = rightStartX - rawGrp.x;
			const dy = cursorY - rawGrp.y;
			for (const [id, box] of localBoxes.entries()) {
				box.x += dx;
				box.y += dy;
				propRectById.set(id, box);
			}
			const grpBox: RectBox = {
				id: `grp:sec:${bKey}`,
				x: rightStartX,
				y: cursorY,
				width: rawGrp.width,
				height: rawGrp.height,
			};
			sectionGroupBoxById.set(bKey, grpBox);
			const secLabel =
				bKey === "__other__"
					? "论文核心原子笔记"
					: `${stageTitleById.get(bKey)!} · 原子笔记`;
			groupNodes.push({
				id: grpBox.id,
				type: "group",
				label: secLabel,
				x: grpBox.x,
				y: grpBox.y,
				width: grpBox.width,
				height: grpBox.height,
				color: groupColorForKey(bKey),
			});
			cursorY += grpBox.height + GROUP_GAP;

			// Link reading-route stage to its corresponding atomic-note section group
			const stageBox = stageRectById.get(bKey);
			if (stageBox) {
				edges.push({
					id: `edge:sec:${bKey}`,
					fromNode: stageBox.id,
					fromSide: "right",
					fromEnd: "none",
					toNode: grpBox.id,
					toSide: "left",
					toEnd: "arrow",
					color: "6",
				});
			}
		}

		// Cross-section multi-premise confluence nodes sit outside all group boxes
		const crossImpBoxes: RectBox[] = [];
		for (const c of multiChains) {
			if (propRectById.has(c.id)) continue;
			const impBox = buildMidpointConfluenceRect(c, propRectById);
			propRectById.set(c.id, impBox);
			crossImpBoxes.push(impBox);
		}
		if (crossImpBoxes.length > 0) {
			resolveMovablesAgainstObstacles(
				crossImpBoxes,
				[routeGroupBox, ...sectionGroupBoxById.values()],
				NODE_GAP,
			);
		}

		appendPropositionFileNodes(contentNodes, propositions, propRectById);
		appendChainEdgesAndImpNodes(contentNodes, edges, liveChains, propRectById);
	}

	return {
		nodes: [...groupNodes, ...contentNodes],
		edges,
	};
}


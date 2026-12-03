export type FigureStageBounds = { width: number; height: number };
export type FigureStageFrame = { x: number; y: number; width: number; height: number };
export type FigureStageResizeEdge = "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "nw";

export const FIGURE_STAGE_BOUNDS_STORAGE_KEY = "lh-paper-figure-stage-bounds";

const EDGE = 8;
export const FIGURE_STAGE_DEFAULT_WIDTH = 440;
export const FIGURE_STAGE_DEFAULT_HEIGHT = 340;
export const FIGURE_STAGE_MIN_WIDTH = 300;
export const FIGURE_STAGE_MIN_HEIGHT = 220;

export function fitFigureStageFrame(frame: FigureStageFrame, bounds: FigureStageBounds): FigureStageFrame {
	const maxWidth = Math.max(0, bounds.width - 2 * EDGE);
	const maxHeight = Math.max(0, bounds.height - 2 * EDGE);
	const minWidth = Math.min(FIGURE_STAGE_MIN_WIDTH, maxWidth);
	const minHeight = Math.min(FIGURE_STAGE_MIN_HEIGHT, maxHeight);
	const width = Math.min(maxWidth, Math.max(minWidth, Math.round(frame.width)));
	const height = Math.min(maxHeight, Math.max(minHeight, Math.round(frame.height)));
	const maxX = Math.max(EDGE, bounds.width - width - EDGE);
	const maxY = Math.max(EDGE, bounds.height - height - EDGE);
	const x = Math.max(EDGE, Math.min(Math.round(frame.x), maxX));
	const y = Math.max(EDGE, Math.min(Math.round(frame.y), maxY));
	return { x, y, width, height };
}

export function clampFigureStageDrag(
	at: { x: number; y: number },
	size: { width: number; height: number },
	bounds: FigureStageBounds,
): { x: number; y: number } {
	const maxX = Math.max(EDGE, bounds.width - size.width - EDGE);
	const maxY = Math.max(EDGE, bounds.height - size.height - EDGE);
	return {
		x: Math.max(EDGE, Math.min(Math.round(at.x), maxX)),
		y: Math.max(EDGE, Math.min(Math.round(at.y), maxY)),
	};
}

export function defaultFigureStageFrame(bounds: FigureStageBounds): FigureStageFrame {
	const width = Math.min(FIGURE_STAGE_DEFAULT_WIDTH, Math.max(0, bounds.width - 2 * EDGE));
	const height = Math.min(FIGURE_STAGE_DEFAULT_HEIGHT, Math.max(0, bounds.height - 2 * EDGE));
	const x = Math.max(EDGE, bounds.width - width - EDGE);
	const y = Math.max(EDGE, Math.min(48, bounds.height - height - EDGE));
	return fitFigureStageFrame({ x, y, width, height }, bounds);
}

export function maximizedFigureStageFrame(bounds: FigureStageBounds): FigureStageFrame {
	return {
		x: EDGE,
		y: EDGE,
		width: Math.max(0, bounds.width - 2 * EDGE),
		height: Math.max(0, bounds.height - 2 * EDGE),
	};
}

export function resizeFigureStage(
	frame: FigureStageFrame,
	edge: FigureStageResizeEdge,
	travel: { x: number; y: number },
	bounds: FigureStageBounds,
): FigureStageFrame {
	const start = fitFigureStageFrame(frame, bounds);
	const minWidth = Math.min(FIGURE_STAGE_MIN_WIDTH, Math.max(0, bounds.width - 2 * EDGE));
	const minHeight = Math.min(FIGURE_STAGE_MIN_HEIGHT, Math.max(0, bounds.height - 2 * EDGE));
	let left = start.x;
	let right = start.x + start.width;
	let top = start.y;
	let bottom = start.y + start.height;
	if (edge.includes("w")) left = Math.max(EDGE, Math.min(right - minWidth, left + travel.x));
	if (edge.includes("e")) right = Math.min(bounds.width - EDGE, Math.max(left + minWidth, right + travel.x));
	if (edge.includes("n")) top = Math.max(EDGE, Math.min(bottom - minHeight, top + travel.y));
	if (edge.includes("s")) bottom = Math.min(bounds.height - EDGE, Math.max(top + minHeight, bottom + travel.y));
	return fitFigureStageFrame(
		{ x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) },
		bounds,
	);
}

export function readStoredFigureStageFrame(bounds: FigureStageBounds): FigureStageFrame {
	try {
		const raw = window.localStorage.getItem(FIGURE_STAGE_BOUNDS_STORAGE_KEY);
		if (!raw) return defaultFigureStageFrame(bounds);
		const parsed = JSON.parse(raw) as Partial<FigureStageFrame> | null;
		if (
			!parsed ||
			typeof parsed.x !== "number" ||
			typeof parsed.y !== "number" ||
			typeof parsed.width !== "number" ||
			typeof parsed.height !== "number" ||
			!Number.isFinite(parsed.x) ||
			!Number.isFinite(parsed.y) ||
			!Number.isFinite(parsed.width) ||
			!Number.isFinite(parsed.height)
		) {
			return defaultFigureStageFrame(bounds);
		}
		return fitFigureStageFrame(
			{ x: parsed.x, y: parsed.y, width: parsed.width, height: parsed.height },
			bounds,
		);
	} catch {
		return defaultFigureStageFrame(bounds);
	}
}

export function writeStoredFigureStageFrame(frame: FigureStageFrame): void {
	try {
		window.localStorage.setItem(FIGURE_STAGE_BOUNDS_STORAGE_KEY, JSON.stringify(frame));
	} catch {
		// Ignore storage failures
	}
}

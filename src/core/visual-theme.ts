import type { RenderedMode, ThemeColors } from "./themes.ts";

export interface VisualThemePalette {
	bg: string;
	surface: string;
	border: string;
	fg: string;
	muted: string;
	edge: string;
	accent: string;
	accentSoft: string;
	mutedSoft: string;
	success: string;
	successSoft: string;
	warn: string;
	warnSoft: string;
}

export function resolveVisualThemePalette(mode: RenderedMode, colors?: Partial<ThemeColors>): VisualThemePalette {
	if (mode === "dark") {
		return {
			bg: colors?.background ?? "#14161a",
			surface: colors?.surface ?? "#1e222a",
			border: colors?.border ?? "#3b4252",
			fg: colors?.text ?? "#e5e9f0",
			muted: colors?.textMuted ?? "#9aa5b5",
			edge: colors?.textMuted ?? "#94a3b8",
			accent: colors?.accent ?? "#60a5fa",
			accentSoft: "#1e3a5f",
			mutedSoft: "#262b35",
			success: colors?.success ?? "#4ade80",
			successSoft: "#143322",
			warn: colors?.warning ?? "#fbbf24",
			warnSoft: "#3a2810",
		};
	}
	return {
		bg: colors?.background ?? "#ffffff",
		surface: colors?.surface ?? "#f8fafc",
		border: colors?.border ?? "#94a3b8",
		fg: colors?.text ?? "#0f172a",
		muted: colors?.textMuted ?? "#475569",
		edge: colors?.textMuted ?? "#64748b",
		accent: colors?.accent ?? "#2563eb",
		accentSoft: "#eff6ff",
		mutedSoft: "#f1f5f9",
		success: colors?.success ?? "#16a34a",
		successSoft: "#ecfdf5",
		warn: colors?.warning ?? "#d97706",
		warnSoft: "#fffbeb",
	};
}

export function visualThemeCssVars(p: VisualThemePalette): string {
	return `:root{--lh-bg:${p.bg};--lh-surface:${p.surface};--lh-border:${p.border};--lh-fg:${p.fg};--lh-muted:${p.muted};--lh-edge:${p.edge};--lh-accent:${p.accent};--lh-accent-soft:${p.accentSoft};--lh-muted-soft:${p.mutedSoft};--lh-success:${p.success};--lh-success-soft:${p.successSoft};--lh-warn:${p.warn};--lh-warn-soft:${p.warnSoft};}`;
}

/** Inject semantic CSS variables into an SVG root so data-URI <img> documents
 *  and fullscreen overlays natively follow LearnHarness's light/dark theme. */
export function applyVisualThemeToSvg(svg: string, mode: RenderedMode, colors?: Partial<ThemeColors>): string {
	const css = visualThemeCssVars(resolveVisualThemePalette(mode, colors));
	const styleTag = `<style data-lh-theme="1">${css}</style>`;
	const openTagMatch = /<svg\b[^>]*>/i.exec(svg);
	if (!openTagMatch) return svg;
	const insertAt = openTagMatch.index + openTagMatch[0].length;
	return `${svg.slice(0, insertAt)}${styleTag}${svg.slice(insertAt)}`;
}

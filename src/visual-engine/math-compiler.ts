import type { MathVisualSpec, VisualNodeTone } from "../core/contracts/jobs.ts";
import { renderKatexToSvgGroup, validateKatexFormula } from "./katex-svg.ts";
import { compileMathExpression, type MathEvaluator } from "./math-expr.ts";

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function toneStroke(tone: VisualNodeTone | undefined): string {
	switch (tone) {
		case "accent":
			return "var(--lh-accent, #2563eb)";
		case "success":
			return "var(--lh-success, #16a34a)";
		case "warn":
			return "var(--lh-warn, #d97706)";
		case "muted":
			return "var(--lh-muted, #64748b)";
		default:
			return "var(--lh-fg, #0f172a)";
	}
}

function isValidRange(r: unknown): r is [number, number] {
	return Array.isArray(r) && r.length === 2 && typeof r[0] === "number" && typeof r[1] === "number" && Number.isFinite(r[0]) && Number.isFinite(r[1]) && r[1] > r[0];
}

function checkLabelFormula(tex: string | undefined, context: string, errors: string[]): void {
	if (!tex) return;
	const err = validateKatexFormula(tex);
	if (err) errors.push(`${context} KaTeX/LaTeX error: ${err}`);
}

export function validateMathSpec(spec: Partial<MathVisualSpec>): string[] {
	const errors: string[] = [];
	if (!isValidRange(spec.xRange)) {
		errors.push("Math spec requires xRange: [min, max] with min < max.");
	}
	if (!isValidRange(spec.yRange)) {
		errors.push("Math spec requires yRange: [min, max] with min < max.");
	}
	checkLabelFormula(spec.xMathLabel, "xMathLabel", errors);
	checkLabelFormula(spec.yMathLabel, "yMathLabel", errors);

	const hasAnyPrimitive =
		(spec.curves?.length ?? 0) > 0 ||
		(spec.parametricCurves?.length ?? 0) > 0 ||
		(spec.tangents?.length ?? 0) > 0 ||
		(spec.shadedAreas?.length ?? 0) > 0 ||
		(spec.vectors?.length ?? 0) > 0 ||
		(spec.points?.length ?? 0) > 0 ||
		(spec.labels?.length ?? 0) > 0;
	if (!hasAnyPrimitive) {
		errors.push("Math spec must include at least one curve, parametricCurve, tangent, shadedArea, vector, point, or label.");
	}

	for (const [idx, c] of (spec.curves ?? []).entries()) {
		if (!c || typeof c.expr !== "string") {
			errors.push(`Curve ${idx} requires a string expr.`);
			continue;
		}
		try {
			compileMathExpression(c.expr, ["x"]);
		} catch (err) {
			errors.push(`Curve ${idx} expr error: ${err instanceof Error ? err.message : String(err)}`);
		}
		if (c.domain !== undefined && !isValidRange(c.domain)) {
			errors.push(`Curve ${idx} domain must be [min, max] with min < max.`);
		}
		checkLabelFormula(c.mathLabel, `Curve ${idx} mathLabel`, errors);
	}

	for (const [idx, pc] of (spec.parametricCurves ?? []).entries()) {
		if (!pc || typeof pc.xExpr !== "string" || typeof pc.yExpr !== "string") {
			errors.push(`Parametric curve ${idx} requires xExpr and yExpr strings.`);
			continue;
		}
		try {
			compileMathExpression(pc.xExpr, ["t"]);
		} catch (err) {
			errors.push(`Parametric curve ${idx} xExpr error: ${err instanceof Error ? err.message : String(err)}`);
		}
		try {
			compileMathExpression(pc.yExpr, ["t"]);
		} catch (err) {
			errors.push(`Parametric curve ${idx} yExpr error: ${err instanceof Error ? err.message : String(err)}`);
		}
		if (!isValidRange(pc.tRange)) {
			errors.push(`Parametric curve ${idx} requires tRange: [tMin, tMax] with tMin < tMax.`);
		}
		checkLabelFormula(pc.mathLabel, `Parametric curve ${idx} mathLabel`, errors);
	}

	for (const [idx, t] of (spec.tangents ?? []).entries()) {
		if (typeof t?.x0 !== "number" || !Number.isFinite(t.x0)) {
			errors.push(`Tangent ${idx} requires a finite number x0.`);
		}
		if (t.slope === undefined && (t.curveIndex === undefined || !spec.curves?.[t.curveIndex])) {
			errors.push(`Tangent ${idx} must specify slope or a valid curveIndex.`);
		}
		checkLabelFormula(t.mathLabel, `Tangent ${idx} mathLabel`, errors);
	}

	for (const [idx, a] of (spec.shadedAreas ?? []).entries()) {
		if (!isValidRange(a?.xRange)) {
			errors.push(`Shaded area ${idx} requires xRange: [min, max] with min < max.`);
		}
		const cIdx = a?.curveIndex ?? 0;
		if (!spec.curves?.[cIdx]) {
			errors.push(`Shaded area ${idx} references missing curveIndex ${cIdx}.`);
		}
		checkLabelFormula(a?.mathLabel, `Shaded area ${idx} mathLabel`, errors);
	}

	for (const [idx, v] of (spec.vectors ?? []).entries()) {
		if (!Array.isArray(v?.from) || v.from.length !== 2 || !Array.isArray(v?.to) || v.to.length !== 2) {
			errors.push(`Vector ${idx} requires from: [x, y] and to: [x, y].`);
		}
		checkLabelFormula(v?.mathLabel, `Vector ${idx} mathLabel`, errors);
	}

	for (const [idx, p] of (spec.points ?? []).entries()) {
		if (typeof p?.x !== "number" || !Number.isFinite(p.x) || typeof p?.y !== "number" || !Number.isFinite(p.y)) {
			errors.push(`Point ${idx} requires finite numeric x and y.`);
		}
		checkLabelFormula(p?.mathLabel, `Point ${idx} mathLabel`, errors);
	}

	for (const [idx, l] of (spec.labels ?? []).entries()) {
		if (typeof l?.x !== "number" || !Number.isFinite(l.x) || typeof l?.y !== "number" || !Number.isFinite(l.y)) {
			errors.push(`Label ${idx} requires finite numeric x and y.`);
		}
		checkLabelFormula(l?.math, `Label ${idx} math`, errors);
	}

	return errors;
}

function niceStep(span: number, targetTicks = 6): number {
	const raw = span / Math.max(2, targetTicks);
	const mag = Math.pow(10, Math.floor(Math.log10(raw)));
	const norm = raw / mag;
	if (norm < 1.5) return 1 * mag;
	if (norm < 3.5) return 2 * mag;
	if (norm < 7.5) return 5 * mag;
	return 10 * mag;
}

function formatTick(val: number): string {
	if (Math.abs(val) < 1e-10) return "0";
	const rounded = Math.round(val * 10000) / 10000;
	return String(rounded);
}

function renderLabel(
	text: string | undefined,
	math: string | undefined,
	px: number,
	py: number,
	fill: string,
	anchor: "start" | "middle" | "end" = "start",
	fontSize = 13,
): string {
	if (math) {
		return renderKatexToSvgGroup(math, px, py, { fontSize, fill, anchor }).svg;
	}
	if (text) {
		return `<text x="${px.toFixed(1)}" y="${py.toFixed(1)}" text-anchor="${anchor}" font-size="${fontSize}" font-weight="500" fill="${fill}" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif">${escapeXml(text)}</text>`;
	}
	return "";
}

export function compileMathToSvg(spec: MathVisualSpec): { svg: string; width: number; height: number } {
	const width = Math.round(spec.width ?? 640);
	const height = Math.round(spec.height ?? 420);
	const titleHeight = spec.title ? 34 : 0;
	const padL = 54;
	const padR = 36;
	const padT = 26 + titleHeight;
	const padB = 42;
	const plotW = Math.max(120, width - padL - padR);
	const plotH = Math.max(120, height - padT - padB);

	const [xMin, xMax] = spec.xRange;
	const [yMin, yMax] = spec.yRange;

	let scaleX = plotW / (xMax - xMin);
	let scaleY = plotH / (yMax - yMin);
	let offsetX = padL;
	let offsetY = padT;
	let effectiveW = plotW;
	let effectiveH = plotH;

	if (spec.equalAspect) {
		const s = Math.min(scaleX, scaleY);
		scaleX = s;
		scaleY = s;
		effectiveW = (xMax - xMin) * s;
		effectiveH = (yMax - yMin) * s;
		offsetX = padL + (plotW - effectiveW) / 2;
		offsetY = padT + (plotH - effectiveH) / 2;
	}

	const toPxX = (x: number) => offsetX + (x - xMin) * scaleX;
	const toPxY = (y: number) => offsetY + effectiveH - (y - yMin) * scaleY;
	const clampPxY = (y: number) => Math.max(offsetY - 20, Math.min(offsetY + effectiveH + 20, toPxY(y)));

	const parts: string[] = [];
	parts.push(
		`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
	);
	parts.push(
		`<defs>` +
			`<clipPath id="lh-math-clip"><rect x="${offsetX.toFixed(1)}" y="${offsetY.toFixed(1)}" width="${effectiveW.toFixed(1)}" height="${effectiveH.toFixed(1)}"/></clipPath>` +
			`<marker id="lh-axis-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--lh-fg, #0f172a)"/></marker>` +
			`<marker id="lh-vec-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 9 5 L 0 9 z" fill="context-stroke"/></marker>` +
		`</defs>`,
	);
	parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="var(--lh-bg, #ffffff)"/>`);

	if (spec.title) {
		parts.push(
			`<text x="${(width / 2).toFixed(1)}" y="24" text-anchor="middle" font-size="15" font-weight="600" fill="var(--lh-fg, #0f172a)" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif">${escapeXml(spec.title)}</text>`,
		);
	}

	// Grid & ticks
	const xStep = niceStep(xMax - xMin);
	const yStep = niceStep(yMax - yMin);
	const xAxisPxY = yMin <= 0 && yMax >= 0 ? toPxY(0) : offsetY + effectiveH;
	const yAxisPxX = xMin <= 0 && xMax >= 0 ? toPxX(0) : offsetX;

	const showGrid = spec.grid !== false;
	const startX = Math.ceil(xMin / xStep) * xStep;
	for (let x = startX; x <= xMax + xStep * 1e-6; x += xStep) {
		const px = toPxX(x);
		if (showGrid) {
			parts.push(
				`<line x1="${px.toFixed(1)}" y1="${offsetY.toFixed(1)}" x2="${px.toFixed(1)}" y2="${(offsetY + effectiveH).toFixed(1)}" stroke="var(--lh-border, #cbd5e1)" stroke-width="0.7" stroke-dasharray="3 3" opacity="0.55"/>`,
			);
		}
		parts.push(
			`<line x1="${px.toFixed(1)}" y1="${(xAxisPxY - 3).toFixed(1)}" x2="${px.toFixed(1)}" y2="${(xAxisPxY + 3).toFixed(1)}" stroke="var(--lh-fg, #0f172a)" stroke-width="1"/>`,
		);
		if (Math.abs(x) > 1e-10 || !(xMin <= 0 && xMax >= 0 && yMin <= 0 && yMax >= 0)) {
			parts.push(
				`<text x="${px.toFixed(1)}" y="${(xAxisPxY + 15).toFixed(1)}" text-anchor="middle" font-size="11" fill="var(--lh-muted, #475569)" font-family="system-ui, sans-serif">${formatTick(x)}</text>`,
			);
		}
	}

	const startY = Math.ceil(yMin / yStep) * yStep;
	for (let y = startY; y <= yMax + yStep * 1e-6; y += yStep) {
		const py = toPxY(y);
		if (showGrid) {
			parts.push(
				`<line x1="${offsetX.toFixed(1)}" y1="${py.toFixed(1)}" x2="${(offsetX + effectiveW).toFixed(1)}" y2="${py.toFixed(1)}" stroke="var(--lh-border, #cbd5e1)" stroke-width="0.7" stroke-dasharray="3 3" opacity="0.55"/>`,
			);
		}
		parts.push(
			`<line x1="${(yAxisPxX - 3).toFixed(1)}" y1="${py.toFixed(1)}" x2="${(yAxisPxX + 3).toFixed(1)}" y2="${py.toFixed(1)}" stroke="var(--lh-fg, #0f172a)" stroke-width="1"/>`,
		);
		if (Math.abs(y) > 1e-10 || !(xMin <= 0 && xMax >= 0 && yMin <= 0 && yMax >= 0)) {
			parts.push(
				`<text x="${(yAxisPxX - 7).toFixed(1)}" y="${(py + 3.5).toFixed(1)}" text-anchor="end" font-size="11" fill="var(--lh-muted, #475569)" font-family="system-ui, sans-serif">${formatTick(y)}</text>`,
			);
		}
	}

	// Axes
	parts.push(
		`<line x1="${offsetX.toFixed(1)}" y1="${xAxisPxY.toFixed(1)}" x2="${(offsetX + effectiveW + 10).toFixed(1)}" y2="${xAxisPxY.toFixed(1)}" stroke="var(--lh-fg, #0f172a)" stroke-width="1.4" marker-end="url(#lh-axis-arrow)"/>`,
	);
	parts.push(
		`<line x1="${yAxisPxX.toFixed(1)}" y1="${(offsetY + effectiveH).toFixed(1)}" x2="${yAxisPxX.toFixed(1)}" y2="${(offsetY - 10).toFixed(1)}" stroke="var(--lh-fg, #0f172a)" stroke-width="1.4" marker-end="url(#lh-axis-arrow)"/>`,
	);

	// Axis labels
	if (spec.xLabel || spec.xMathLabel) {
		parts.push(
			renderLabel(spec.xLabel, spec.xMathLabel, offsetX + effectiveW + 14, xAxisPxY + 4, "var(--lh-fg, #0f172a)", "start", 13),
		);
	}
	if (spec.yLabel || spec.yMathLabel) {
		parts.push(
			renderLabel(spec.yLabel, spec.yMathLabel, yAxisPxX + 8, offsetY - 10, "var(--lh-fg, #0f172a)", "start", 13),
		);
	}

	const evaluators: MathEvaluator[] = (spec.curves ?? []).map((c) => compileMathExpression(c.expr, ["x"]));

	// Shaded areas (drawn inside clip)
	const clipped: string[] = [];
	for (const area of spec.shadedAreas ?? []) {
		const upperFn = evaluators[area.curveIndex ?? 0];
		if (!upperFn) continue;
		const lowerFn = area.lowerCurveIndex !== undefined ? evaluators[area.lowerCurveIndex] : undefined;
		const [aMin, aMax] = area.xRange;
		const samples = 120;
		const upperPts: string[] = [];
		const lowerPts: string[] = [];
		for (let i = 0; i <= samples; i++) {
			const x = aMin + ((aMax - aMin) * i) / samples;
			const yTop = upperFn({ x });
			const yBot = lowerFn ? lowerFn({ x }) : 0;
			if (!Number.isFinite(yTop) || !Number.isFinite(yBot)) continue;
			upperPts.push(`${toPxX(x).toFixed(1)} ${clampPxY(yTop).toFixed(1)}`);
			lowerPts.unshift(`${toPxX(x).toFixed(1)} ${clampPxY(yBot).toFixed(1)}`);
		}
		if (upperPts.length >= 2) {
			const stroke = toneStroke(area.tone ?? "accent");
			const d = `M ${upperPts[0]} L ${upperPts.slice(1).join(" L ")} L ${lowerPts.join(" L ")} Z`;
			clipped.push(`<path d="${d}" fill="${stroke}" opacity="0.2" stroke="none"/>`);
		}
	}

	// Explicit curves
	const curveLabels: string[] = [];
	for (const [idx, curve] of (spec.curves ?? []).entries()) {
		const fn = evaluators[idx]!;
		const [dMin, dMax] = curve.domain ?? spec.xRange;
		const samples = 240;
		const segments: string[] = [];
		let current: string[] = [];
		let prevPy: number | null = null;
		for (let i = 0; i <= samples; i++) {
			const x = dMin + ((dMax - dMin) * i) / samples;
			const y = fn({ x });
			if (!Number.isFinite(y)) {
				if (current.length >= 2) segments.push(`M ${current.join(" L ")}`);
				current = [];
				prevPy = null;
				continue;
			}
			const py = toPxY(y);
			if (prevPy !== null && Math.abs(py - prevPy) > effectiveH * 0.9) {
				if (current.length >= 2) segments.push(`M ${current.join(" L ")}`);
				current = [];
			}
			current.push(`${toPxX(x).toFixed(1)} ${py.toFixed(1)}`);
			prevPy = py;
		}
		if (current.length >= 2) segments.push(`M ${current.join(" L ")}`);
		if (segments.length > 0) {
			const stroke = toneStroke(curve.tone ?? "accent");
			const dash = curve.style === "dashed" ? ' stroke-dasharray="6 4"' : "";
			clipped.push(`<path d="${segments.join(" ")}" fill="none" stroke="${stroke}" stroke-width="2.2"${dash}/>`);
		}
		if (curve.label || curve.mathLabel) {
			const lx = dMin + (dMax - dMin) * 0.72;
			const ly = fn({ x: lx });
			if (Number.isFinite(ly)) {
				curveLabels.push(
					renderLabel(curve.label, curve.mathLabel, toPxX(lx) + 6, Math.max(offsetY + 14, Math.min(offsetY + effectiveH - 10, toPxY(ly) - 8)), toneStroke(curve.tone ?? "accent"), "start", 12),
				);
			}
		}
	}

	// Parametric curves
	for (const pc of spec.parametricCurves ?? []) {
		const xFn = compileMathExpression(pc.xExpr, ["t"]);
		const yFn = compileMathExpression(pc.yExpr, ["t"]);
		const [tMin, tMax] = pc.tRange;
		const samples = 240;
		const pts: string[] = [];
		for (let i = 0; i <= samples; i++) {
			const t = tMin + ((tMax - tMin) * i) / samples;
			const x = xFn({ t });
			const y = yFn({ t });
			if (Number.isFinite(x) && Number.isFinite(y)) {
				pts.push(`${toPxX(x).toFixed(1)} ${toPxY(y).toFixed(1)}`);
			}
		}
		if (pts.length >= 2) {
			const stroke = toneStroke(pc.tone ?? "muted");
			const dash = pc.style === "dashed" ? ' stroke-dasharray="6 4"' : "";
			clipped.push(`<path d="M ${pts.join(" L ")}" fill="none" stroke="${stroke}" stroke-width="2"${dash}/>`);
		}
		if (pc.label || pc.mathLabel) {
			const tMid = (tMin + tMax) / 2;
			const lx = xFn({ t: tMid });
			const ly = yFn({ t: tMid });
			if (Number.isFinite(lx) && Number.isFinite(ly)) {
				curveLabels.push(renderLabel(pc.label, pc.mathLabel, toPxX(lx) + 6, toPxY(ly) - 8, toneStroke(pc.tone ?? "muted"), "start", 12));
			}
		}
	}

	// Tangents
	for (const t of spec.tangents ?? []) {
		const fn = t.curveIndex !== undefined ? evaluators[t.curveIndex] : undefined;
		const y0 = t.y0 ?? (fn ? fn({ x: t.x0 }) : 0);
		let slope = t.slope;
		if (slope === undefined && fn) {
			const h = (xMax - xMin) * 1e-4;
			slope = (fn({ x: t.x0 + h }) - fn({ x: t.x0 - h })) / (2 * h);
		}
		if (!Number.isFinite(y0) || slope === undefined || !Number.isFinite(slope)) continue;
		const halfSpan = (t.length ?? (xMax - xMin) * 0.35) / 2;
		const x1 = t.x0 - halfSpan;
		const x2 = t.x0 + halfSpan;
		const y1 = y0 + slope * (x1 - t.x0);
		const y2 = y0 + slope * (x2 - t.x0);
		const stroke = toneStroke(t.tone ?? "warn");
		clipped.push(
			`<line x1="${toPxX(x1).toFixed(1)}" y1="${toPxY(y1).toFixed(1)}" x2="${toPxX(x2).toFixed(1)}" y2="${toPxY(y2).toFixed(1)}" stroke="${stroke}" stroke-width="1.8" stroke-dasharray="5 3"/>`,
		);
		clipped.push(`<circle cx="${toPxX(t.x0).toFixed(1)}" cy="${toPxY(y0).toFixed(1)}" r="3.5" fill="${stroke}"/>`);
		if (t.label || t.mathLabel) {
			curveLabels.push(renderLabel(t.label, t.mathLabel, toPxX(x2) + 4, toPxY(y2) - 6, stroke, "start", 12));
		}
	}

	// Vectors
	for (const v of spec.vectors ?? []) {
		const [x1, y1] = v.from;
		const [x2, y2] = v.to;
		const stroke = toneStroke(v.tone ?? "success");
		clipped.push(
			`<line x1="${toPxX(x1).toFixed(1)}" y1="${toPxY(y1).toFixed(1)}" x2="${toPxX(x2).toFixed(1)}" y2="${toPxY(y2).toFixed(1)}" stroke="${stroke}" stroke-width="2.2" marker-end="url(#lh-vec-arrow)"/>`,
		);
		if (v.label || v.mathLabel) {
			const mx = (toPxX(x1) + toPxX(x2)) / 2;
			const my = (toPxY(y1) + toPxY(y2)) / 2;
			curveLabels.push(renderLabel(v.label, v.mathLabel, mx + 6, my - 6, stroke, "start", 12));
		}
	}

	parts.push(`<g clip-path="url(#lh-math-clip)">${clipped.join("")}</g>`);
	parts.push(curveLabels.join(""));

	// Shaded area labels
	for (const area of spec.shadedAreas ?? []) {
		if (!area.label && !area.mathLabel) continue;
		const upperFn = evaluators[area.curveIndex ?? 0];
		if (!upperFn) continue;
		const mx = (area.xRange[0] + area.xRange[1]) / 2;
		const my = upperFn({ x: mx }) / 2;
		if (Number.isFinite(my)) {
			parts.push(renderLabel(area.label, area.mathLabel, toPxX(mx), toPxY(my), toneStroke(area.tone ?? "accent"), "middle", 12));
		}
	}

	// Key points
	for (const p of spec.points ?? []) {
		const stroke = toneStroke(p.tone ?? "warn");
		const px = toPxX(p.x);
		const py = toPxY(p.y);
		parts.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="4" fill="${stroke}" stroke="var(--lh-bg, #ffffff)" stroke-width="1.5"/>`);
		if (p.label || p.mathLabel) {
			parts.push(renderLabel(p.label, p.mathLabel, px + 7, py - 7, stroke, "start", 12));
		}
	}

	// Standalone labels
	for (const l of spec.labels ?? []) {
		parts.push(renderLabel(l.text, l.math, toPxX(l.x), toPxY(l.y), toneStroke(l.tone), "start", 13));
	}

	parts.push("</svg>");
	return { svg: parts.join(""), width, height };
}

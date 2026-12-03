import katex from "katex";

interface MmlNode {
	tag: string;
	attrs: Record<string, string>;
	children: MmlNode[];
	text: string;
}

function decodeXmlEntities(s: string): string {
	return s
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
		.replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)));
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function parseMathMl(xml: string): MmlNode | null {
	const mathStart = xml.indexOf("<math");
	if (mathStart === -1) return null;
	const mathEnd = xml.lastIndexOf("</math>");
	const slice = mathEnd !== -1 ? xml.slice(mathStart, mathEnd + 7) : xml.slice(mathStart);

	const root: MmlNode = { tag: "root", attrs: {}, children: [], text: "" };
	const stack: MmlNode[] = [root];
	const tokenRe = /<\/?([A-Za-z0-9:_-]+)([^>]*?)(\/?)>|([^<]+)/g;
	let match: RegExpExecArray | null;
	while ((match = tokenRe.exec(slice)) !== null) {
		if (match[4] !== undefined) {
			const top = stack[stack.length - 1];
			if (top) top.text += decodeXmlEntities(match[4]);
			continue;
		}
		const full = match[0]!;
		const tag = match[1]!;
		const attrStr = match[2] ?? "";
		const selfClosing = match[3] === "/";
		if (full.startsWith("</")) {
			if (stack.length > 1) stack.pop();
			continue;
		}
		const attrs: Record<string, string> = {};
		for (const am of attrStr.matchAll(/([A-Za-z0-9:_-]+)="([^"]*)"/g)) {
			attrs[am[1]!] = decodeXmlEntities(am[2]!);
		}
		const node: MmlNode = { tag, attrs, children: [], text: "" };
		stack[stack.length - 1]?.children.push(node);
		if (!selfClosing) stack.push(node);
	}
	return root.children[0] ?? null;
}

interface BoxRender {
	svg: string;
	width: number;
	height: number;
	baseline: number;
}

function textWidth(text: string, fontSize: number): number {
	let w = 0;
	for (const ch of text) {
		const code = ch.codePointAt(0) ?? 0;
		w += code > 0x2e7f ? fontSize * 0.95 : fontSize * 0.56;
	}
	return Math.max(fontSize * 0.35, w);
}

function renderMmlNode(node: MmlNode, fontSize: number, fill: string): BoxRender {
	const tag = node.tag;

	if (tag === "math" || tag === "semantics" || tag === "mrow" || tag === "mstyle" || tag === "mpadded") {
		const kids = node.children.filter((c) => c.tag !== "annotation");
		if (kids.length === 0) {
			const t = node.text.trim();
			if (!t) return { svg: "", width: 0, height: fontSize, baseline: fontSize * 0.78 };
			const w = textWidth(t, fontSize);
			return {
				svg: `<text x="0" y="${(fontSize * 0.78).toFixed(1)}" font-size="${fontSize}" fill="${fill}" font-family="'KaTeX_Main', 'Times New Roman', serif">${escapeXml(t)}</text>`,
				width: w,
				height: fontSize * 1.1,
				baseline: fontSize * 0.78,
			};
		}
		const rendered = kids.map((k) => renderMmlNode(k, fontSize, fill));
		const baseline = Math.max(...rendered.map((r) => r.baseline), fontSize * 0.78);
		const below = Math.max(...rendered.map((r) => r.height - r.baseline), fontSize * 0.25);
		let x = 0;
		const parts: string[] = [];
		for (const r of rendered) {
			const dy = baseline - r.baseline;
			parts.push(`<g transform="translate(${x.toFixed(1)},${dy.toFixed(1)})">${r.svg}</g>`);
			x += r.width + fontSize * 0.08;
		}
		const totalW = Math.max(0, x - (rendered.length > 0 ? fontSize * 0.08 : 0));
		return { svg: parts.join(""), width: totalW, height: baseline + below, baseline };
	}

	if (tag === "mi" || tag === "mn" || tag === "mo" || tag === "mtext" || tag === "mspace") {
		const t = node.text;
		if (tag === "mspace" || !t) {
			return { svg: "", width: fontSize * 0.28, height: fontSize, baseline: fontSize * 0.78 };
		}
		const isItalic = tag === "mi" && t.length === 1 && /[A-Za-z]/.test(t) && node.attrs.mathvariant !== "normal";
		const pad = tag === "mo" ? fontSize * 0.14 : 0;
		const w = textWidth(t, fontSize) + pad * 2;
		const baseline = fontSize * 0.78;
		const style = isItalic ? ' font-style="italic"' : "";
		return {
			svg: `<text x="${pad.toFixed(1)}" y="${baseline.toFixed(1)}" font-size="${fontSize}"${style} fill="${fill}" font-family="'KaTeX_Main', 'Times New Roman', Georgia, serif">${escapeXml(t)}</text>`,
			width: w,
			height: fontSize * 1.1,
			baseline,
		};
	}

	if (tag === "msup" && node.children.length >= 2) {
		const base = renderMmlNode(node.children[0]!, fontSize, fill);
		const sup = renderMmlNode(node.children[1]!, fontSize * 0.7, fill);
		const supRise = fontSize * 0.38;
		const baseline = Math.max(base.baseline, sup.height + supRise * 0.2);
		const totalH = Math.max(baseline + (base.height - base.baseline), sup.height);
		return {
			svg: `<g transform="translate(0,${(baseline - base.baseline).toFixed(1)})">${base.svg}</g><g transform="translate(${(base.width + 1).toFixed(1)},0)">${sup.svg}</g>`,
			width: base.width + sup.width + 2,
			height: totalH,
			baseline,
		};
	}

	if (tag === "msub" && node.children.length >= 2) {
		const base = renderMmlNode(node.children[0]!, fontSize, fill);
		const sub = renderMmlNode(node.children[1]!, fontSize * 0.7, fill);
		const subY = base.baseline + fontSize * 0.15;
		return {
			svg: `${base.svg}<g transform="translate(${(base.width + 1).toFixed(1)},${(subY - sub.baseline * 0.5).toFixed(1)})">${sub.svg}</g>`,
			width: base.width + sub.width + 2,
			height: Math.max(base.height, subY + sub.height * 0.6),
			baseline: base.baseline,
		};
	}

	if (tag === "msubsup" && node.children.length >= 3) {
		const base = renderMmlNode(node.children[0]!, fontSize, fill);
		const sub = renderMmlNode(node.children[1]!, fontSize * 0.68, fill);
		const sup = renderMmlNode(node.children[2]!, fontSize * 0.68, fill);
		const baseline = Math.max(base.baseline, sup.height * 0.9);
		const baseDy = baseline - base.baseline;
		const maxRight = Math.max(sub.width, sup.width);
		return {
			svg: `<g transform="translate(0,${baseDy.toFixed(1)})">${base.svg}</g><g transform="translate(${(base.width + 1).toFixed(1)},0)">${sup.svg}</g><g transform="translate(${(base.width + 1).toFixed(1)},${(baseline + fontSize * 0.08).toFixed(1)})">${sub.svg}</g>`,
			width: base.width + maxRight + 2,
			height: Math.max(baseDy + base.height, baseline + fontSize * 0.08 + sub.height),
			baseline,
		};
	}

	if (tag === "mfrac" && node.children.length >= 2) {
		const num = renderMmlNode(node.children[0]!, fontSize * 0.8, fill);
		const den = renderMmlNode(node.children[1]!, fontSize * 0.8, fill);
		const w = Math.max(num.width, den.width) + 6;
		const barY = num.height + 2;
		const numX = (w - num.width) / 2;
		const denX = (w - den.width) / 2;
		return {
			svg: `<g transform="translate(${numX.toFixed(1)},0)">${num.svg}</g><line x1="1" y1="${barY.toFixed(1)}" x2="${(w - 1).toFixed(1)}" y2="${barY.toFixed(1)}" stroke="${fill}" stroke-width="1.1"/><g transform="translate(${denX.toFixed(1)},${(barY + 3).toFixed(1)})">${den.svg}</g>`,
			width: w,
			height: barY + 3 + den.height,
			baseline: barY + fontSize * 0.28,
		};
	}

	if (tag === "msqrt" && node.children.length >= 1) {
		const inner = renderMmlNode(
			node.children.length === 1 ? node.children[0]! : { tag: "mrow", attrs: {}, children: node.children, text: "" },
			fontSize,
			fill,
		);
		const padL = fontSize * 0.55;
		const w = inner.width + padL + 3;
		const h = inner.height + 4;
		const pathD = `M 1 ${(h * 0.58).toFixed(1)} L ${(padL * 0.45).toFixed(1)} ${(h - 2).toFixed(1)} L ${padL.toFixed(1)} 2 L ${w.toFixed(1)} 2`;
		return {
			svg: `<path d="${pathD}" fill="none" stroke="${fill}" stroke-width="1.2"/><g transform="translate(${(padL + 1).toFixed(1)},3)">${inner.svg}</g>`,
			width: w,
			height: h,
			baseline: inner.baseline + 3,
		};
	}

	if ((tag === "mover" || tag === "munderover") && node.children.length >= 2) {
		const base = renderMmlNode(node.children[0]!, fontSize, fill);
		const over = renderMmlNode(node.children[1]!, fontSize * 0.72, fill);
		const w = Math.max(base.width, over.width);
		const overY = 0;
		const baseY = over.height * 0.65;
		return {
			svg: `<g transform="translate(${((w - over.width) / 2).toFixed(1)},${overY})">${over.svg}</g><g transform="translate(${((w - base.width) / 2).toFixed(1)},${baseY.toFixed(1)})">${base.svg}</g>`,
			width: w,
			height: baseY + base.height,
			baseline: baseY + base.baseline,
		};
	}

	// Fallback: concatenate children
	if (node.children.length > 0) {
		return renderMmlNode({ tag: "mrow", attrs: {}, children: node.children, text: node.text }, fontSize, fill);
	}
	return { svg: "", width: 0, height: fontSize, baseline: fontSize * 0.78 };
}

export function validateKatexFormula(tex: string): string | null {
	try {
		katex.renderToString(tex, { output: "mathml", throwOnError: true, strict: false });
		return null;
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
}

export function renderKatexToSvgGroup(
	tex: string,
	x: number,
	y: number,
	opts: { fontSize?: number; fill?: string; anchor?: "start" | "middle" | "end" } = {},
): { svg: string; width: number; height: number } {
	const fontSize = opts.fontSize ?? 13;
	const fill = opts.fill ?? "var(--lh-fg, #0f172a)";
	const anchor = opts.anchor ?? "start";

	const mmlHtml = katex.renderToString(tex, { output: "mathml", throwOnError: true, strict: false });
	const mmlNode = parseMathMl(mmlHtml);
	const box = mmlNode
		? renderMmlNode(mmlNode, fontSize, fill)
		: {
				svg: `<text x="0" y="${(fontSize * 0.78).toFixed(1)}" font-size="${fontSize}" fill="${fill}">${escapeXml(tex)}</text>`,
				width: textWidth(tex, fontSize),
				height: fontSize * 1.1,
				baseline: fontSize * 0.78,
			};

	const dx = anchor === "middle" ? x - box.width / 2 : anchor === "end" ? x - box.width : x;
	const dy = y - box.baseline;
	return {
		svg: `<g data-katex="1" transform="translate(${dx.toFixed(1)},${dy.toFixed(1)})">${box.svg}</g>`,
		width: box.width,
		height: box.height,
	};
}

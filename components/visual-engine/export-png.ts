"use client";

import { svgImageSource } from "@/components/artifacts/svg-image";

/** Rasterize an SVG string in the browser via Canvas2D and trigger a PNG download. */
export async function downloadSvgAsPng(svg: string, filename = "figure.png", background = "#ffffff"): Promise<void> {
	const normalized = svgImageSource(svg);
	const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(normalized)}`;
	const img = new Image();
	await new Promise<void>((resolve, reject) => {
		img.onload = () => resolve();
		img.onerror = () => reject(new Error("Failed to load SVG for PNG export"));
		img.src = dataUrl;
	});

	const w = Math.max(1, img.naturalWidth || 800);
	const h = Math.max(1, img.naturalHeight || 600);
	const scale = 2;
	const canvas = document.createElement("canvas");
	canvas.width = w * scale;
	canvas.height = h * scale;
	const ctx = canvas.getContext("2d");
	if (!ctx) return;

	ctx.fillStyle = background;
	ctx.fillRect(0, 0, canvas.width, canvas.height);
	ctx.scale(scale, scale);
	ctx.drawImage(img, 0, 0, w, h);

	const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
	if (!blob) return;
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	a.click();
	URL.revokeObjectURL(url);
}

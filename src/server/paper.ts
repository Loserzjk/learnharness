import * as fs from "node:fs/promises";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import { isValidMineruCacheKey, type PaperSessionState } from "../core/index.ts";
import { readMineruCacheEntryMeta } from "../agent/subagents/mineru.ts";
import { resolveSourcePath } from "../agent/tools/fs-shared.ts";

export type PaperCreationResolution =
	| { ok: true; paper: PaperSessionState; defaultTitle: string }
	| { ok: false; status: number; error: string };

function detectTitleFromMarkdown(markdown: string): string | undefined {
	for (const line of markdown.replace(/\r\n/g, "\n").split("\n").slice(0, 60)) {
		const m = /^#\s+(.+?)\s*$/.exec(line.trim());
		if (m?.[1]) return m[1].trim();
	}
	return undefined;
}

export async function resolvePaperCreation(rawPaper: unknown): Promise<PaperCreationResolution> {
	if (!rawPaper || typeof rawPaper !== "object") {
		return { ok: false, status: 400, error: "A paper session requires a main paper selection." };
	}
	const input = rawPaper as { cacheKey?: unknown };
	const cacheKey = typeof input.cacheKey === "string" ? input.cacheKey.trim() : "";
	if (!isValidMineruCacheKey(cacheKey)) {
		return { ok: false, status: 400, error: "Invalid MinerU cache key." };
	}
	const meta = await readMineruCacheEntryMeta(cacheKey);
	if (!meta) {
		return { ok: false, status: 400, error: "Selected MinerU cache entry is missing or invalid." };
	}

	const cacheDir = path.join(/* turbopackIgnore: true */ PATHS.mineruCache, cacheKey);
	const markdownPath = path.join(cacheDir, "markdown.md");
	const pagesJsonPath = path.join(cacheDir, "pages.json");
	const imagesDir = meta.imageFiles.length > 0 ? path.join(cacheDir, "images") : undefined;

	let resolvedMdPath: string;
	try {
		resolvedMdPath = resolveSourcePath(markdownPath);
	} catch (error) {
		return { ok: false, status: 403, error: error instanceof Error ? error.message : String(error) };
	}

	let detectedTitle: string | undefined;
	try {
		const md = await fs.readFile(resolvedMdPath, "utf8");
		detectedTitle = detectTitleFromMarkdown(md);
	} catch {
		/* fallback to filename */
	}

	const firstSource = meta.sourcePaths[0];
	const baseName = firstSource ? path.basename(firstSource, path.extname(firstSource)) : undefined;
	const defaultTitle = detectedTitle || baseName || "Untitled paper";

	return {
		ok: true,
		defaultTitle,
		paper: {
			source: {
				kind: "mineru-cache",
				cacheKey,
				...(firstSource ? { sourcePath: firstSource } : {}),
				label: firstSource ? path.basename(firstSource) : defaultTitle,
			},
			status: "ready",
			artifacts: {
				markdownPath,
				pagesJsonPath,
				...(imagesDir ? { imagesDir } : {}),
				...(firstSource ? { pdfPath: firstSource } : {}),
				pageCount: meta.pageCount,
				...(detectedTitle ? { title: detectedTitle } : {}),
				tier: meta.tier,
				cacheKey,
			},
		},
	};
}

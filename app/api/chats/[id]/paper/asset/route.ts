import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resolveMineruArchiveArtifacts } from "@/src/agent/subagents/mineru.ts";
import { isWithin, realSourcePath } from "@/src/agent/tools/file-access.ts";
import { resolveSourcePath } from "@/src/agent/tools/fs-shared.ts";
import { relocatePaperArtifactsIfStale } from "@/src/agent/tools/paper-document.ts";
import { isMineruPdfPath, isValidMineruCacheKey } from "@/src/core/mineru.ts";
import { chatStore } from "@/src/store/chats.ts";

const IMAGE_MIME_BY_EXT: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".bmp": "image/bmp",
};

function hasTraversalSegment(rawPath: string): boolean {
	const normalized = rawPath.replace(/\\/g, "/");
	if (normalized.includes("\0")) return true;
	if (path.isAbsolute(rawPath) || path.win32.isAbsolute(rawPath) || normalized.startsWith("/")) return true;
	return normalized.split("/").some((seg) => seg === "..");
}

function resolveArchiveImageCandidate(
	rawPath: string,
	roots: { archiveRoot: string; imagesRoot: string | null },
): string | null {
	const cleaned = rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
	if (!cleaned || hasTraversalSegment(cleaned)) return null;

	const ext = path.extname(cleaned).toLowerCase();
	if (!IMAGE_MIME_BY_EXT[ext]) return null;

	const candidates: Array<{ root: string; full: string }> = [];
	if (roots.imagesRoot) {
		const relFromImages = cleaned.startsWith("images/") ? cleaned.slice("images/".length) : cleaned;
		candidates.push({ root: roots.imagesRoot, full: path.resolve(roots.imagesRoot, relFromImages) });
	}
	candidates.push({ root: roots.archiveRoot, full: path.resolve(roots.archiveRoot, cleaned) });

	for (const { root, full } of candidates) {
		const realRoot = realSourcePath(root);
		const realTarget = realSourcePath(full);
		if (!isWithin(realTarget, realRoot, process.platform === "win32")) continue;
		return resolveSourcePath(realTarget);
	}
	return null;
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const chat = await chatStore.getChat(id);
	if (!chat) {
		return Response.json({ error: "Chat not found" }, { status: 404 });
	}
	if (chat.kind !== "paper" || chat.paper?.status !== "ready" || !chat.paper.artifacts) {
		return Response.json({ error: "Paper document is not ready for this session" }, { status: 409 });
	}

	const url = new URL(req.url);
	const kind = url.searchParams.get("kind");
	if (kind !== "image" && kind !== "pdf") {
		return Response.json({ error: "Unsupported or missing asset kind" }, { status: 400 });
	}

	if (kind === "pdf") {
		try {
			const artifacts = await relocatePaperArtifactsIfStale(chat.paper.artifacts);
			let resolvedPdf: string | null = null;

			// 1. Prefer the archived original PDF inside the session's MinerU archive.
			if (artifacts.cacheKey && isValidMineruCacheKey(artifacts.cacheKey)) {
				const archive = await resolveMineruArchiveArtifacts(artifacts.cacheKey);
				if (archive?.originalPath && isMineruPdfPath(archive.originalPath)) {
					const realArchiveRoot = realSourcePath(archive.cacheDir);
					const realArchivedPdf = realSourcePath(archive.originalPath);
					if (isWithin(realArchivedPdf, realArchiveRoot, process.platform === "win32")) {
						const candidate = resolveSourcePath(realArchivedPdf);
						try {
							const stat = await fs.stat(candidate);
							if (stat.isFile()) resolvedPdf = candidate;
						} catch {
							/* fall back to artifacts.pdfPath if archived original is unreadable */
						}
					}
				}
			}

			// 2. Fallback to authorized pdfPath (e.g. older cache dirs without archived original or external dir).
			if (!resolvedPdf && artifacts.pdfPath) {
				const candidate = resolveSourcePath(artifacts.pdfPath);
				if (!isMineruPdfPath(candidate)) {
					return Response.json({ error: "Invalid or unauthorized PDF path" }, { status: 403 });
				}
				resolvedPdf = candidate;
			}

			if (!resolvedPdf) {
				return Response.json({ error: "PDF asset not found for this paper session" }, { status: 404 });
			}

			const bytes = await fs.readFile(resolvedPdf);
			return new Response(bytes, {
				status: 200,
				headers: {
					"Content-Type": "application/pdf",
					"Content-Disposition": "inline",
					"Cache-Control": "private, max-age=3600",
				},
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (/access denied|blocked|not allowed|restricted/i.test(message)) {
				return Response.json({ error: message }, { status: 403 });
			}
			if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
				return Response.json({ error: "PDF asset not found" }, { status: 404 });
			}
			return Response.json({ error: message }, { status: 500 });
		}
	}

	const rawPath = url.searchParams.get("path");
	if (!rawPath || rawPath.trim().length === 0) {
		return Response.json({ error: "Missing image path" }, { status: 400 });
	}

	try {
		const artifacts = await relocatePaperArtifactsIfStale(chat.paper.artifacts);
		const archiveRoot = path.dirname(resolveSourcePath(artifacts.markdownPath));
		const imagesRoot = artifacts.imagesDir ? resolveSourcePath(artifacts.imagesDir) : null;
		const resolved = resolveArchiveImageCandidate(rawPath, { archiveRoot, imagesRoot });
		if (!resolved) {
			return Response.json({ error: "Invalid or unauthorized image path" }, { status: 403 });
		}

		const ext = path.extname(resolved).toLowerCase();
		const mimeType = IMAGE_MIME_BY_EXT[ext];
		if (!mimeType) {
			return Response.json({ error: "Unsupported image format" }, { status: 400 });
		}

		const bytes = await fs.readFile(resolved);
		return new Response(bytes, {
			status: 200,
			headers: {
				"Content-Type": mimeType,
				"Cache-Control": "private, max-age=3600",
			},
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (/access denied|blocked|not allowed|restricted/i.test(message)) {
			return Response.json({ error: message }, { status: 403 });
		}
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
			return Response.json({ error: "Image asset not found" }, { status: 404 });
		}
		return Response.json({ error: message }, { status: 500 });
	}
}

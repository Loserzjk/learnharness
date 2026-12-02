import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isWithin, realSourcePath } from "@/src/agent/tools/file-access.ts";
import { resolveSourcePath } from "@/src/agent/tools/fs-shared.ts";
import { relocatePaperArtifactsIfStale } from "@/src/agent/tools/paper-document.ts";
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
	if (kind !== "image") {
		return Response.json({ error: "Unsupported or missing asset kind" }, { status: 400 });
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

import { FormBodyLimitError, readBoundedFormData } from "@/lib/bounded-form-data.ts";
import { MAX_IMPORT_BODY_BYTES, MAX_IMPORT_BYTES } from "@/lib/notes-import-limits.ts";
import { isMineruTier, isValidMineruCacheKey, type MineruTier } from "@/src/core";
import { getMineruPreparseManager, type EnqueuePreparseResult, type EnqueueUploadFile } from "@/src/server";

export const dynamic = "force-dynamic";

const MAX_PREPARSE_PATHS_PER_REQUEST = 500;

function failureStatus(reason: Extract<EnqueuePreparseResult, { ok: false }>["reason"]): number {
	if (reason === "disabled") return 409;
	if (reason === "unavailable") return 503;
	return 400;
}

export async function GET() {
	return Response.json(await getMineruPreparseManager().snapshot());
}

export async function POST(request: Request) {
	const manager = getMineruPreparseManager();
	const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";

	if (contentType.includes("multipart/form-data")) {
		let form: FormData;
		try {
			form = await readBoundedFormData(request, MAX_IMPORT_BODY_BYTES);
		} catch (err) {
			const oversized = err instanceof FormBodyLimitError;
			return Response.json(
				{
					error: oversized
						? "Pre-parse upload is too large. Select fewer files."
						: "Could not read the upload. Please select the files again.",
				},
				{ status: oversized ? 413 : 400 },
			);
		}
		const files = form.getAll("files").filter((f): f is File => f instanceof File);
		if (files.reduce((sum, file) => sum + file.size, 0) > MAX_IMPORT_BYTES) {
			return Response.json({ error: "Too big. Max 100 MB." }, { status: 413 });
		}
		if (files.length === 0) {
			return Response.json({ error: "No files provided." }, { status: 400 });
		}
		const rawTier = form.get("tier");
		let tier: MineruTier | undefined;
		if (typeof rawTier === "string" && rawTier.trim() !== "") {
			if (!isMineruTier(rawTier)) {
				return Response.json({ error: 'tier must be "flash", "basic", "standard", or "advanced"' }, { status: 400 });
			}
			tier = rawTier;
		}
		const force = form.get("force") === "true";
		const uploads: EnqueueUploadFile[] = [];
		for (const file of files) {
			uploads.push({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
		}
		const result = await manager.enqueueUploadedFiles(uploads, { tier, force });
		if (!result.ok) {
			return Response.json({ error: result.error, reason: result.reason }, { status: failureStatus(result.reason) });
		}
		return Response.json(result);
	}

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	const raw = body as Record<string, unknown>;

	let tier: MineruTier | undefined;
	if (raw.tier !== undefined) {
		if (!isMineruTier(raw.tier)) {
			return Response.json({ error: 'tier must be "flash", "basic", "standard", or "advanced"' }, { status: 400 });
		}
		tier = raw.tier;
	}

	if (raw.reparseCacheKey !== undefined) {
		if (typeof raw.reparseCacheKey !== "string" || !isValidMineruCacheKey(raw.reparseCacheKey)) {
			return Response.json({ error: "Invalid cache key." }, { status: 400 });
		}
		const result = await manager.reparseCacheEntry(raw.reparseCacheKey, tier);
		if (!result.ok) {
			return Response.json({ error: result.error, reason: result.reason }, { status: failureStatus(result.reason) });
		}
		return Response.json(result);
	}

	if (!Array.isArray(raw.paths) || !raw.paths.every((item): item is string => typeof item === "string")) {
		return Response.json({ error: "Body must include paths: string[]" }, { status: 400 });
	}
	if (raw.paths.length === 0) {
		return Response.json({ error: "No paths provided." }, { status: 400 });
	}
	if (raw.paths.length > MAX_PREPARSE_PATHS_PER_REQUEST) {
		return Response.json({ error: `Too many paths (max ${MAX_PREPARSE_PATHS_PER_REQUEST}).` }, { status: 400 });
	}
	if (raw.allowDirectories !== undefined && typeof raw.allowDirectories !== "boolean") {
		return Response.json({ error: "allowDirectories must be a boolean" }, { status: 400 });
	}
	if (raw.force !== undefined && typeof raw.force !== "boolean") {
		return Response.json({ error: "force must be a boolean" }, { status: 400 });
	}
	if (raw.source !== undefined && raw.source !== "manual" && raw.source !== "auto") {
		return Response.json({ error: 'source must be "manual" or "auto"' }, { status: 400 });
	}

	const result = await manager.enqueuePaths({
		paths: raw.paths,
		tier,
		allowDirectories: raw.allowDirectories === true,
		force: raw.force === true,
		source: raw.source === "auto" ? "auto" : "manual",
	});
	if (!result.ok) {
		return Response.json({ error: result.error, reason: result.reason }, { status: failureStatus(result.reason) });
	}
	return Response.json(result);
}

export async function DELETE() {
	const cleared = getMineruPreparseManager().clearFinished();
	return Response.json({ ok: true, cleared });
}

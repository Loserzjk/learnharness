import { exportObsidianZip } from "@/src/server";

export const dynamic = "force-dynamic";

function buildZipContentDisposition(utf8Filename: string, asciiFallback: string): string {
	const safeAscii = asciiFallback.replace(/[^A-Za-z0-9._-]/g, "_");
	const encoded = encodeURIComponent(utf8Filename);
	return `attachment; filename="${safeAscii}"; filename*=UTF-8''${encoded}`;
}

async function handleExport(params: {
	scope: unknown;
	targetId?: unknown;
	includePaperPdf?: unknown;
}): Promise<Response> {
	const scope = params.scope === undefined ? "all" : params.scope;
	if (scope !== "all" && scope !== "folder" && scope !== "chat") {
		return Response.json(
			{ ok: false, code: "invalid_scope", error: "scope must be 'all', 'folder', or 'chat'" },
			{ status: 400 },
		);
	}

	const targetId = typeof params.targetId === "string" && params.targetId.trim().length > 0
		? params.targetId.trim()
		: undefined;
	if ((scope === "folder" || scope === "chat") && !targetId) {
		return Response.json(
			{ ok: false, code: "missing_target_id", error: "缺少导出目标 ID。" },
			{ status: 400 },
		);
	}

	let includePaperPdf: boolean | undefined;
	if (typeof params.includePaperPdf === "boolean") {
		includePaperPdf = params.includePaperPdf;
	} else if (typeof params.includePaperPdf === "string") {
		if (params.includePaperPdf === "true" || params.includePaperPdf === "1") includePaperPdf = true;
		else if (params.includePaperPdf === "false" || params.includePaperPdf === "0") includePaperPdf = false;
	}

	const result = await exportObsidianZip({
		scope,
		targetId,
		...(includePaperPdf !== undefined ? { includePaperPdf } : {}),
	});

	if (!result.ok) {
		return Response.json(
			{ ok: false, code: result.code, error: result.error },
			{ status: result.status },
		);
	}

	return new Response(new Uint8Array(result.zipBytes), {
		status: 200,
		headers: {
			"content-type": "application/zip",
			"content-disposition": buildZipContentDisposition(result.filename, result.asciiFallbackFilename),
			"content-length": String(result.zipBytes.byteLength),
			"cache-control": "no-store",
		},
	});
}

export async function POST(request: Request): Promise<Response> {
	const body = await request.json().catch(() => ({}));
	if (body === null || typeof body !== "object" || Array.isArray(body)) {
		return Response.json({ ok: false, code: "invalid_body", error: "Invalid JSON body" }, { status: 400 });
	}
	const record = body as Record<string, unknown>;
	return handleExport({
		scope: record.scope,
		targetId: record.targetId,
		includePaperPdf: record.includePaperPdf,
	});
}

export async function GET(request: Request): Promise<Response> {
	const url = new URL(request.url);
	return handleExport({
		scope: url.searchParams.get("scope") ?? undefined,
		targetId: url.searchParams.get("targetId") ?? undefined,
		includePaperPdf: url.searchParams.get("includePaperPdf") ?? undefined,
	});
}

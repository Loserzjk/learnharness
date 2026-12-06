import { validateObsidianVaultPath } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
	const body = await request.json().catch(() => null);
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
	}
	const record = body as Record<string, unknown>;
	const result = validateObsidianVaultPath(record.vaultPath, record.rootFolder);
	if (!result.ok) {
		return Response.json({ ok: false, code: result.code, error: result.error }, { status: result.status });
	}
	return Response.json(result, { status: 200 });
}

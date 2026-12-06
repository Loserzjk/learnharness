import { runObsidianSyncExclusive } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
	const body = await request.json().catch(() => ({}));
	if (body !== null && (typeof body !== "object" || Array.isArray(body))) {
		return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
	}
	const record = (body ?? {}) as Record<string, unknown>;
	const scope = record.scope === undefined ? "all" : record.scope;
	if (scope !== "all" && scope !== "folder" && scope !== "chat") {
		return Response.json({ ok: false, error: "scope must be 'all', 'folder', or 'chat'" }, { status: 400 });
	}
	const forceRefreshIds = Array.isArray(record.forceRefreshIds)
		? record.forceRefreshIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
		: undefined;

	const result = await runObsidianSyncExclusive({
		scope,
		targetId: typeof record.targetId === "string" ? record.targetId : undefined,
		forceRefreshIds,
	});
	if (!result.ok) {
		return Response.json({ ok: false, code: result.code, error: result.error }, { status: result.status });
	}
	return Response.json(result, { status: 200 });
}

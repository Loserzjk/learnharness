import { getMineruPreparseManager } from "@/src/server";

export const dynamic = "force-dynamic";

const MAX_STATUS_PATHS = 200;

export async function POST(request: Request) {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	const paths = (body as { paths?: unknown }).paths;
	if (!Array.isArray(paths) || !paths.every((p): p is string => typeof p === "string")) {
		return Response.json({ error: "Body must include paths: string[]" }, { status: 400 });
	}
	if (paths.length > MAX_STATUS_PATHS) {
		return Response.json({ error: `Too many paths (max ${MAX_STATUS_PATHS}).` }, { status: 400 });
	}
	if (paths.length === 0) {
		return Response.json({ statuses: [] });
	}
	const statuses = await getMineruPreparseManager().getStatuses(paths);
	return Response.json({ statuses });
}

import { cancelPaperPreparse, replacePaperSource, retryPaperPreparse } from "@/src/server/paper.ts";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const body = (await req.json().catch(() => null)) as { action?: unknown; paper?: unknown } | null;
	if (!body || typeof body.action !== "string") {
		return Response.json({ error: "action is required" }, { status: 400 });
	}

	let result;
	if (body.action === "cancel") {
		result = await cancelPaperPreparse(id);
	} else if (body.action === "retry") {
		result = await retryPaperPreparse(id);
	} else if (body.action === "replace") {
		result = await replacePaperSource(id, body.paper);
	} else {
		return Response.json({ error: `Unknown paper action: ${body.action}` }, { status: 400 });
	}

	if (!result.ok) {
		return Response.json(
			{ error: result.error, ...(result.code ? { code: result.code } : {}) },
			{ status: result.status },
		);
	}
	return Response.json({ ok: true, paper: result.paper, ...(result.title ? { title: result.title } : {}) });
}

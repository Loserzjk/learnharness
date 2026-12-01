import { handleOpenMineruFolder } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ ok: false, error: "Invalid JSON body." }, { status: 400 });
	}
	const result = await handleOpenMineruFolder(request, body);
	return Response.json(result.payload, { status: result.status });
}

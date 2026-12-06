import { handleOpenObsidianTarget } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
	const body = await request.json().catch(() => ({}));
	const result = await handleOpenObsidianTarget(request, body);
	return Response.json(result.payload, { status: result.status });
}

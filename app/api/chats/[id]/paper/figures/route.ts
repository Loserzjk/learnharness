import { patchPaperFigureResponse } from "@/src/server";

export const dynamic = "force-dynamic";

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	return patchPaperFigureResponse(id, req);
}

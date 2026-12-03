import { calibratePaperFiguresResponse } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	return calibratePaperFiguresResponse(id, req);
}

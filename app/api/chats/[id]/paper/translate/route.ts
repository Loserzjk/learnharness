import { paperTranslator, type PaperTranslateRequestBody } from "@/src/server/paper-translate.ts";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	let body: PaperTranslateRequestBody;
	try {
		body = (await req.json()) as PaperTranslateRequestBody;
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	return paperTranslator.translate(id, body);
}

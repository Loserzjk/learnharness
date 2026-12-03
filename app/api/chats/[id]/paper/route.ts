import { isPaperSectionThreadsEnabled, isValidPaperSectionId } from "@/src/core";
import { getChat, stores, cancelPaperPreparse, replacePaperSource, resetPaperSection, retryPaperPreparse } from "@/src/server";

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const chat = getChat(id);
	if (!chat || chat.kind !== "paper" || !chat.paper) {
		return Response.json({ error: "Paper session not found" }, { status: 404 });
	}
	if (!isPaperSectionThreadsEnabled(chat.paper)) {
		return Response.json({ error: "Section threads are not enabled on this session" }, { status: 400 });
	}
	const body = (await req.json().catch(() => null)) as { activeSectionId?: unknown } | null;
	const activeSectionId = typeof body?.activeSectionId === "string" ? body.activeSectionId.trim() : "";
	if (!activeSectionId || !isValidPaperSectionId(chat.paper, activeSectionId)) {
		return Response.json({ error: `Invalid activeSectionId: ${activeSectionId || "(empty)"}` }, { status: 400 });
	}
	stores.chatStore.savePaperState(id, {
		...chat.paper,
		activeSectionId,
	});
	return Response.json({ ok: true, activeSectionId });
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const body = (await req.json().catch(() => null)) as { action?: unknown; paper?: unknown; sectionId?: unknown } | null;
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
	} else if (body.action === "reset-section") {
		const sectionId = typeof body.sectionId === "string" ? body.sectionId.trim() : "";
		result = resetPaperSection(id, sectionId);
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

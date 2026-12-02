import { loadPaperDocument } from "@/src/agent/tools/paper-document.ts";
import { collectPaperTranslationsFromMessages, inferPaperBilingual } from "@/src/core/paper-excerpt.ts";
import { chatStore } from "@/src/store/chats.ts";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const chat = await chatStore.getChat(id);
	if (!chat) {
		return Response.json({ error: "Chat not found" }, { status: 404 });
	}
	if (chat.kind !== "paper" || chat.paper?.status !== "ready" || !chat.paper.artifacts) {
		return Response.json({ error: "Paper document is not ready for this session" }, { status: 409 });
	}

	try {
		const doc = await loadPaperDocument(chat.paper.artifacts);
		const excerptStats = collectPaperTranslationsFromMessages(chat.messages);
		const bilingual = inferPaperBilingual({
			language: chat.paper.artifacts.language,
			excerptStats,
		});
		// Formal guided-reading excerpts (`paper_bilingual_excerpt`) override on-demand translations.
		const translations: Record<string, string> = {
			...(chat.paper.translations ?? {}),
			...excerptStats.translations,
		};

		const figures = doc.figures.map((group) => ({
			page: group.page,
			items: group.items.map((item) => ({
				...item,
				assetUrl: `/api/chats/${encodeURIComponent(id)}/paper/asset?kind=image&path=${encodeURIComponent(item.path)}`,
			})),
		}));

		return Response.json({
			title: doc.title,
			pageCount: doc.pageCount,
			hasPdf: doc.hasPdf,
			bilingual,
			sections: doc.sections,
			paragraphs: doc.paragraphs,
			figures,
			translations,
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (/access denied|blocked|not allowed|restricted/i.test(message)) {
			return Response.json({ error: message }, { status: 403 });
		}
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
			return Response.json({ error: "Paper markdown file not found" }, { status: 404 });
		}
		return Response.json({ error: message }, { status: 500 });
	}
}
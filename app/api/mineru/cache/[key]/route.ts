import { isValidMineruCacheKey } from "@/src/core";
import { deleteMineruCacheEntry } from "@/src/server";

export const dynamic = "force-dynamic";

export async function DELETE(
	_request: Request,
	{ params }: { params: Promise<{ key: string }> },
) {
	const { key } = await params;
	if (!isValidMineruCacheKey(key)) {
		return Response.json({ error: "Invalid cache key." }, { status: 400 });
	}
	const deleted = await deleteMineruCacheEntry(key);
	if (!deleted) {
		return Response.json({ error: "Cache entry not found." }, { status: 404 });
	}
	return Response.json({ ok: true, key });
}

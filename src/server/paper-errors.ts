/**
 * Map filesystem and access-control errors from paper endpoints into HTTP JSON responses.
 */
export function paperErrorResponse(err: unknown, notFoundMessage: string): Response {
	const message = err instanceof Error ? err.message : String(err);
	if (/access denied|blocked|not allowed|restricted/i.test(message)) {
		return Response.json({ error: message }, { status: 403 });
	}
	if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
		return Response.json({ error: notFoundMessage }, { status: 404 });
	}
	return Response.json({ error: message }, { status: 500 });
}

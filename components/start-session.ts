import { clearOpeningPrompt, OPENING_PROMPT_FAILURE, stashOpeningPrompt } from "./opening-prompt";

export class SessionStartError extends Error {
	code?: string;
	constructor(message: string, code?: string) {
		super(message);
		this.name = "SessionStartError";
		this.code = code;
	}
}

interface SessionCreation {
	title: string;
	kind?: "practice" | "paper";
	graphContext?: { propositions: readonly { id: string; name: string; statement: string }[] };
	paper?: { cacheKey?: string; sourcePath?: string };
}

const DEFAULT_PAPER_OPENING_PROMPT = "请对这篇主论文进行全篇鸟瞰并开始精读。";

/** Per source-composer instance. Retain a successful creation if storage
 * fails, so an unchanged retry does not create another empty session.
 * Changed text/context/settings is a different start, not a stale title.
 */
export class SessionStarter {
	private created?: { identity: string; id: string };

	async start(body: SessionCreation, fetchLike: typeof fetch, settingsIdentity?: string): Promise<string> {
		const identity = JSON.stringify([body, settingsIdentity]);
		if (this.created?.identity !== identity) {
			if (this.created) clearOpeningPrompt(this.created.id);
			this.created = undefined;
			const res = await fetchLike("/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
			if (!res.ok) {
				const errBody = (await res.json().catch(() => null)) as { error?: unknown; code?: unknown } | null;
				const msg = typeof errBody?.error === "string" && errBody.error.trim() ? errBody.error : OPENING_PROMPT_FAILURE;
				const code = typeof errBody?.code === "string" ? errBody.code : undefined;
				throw new SessionStartError(msg, code);
			}
			const result = await res.json() as { id?: unknown };
			if (typeof result.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(result.id)) throw new Error(OPENING_PROMPT_FAILURE);
			this.created = { identity, id: result.id };
		}
		const openingText = body.kind === "paper" ? (body.title.trim() || DEFAULT_PAPER_OPENING_PROMPT) : body.title;
		if (!stashOpeningPrompt(this.created.id, openingText)) throw new Error(OPENING_PROMPT_FAILURE);
		return `/chat/${this.created.id}`;
	}
}

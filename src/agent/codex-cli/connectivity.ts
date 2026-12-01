export type CodexRequestOutcome = "success" | "error" | "cancelled";

export interface CodexRequestLifecycle {
	beginRequest(): CodexRequestHandle;
}

export interface CodexRequestHandle {
	readonly cycle: number;
	evidence(): void;
	finish(outcome: CodexRequestOutcome, detail?: unknown): void;
}

const KEY = Symbol.for("lh.codex-request-lifecycle");
const globalState = globalThis as typeof globalThis & { [KEY]?: CodexRequestLifecycle };

export function configureCodexRequestLifecycle(lifecycle: CodexRequestLifecycle | undefined): void {
	if (lifecycle) globalState[KEY] = lifecycle;
	else delete globalState[KEY];
}

export function codexRequestLifecycle(): CodexRequestLifecycle | undefined {
	return globalState[KEY];
}

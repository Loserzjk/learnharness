import { createProvider, type Api, type Model, type Provider, type StreamFunction } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { CodexAppModel } from "./app-server.ts";
import { CODEX_CLI_PROVIDER } from "../../core/contracts/codex-cli.ts";
export { CODEX_CLI_PROVIDER };

const KEY = Symbol.for("lh.codex-cli-models");
const THINKING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
type CodexModel = Model<Api> & { defaultThinkingLevel?: ThinkingLevel };
const shared = globalThis as typeof globalThis & { [KEY]?: CodexModel[] };

export function setCodexModels(models: CodexAppModel[]): void {
	shared[KEY] = models.map((model) => {
		const efforts = new Set(model.reasoningEfforts.filter((effort): effort is (typeof THINKING_EFFORTS)[number] => THINKING_EFFORTS.includes(effort as (typeof THINKING_EFFORTS)[number])));
		const defaultThinkingLevel = model.defaultReasoningEffort && efforts.has(model.defaultReasoningEffort as (typeof THINKING_EFFORTS)[number])
			? model.defaultReasoningEffort as ThinkingLevel
			: undefined;
		return {
			id: model.id,
			name: model.name,
			api: CODEX_CLI_PROVIDER,
			provider: CODEX_CLI_PROVIDER,
			baseUrl: "",
			input: [...new Set(model.inputModalities.filter((modality) => modality === "text" || modality === "image"))],
			reasoning: efforts.size > 0,
			thinkingLevelMap: Object.fromEntries(THINKING_EFFORTS.map((effort) => [effort, efforts.has(effort) ? effort : null])),
			...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
			contextWindow: 1_000_000,
			maxTokens: 65_536,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
	});
}

export function getCodexModels(): CodexModel[] { return shared[KEY] ?? []; }

/** A saved identity can be executed only while that exact model is present
 * in the app-server catalog published for the active Codex configuration. */
export function codexModelAvailable(provider: string, id: string): boolean {
	return provider !== CODEX_CLI_PROVIDER || getCodexModels().some((model) => model.id === id);
}

const CODEX_MODEL_UNAVAILABLE_MESSAGE = "The selected Codex model is unavailable. Run Check again and select an available model.";

/** Return the shared stale-model failure while leaving each caller free to
 * present it through its own boundary (HTTP response, thrown error, or stream
 * result). Non-Codex providers are never gated by the Codex catalog. */
export function codexModelUnavailableError(provider: string, id: string): Error | undefined {
	return codexModelAvailable(provider, id) ? undefined : new Error(CODEX_MODEL_UNAVAILABLE_MESSAGE);
}

export function createCodexCliProvider(stream: StreamFunction): Provider {
	const base = createProvider({ id: CODEX_CLI_PROVIDER, name: "Codex CLI", auth: { apiKey: { name: "Codex CLI", resolve: async () => ({ auth: {}, source: "Codex CLI" }) } }, models: [], api: { stream, streamSimple: stream } });
	return { ...base, getModels: getCodexModels, getAllModels: getCodexModels };
}

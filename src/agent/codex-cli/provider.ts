import { createProvider, type Api, type Model, type Provider, type StreamFunction } from "@earendil-works/pi-ai";
import type { CodexAppModel } from "./app-server.ts";
import { CODEX_CLI_PROVIDER } from "../../core/contracts/codex-cli.ts";
export { CODEX_CLI_PROVIDER };
const KEY = Symbol.for("lh.codex-cli-models");
const shared = globalThis as typeof globalThis & { [KEY]?: Model<Api>[] };
export function setCodexModels(models: CodexAppModel[]): void {
 shared[KEY] = models.map(m => ({ id: m.id, name: m.name, api: CODEX_CLI_PROVIDER, provider: CODEX_CLI_PROVIDER, baseUrl: "", input: ["text"], reasoning: m.reasoningEfforts.length > 0, thinkingLevelMap: Object.fromEntries(["minimal", "low", "medium", "high", "xhigh", "max"].map(e => [e, m.reasoningEfforts.includes(e) ? e : null])), contextWindow: 1_000_000, maxTokens: 65_536, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }));
}
export function getCodexModels(): Model<Api>[] { return shared[KEY] ?? []; }
export function createCodexCliProvider(stream: StreamFunction): Provider {
 const base = createProvider({ id: CODEX_CLI_PROVIDER, name: "Codex CLI", auth: { apiKey: { name: "Codex CLI", resolve: async () => ({ auth: {}, source: "Codex CLI" }) } }, models: [], api: { stream, streamSimple: stream } });
	return { ...base, getModels: getCodexModels, getAllModels: getCodexModels };
}

import { createProvider, type Api, type Model, type Provider, type SimpleStreamOptions, type StreamFunction } from "@earendil-works/pi-ai";

import { ANTIGRAVITY_CLI_API, ANTIGRAVITY_CLI_PROVIDER } from "./constants.ts";

const SHARED_MODEL_FIELDS = {
	api: ANTIGRAVITY_CLI_API,
	provider: ANTIGRAVITY_CLI_PROVIDER,
	baseUrl: "",
	input: ["text", "image"],
	// Pi-required placeholders, not prices: agy CLI's own account/quota determines billing.
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	// Reasoning effort is encoded directly in each agy model slug (passing --effort conflicts with suffixed slugs).
	reasoning: false,
	contextWindow: 1_000_000,
	maxTokens: 65_536,
} satisfies Omit<Model<Api>, "id" | "name">;

export const ANTIGRAVITY_CLI_MODELS: readonly Model<Api>[] = [
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-argon-high", name: "Gemini 4 Argon (High)" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-argon-medium", name: "Gemini 4 Argon (Medium)" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-argon-low", name: "Gemini 4 Argon (Low)" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
	{ ...SHARED_MODEL_FIELDS, id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
	{ ...SHARED_MODEL_FIELDS, id: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
	{ ...SHARED_MODEL_FIELDS, id: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
	{ ...SHARED_MODEL_FIELDS, id: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
	{ ...SHARED_MODEL_FIELDS, id: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
	{ ...SHARED_MODEL_FIELDS, id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
	{ ...SHARED_MODEL_FIELDS, id: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
];

export function createAntigravityCliProvider(streamSimple: StreamFunction<Api, SimpleStreamOptions>): Provider {
	return createProvider({
		id: ANTIGRAVITY_CLI_PROVIDER,
		name: "Antigravity CLI",
		auth: { apiKey: { name: "Antigravity CLI", resolve: async () => ({ auth: {}, source: "agy CLI" }) } },
		models: ANTIGRAVITY_CLI_MODELS,
		api: { stream: streamSimple, streamSimple },
	});
}

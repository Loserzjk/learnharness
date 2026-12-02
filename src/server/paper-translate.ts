import { normalizeContext, type AssistantMessage } from "@earendil-works/pi-ai";
import { loadPaperDocument } from "../agent/tools/paper-document.ts";
import { piEngineForSpec, type PiEngine } from "../agent/models.ts";
import { codexModelUnavailableError } from "../agent/codex-cli/provider.ts";
import { isSubscriptionProvider } from "../agent/subscription-connections.ts";
import { collectPaperTranslationsFromMessages } from "../core/paper-excerpt.ts";
import { modelsNotConfigured, providerKeyMissing as providerKeyMissingEnvelope, type ModelSlotName, type UserSettings } from "../core/settings.ts";
import { resolveConversationSpec, resolveSlot, type EffectiveModelSpec } from "../core/settings-resolution.ts";
import type { ChatRecord } from "../core/contracts.ts";
import type { ChatStore, SettingsStore } from "../core/ports.ts";
import { providerKeyPresent } from "./keys.ts";
import { refreshConnectionCatalog } from "./model-catalog.ts";
import { stores } from "./stores.ts";

export interface PaperTranslateRequestBody {
	paragraphId?: unknown;
	paragraphIds?: unknown;
	targetLanguage?: unknown;
	force?: unknown;
}

export interface ResolvedTranslateSpec {
	spec: EffectiveModelSpec;
	tier: ModelSlotName;
}

export function resolvePaperTranslateSpec(
	chatSettings: ChatRecord["settings"],
	settings: UserSettings | null | undefined,
): ResolvedTranslateSpec | null {
	const cheap = resolveSlot(settings?.models?.cheap);
	if (cheap) {
		return {
			spec: { provider: cheap.provider, id: cheap.id, thinkingLevel: cheap.thinkingLevel },
			tier: "cheap",
		};
	}
	const fallback = resolveConversationSpec(chatSettings, resolveSlot(settings?.models?.strong));
	if (fallback) {
		return {
			spec: fallback,
			tier: "strong",
		};
	}
	return null;
}

function normalizeParagraphIds(body: PaperTranslateRequestBody): string[] {
	const raw: string[] = [];
	if (typeof body.paragraphId === "string") raw.push(body.paragraphId);
	if (Array.isArray(body.paragraphIds)) {
		for (const item of body.paragraphIds) {
			if (typeof item === "string") raw.push(item);
		}
	}
	const seen = new Set<string>();
	const out: string[] = [];
	for (const id of raw) {
		const trimmed = id.trim();
		if (trimmed && !seen.has(trimmed)) {
			seen.add(trimmed);
			out.push(trimmed);
		}
	}
	return out;
}

function assistantTextOf(message: AssistantMessage): string {
	return message.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("")
		.trim();
}

function parseTranslationsOutput(rawText: string, expectedCount: number): string[] | null {
	const stripped = rawText
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```$/i, "")
		.trim();

	let parsed: unknown;
	try {
		parsed = JSON.parse(stripped);
	} catch {
		return null;
	}

	const arr = Array.isArray(parsed)
		? parsed
		: parsed && typeof parsed === "object" && Array.isArray((parsed as { translations?: unknown }).translations)
			? (parsed as { translations: unknown[] }).translations
			: null;

	if (!arr || arr.length !== expectedCount) return null;

	const out: string[] = [];
	for (const item of arr) {
		if (typeof item !== "string" || item.trim().length === 0) return null;
		out.push(item.trim());
	}
	return out;
}

export interface PaperTranslateDeps {
	chatStore: Pick<ChatStore, "getChat" | "mergePaperTranslations">;
	settingsStore: Pick<SettingsStore, "readSettings">;
	engineFor: (record: ChatRecord, settings: UserSettings | null | undefined) => Promise<PiEngine | Response>;
}

export async function productionTranslateEngineFor(
	record: ChatRecord,
	settings: UserSettings | null | undefined,
): Promise<PiEngine | Response> {
	const resolved = resolvePaperTranslateSpec(record.settings, settings);
	if (!resolved) {
		return Response.json(modelsNotConfigured(["cheap"]), { status: 503 });
	}
	const { spec, tier } = resolved;
	if (isSubscriptionProvider(spec.provider)) {
		await refreshConnectionCatalog(spec.provider);
	}
	const unavailable = codexModelUnavailableError(spec.provider, spec.id);
	if (unavailable) {
		return Response.json({ error: unavailable.message }, { status: 503 });
	}
	if (!providerKeyPresent(spec.provider)) {
		return Response.json(providerKeyMissingEnvelope(spec.provider, [tier]), { status: 503 });
	}
	try {
		return piEngineForSpec(spec, true, undefined, () => settings?.models?.[tier]?.cacheRetention);
	} catch {
		return Response.json({ error: "The selected translation model is unavailable." }, { status: 503 });
	}
}

export function createPaperTranslateService(deps: PaperTranslateDeps) {
	return {
		async translate(chatId: string, body: PaperTranslateRequestBody): Promise<Response> {
			const chat = deps.chatStore.getChat(chatId);
			if (!chat) {
				return Response.json({ error: "Chat not found" }, { status: 404 });
			}
			if (chat.kind !== "paper" || chat.paper?.status !== "ready" || !chat.paper.artifacts) {
				return Response.json({ error: "Paper document is not ready for this session" }, { status: 409 });
			}

			const requestedIds = normalizeParagraphIds(body);
			if (requestedIds.length === 0) {
				return Response.json({ error: "Missing paragraphId or paragraphIds" }, { status: 400 });
			}

			const targetLanguage =
				typeof body.targetLanguage === "string" && body.targetLanguage.trim()
					? body.targetLanguage.trim()
					: "中文";
			const force = body.force === true;

			let doc;
			try {
				doc = await loadPaperDocument(chat.paper.artifacts);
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

			const byId = new Map(doc.paragraphs.map((p) => [p.id, p]));
			const targetParagraphs = [];
			for (const id of requestedIds) {
				const found = byId.get(id);
				if (!found) {
					return Response.json({ error: `Unknown paragraph id: ${id}` }, { status: 400 });
				}
				targetParagraphs.push(found);
			}

			const excerptTranslations = collectPaperTranslationsFromMessages(chat.messages).translations;
			const persistedTranslations = chat.paper.translations ?? {};
			const mergedExisting: Record<string, string> = {
				...persistedTranslations,
				...excerptTranslations,
			};

			const uncached = force
				? targetParagraphs
				: targetParagraphs.filter((p) => !mergedExisting[p.id]);

			if (uncached.length === 0) {
				const cachedResult: Record<string, string> = {};
				for (const id of requestedIds) {
					if (mergedExisting[id]) cachedResult[id] = mergedExisting[id];
				}
				return Response.json({ translations: cachedResult, cached: true });
			}

			const settings = deps.settingsStore.readSettings();
			const engineOrResponse = await deps.engineFor(chat, settings);
			if (engineOrResponse instanceof Response) {
				return engineOrResponse;
			}

			const systemPrompt = [
				`You are an accurate academic paper translator. Translate each paragraph into ${targetLanguage}.`,
				"Preserve mathematical formulas ($...$, $$...$$), citations, and technical terms accurately.",
				`Return ONLY a valid JSON object with the exact shape {"translations": ["..."]} containing exactly ${uncached.length} string(s) in the exact same order as the input paragraphs.`,
			].join("\n");

			const userPrompt = JSON.stringify(
				{
					targetLanguage,
					paragraphs: uncached.map((p) => ({ id: p.id, text: p.text })),
				},
				null,
				2,
			);

			try {
				const stream = engineOrResponse.streamFn(
					engineOrResponse.model,
					normalizeContext({
						systemPrompt,
						messages: [{ role: "user", content: [{ type: "text", text: userPrompt }], timestamp: Date.now() }],
						tools: [],
					}),
					{},
				);
				const resultMessage = await stream.result();
				if (resultMessage.stopReason === "error") {
					return Response.json(
						{ error: resultMessage.errorMessage || "Translation model call failed" },
						{ status: 502 },
					);
				}

				const parsed = parseTranslationsOutput(assistantTextOf(resultMessage), uncached.length);
				if (!parsed) {
					return Response.json(
						{ error: "翻译结果数量与请求段落不一致，请重试" },
						{ status: 502 },
					);
				}

				const newlyTranslated: Record<string, string> = {};
				for (let i = 0; i < uncached.length; i++) {
					newlyTranslated[uncached[i]!.id] = parsed[i]!;
				}

				deps.chatStore.mergePaperTranslations(chatId, newlyTranslated);

				const finalMerged: Record<string, string> = {
					...persistedTranslations,
					...newlyTranslated,
					...excerptTranslations,
				};
				const responseTranslations: Record<string, string> = {};
				for (const id of requestedIds) {
					if (finalMerged[id]) responseTranslations[id] = finalMerged[id];
				}
				return Response.json({ translations: responseTranslations, cached: false });
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return Response.json({ error: message || "Translation failed" }, { status: 502 });
			}
		},
	};
}

export const paperTranslator = createPaperTranslateService({
	chatStore: stores.chatStore,
	settingsStore: stores.settingsStore,
	engineFor: productionTranslateEngineFor,
});

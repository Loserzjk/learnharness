/**
 * Backend seam tests for on-demand paragraph & section translation (Ticket 04):
 * - PaperSessionState.translations persistence & GET /paper/document merge priority
 * - POST /api/chats/[id]/paper/translate validation, cache hit, cheap slot + fallback,
 *   503 refusal envelopes, and 1:1 paragraph alignment validation.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, type AssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-paper-translate-"));
process.env.LH_DATA_DIR = tempDataDir;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const { PATHS } = await import("../config.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { settingsStore } = await import("../src/store/settings.ts");
const {
	createPaperTranslateService,
	productionTranslateEngineFor,
	resolvePaperTranslateSpec,
} = await import("../src/server/paper-translate.ts");
const { GET: getPaperDocument } = await import("../app/api/chats/[id]/paper/document/route.ts");
const { POST: postPaperTranslate } = await import("../app/api/chats/[id]/paper/translate/route.ts");

function seedMineruArchive(opts: { markdown: string; title?: string; language?: string }) {
	const hash = crypto.createHash("sha256").update(opts.markdown + Math.random()).digest("hex");
	const cacheKey = `${hash}_standard`;
	const dir = path.join(PATHS.mineruCache, cacheKey);
	fs.mkdirSync(path.join(dir, "images"), { recursive: true });
	const markdownPath = path.join(dir, "markdown.md");
	fs.writeFileSync(markdownPath, opts.markdown, "utf8");
	const pagesJsonPath = path.join(dir, "pages.json");
	fs.writeFileSync(
		pagesJsonPath,
		JSON.stringify({ pages: [{ page: 1, markdown: opts.markdown, images: [] }] }, null, 2),
		"utf8",
	);
	fs.writeFileSync(
		path.join(dir, "meta.json"),
		JSON.stringify({
			version: 1,
			sha256: hash,
			cacheKey,
			tier: "standard",
			parser: "mineru",
			title: opts.title ?? "Test Paper",
			language: opts.language ?? "en",
			pageCount: 1,
			sourcePaths: [],
			imageFiles: [],
			markdownFile: "markdown.md",
		}),
		"utf8",
	);
	return { cacheKey, dir, markdownPath, pagesJsonPath };
}

function excerptResult(items: Array<{ id: string; page: number; original: string; translation?: string }>) {
	return {
		role: "toolResult" as const,
		toolCallId: "call_1",
		toolName: "paper_bilingual_excerpt",
		content: [{ type: "text" as const, text: "ok" }],
		isError: false,
		timestamp: Date.now(),
		id: `msg_r_${Math.random().toString(36).slice(2, 8)}`,
		details: {
			paragraphStart: 2,
			paragraphEnd: 2,
			pageStart: 1,
			pageEnd: 1,
			sectionTitle: "1 Introduction",
			bilingual: true,
			items,
		},
	};
}

after(() => {
	fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe("PaperSessionState.translations & GET /paper/document merge priority", () => {
	it("merges persisted on-demand translations with paper_bilingual_excerpt taking priority", async () => {
		const archive = seedMineruArchive({
			title: "Merge Priority Paper",
			markdown: "## 1 Introduction\n\nFirst paragraph.\n\nSecond paragraph.",
		});

		const chat = chatStore.createChat("Merge Priority", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "Merge" },
			status: "ready",
			artifacts: {
				markdownPath: archive.markdownPath,
				pagesJsonPath: archive.pagesJsonPath,
				cacheKey: archive.cacheKey,
				title: "Merge Priority Paper",
				language: "en",
				pageCount: 1,
			},
			translations: {
				p2: "按需第一段译文（应被正式带读覆盖）",
				p3: "按需第二段译文",
			},
		});

		chatStore.saveMessages(chat.id, [
			excerptResult([
				{ id: "p2", page: 1, original: "First paragraph.", translation: "正式带读第一段译文" },
			]),
		]);

		const res = await getPaperDocument(new Request(`http://localhost/api/chats/${chat.id}/paper/document`), {
			params: Promise.resolve({ id: chat.id }),
		});
		assert.equal(res.status, 200);
		const body = (await res.json()) as { translations: Record<string, string> };
		assert.equal(body.translations.p2, "正式带读第一段译文");
		assert.equal(body.translations.p3, "按需第二段译文");
	});
});

describe("POST /api/chats/[id]/paper/translate — validation & cache reuse", () => {
	it("returns 404/409/400 on invalid chat or payload and reuses persisted translation without calling model", async () => {
		const missingRes = await postPaperTranslate(
			new Request("http://localhost/api/chats/missing/paper/translate", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ paragraphId: "p2" }),
			}),
			{ params: Promise.resolve({ id: "missing" }) },
		);
		assert.equal(missingRes.status, 404);

		const teachChat = chatStore.createChat("Teach Chat");
		const teachRes = await postPaperTranslate(
			new Request(`http://localhost/api/chats/${teachChat.id}/paper/translate`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ paragraphId: "p2" }),
			}),
			{ params: Promise.resolve({ id: teachChat.id }) },
		);
		assert.equal(teachRes.status, 409);

		const archive = seedMineruArchive({
			title: "Cache Paper",
			markdown: "## 1 Introduction\n\nFirst paragraph.\n\nSecond paragraph.",
		});
		const paperChat = chatStore.createChat("Cache Paper", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "Cache" },
			status: "ready",
			artifacts: {
				markdownPath: archive.markdownPath,
				pagesJsonPath: archive.pagesJsonPath,
				cacheKey: archive.cacheKey,
				title: "Cache Paper",
				language: "en",
				pageCount: 1,
			},
			translations: {
				p2: "已缓存的第一段译文",
			},
		});

		const emptyRes = await postPaperTranslate(
			new Request(`http://localhost/api/chats/${paperChat.id}/paper/translate`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			}),
			{ params: Promise.resolve({ id: paperChat.id }) },
		);
		assert.equal(emptyRes.status, 400);

		const unknownParaRes = await postPaperTranslate(
			new Request(`http://localhost/api/chats/${paperChat.id}/paper/translate`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ paragraphId: "p999" }),
			}),
			{ params: Promise.resolve({ id: paperChat.id }) },
		);
		assert.equal(unknownParaRes.status, 400);

		// Cache hit: even with no model configured, returns cached translation directly
		const cachedRes = await postPaperTranslate(
			new Request(`http://localhost/api/chats/${paperChat.id}/paper/translate`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ paragraphId: "p2" }),
			}),
			{ params: Promise.resolve({ id: paperChat.id }) },
		);
		assert.equal(cachedRes.status, 200);
		const cachedBody = (await cachedRes.json()) as { translations: Record<string, string>; cached: boolean };
		assert.equal(cachedBody.cached, true);
		assert.deepEqual(cachedBody.translations, { p2: "已缓存的第一段译文" });
	});
});

describe("Model slot resolution, 503 refusals, faux translation & 1:1 alignment", () => {
	it("prefers cheap slot, falls back to session model or strong slot, and returns 503 envelopes when unconfigured or missing key", async () => {
		const archive = seedMineruArchive({
			title: "Slots Paper",
			markdown: "## 1 Introduction\n\nParagraph one.\n\nParagraph two.",
		});
		const chat = chatStore.createChat("Slots Paper", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "Slots" },
			status: "ready",
			artifacts: {
				markdownPath: archive.markdownPath,
				pagesJsonPath: archive.pagesJsonPath,
				cacheKey: archive.cacheKey,
				title: "Slots Paper",
				language: "en",
				pageCount: 1,
			},
		});

		// 1. Neither cheap nor strong/session configured -> 503 models_not_configured
		assert.equal(resolvePaperTranslateSpec(undefined, { version: 1 }), null);
		const noModelRes = await productionTranslateEngineFor(chat, { version: 1 });
		assert.ok(noModelRes instanceof Response);
		assert.equal(noModelRes.status, 503);
		const noModelBody = (await noModelRes.json()) as { code: string; missing: string[] };
		assert.equal(noModelBody.code, "models_not_configured");
		assert.deepEqual(noModelBody.missing, ["cheap"]);

		// 2. cheap slot configured -> cheap wins over session model & strong slot
		const withCheap = resolvePaperTranslateSpec(
			{ model: { provider: "openai", id: "gpt-4o" } },
			{
				version: 1,
				models: {
					strong: { model: { provider: "openai", id: "gpt-4o" } },
					cheap: { model: { provider: "openrouter", id: "google/gemini-2.5-flash" } },
				},
			},
		);
		assert.deepEqual(withCheap, {
			spec: { provider: "openrouter", id: "google/gemini-2.5-flash", thinkingLevel: undefined },
			tier: "cheap",
		});

		// 3. cheap unset -> falls back to session model, then strong slot
		const withSessionFallback = resolvePaperTranslateSpec(
			{ model: { provider: "openai", id: "gpt-4o" } },
			{
				version: 1,
				models: {
					strong: { model: { provider: "openrouter", id: "anthropic/claude-sonnet-4" } },
				},
			},
		);
		assert.deepEqual(withSessionFallback, {
			spec: { provider: "openai", id: "gpt-4o", thinkingLevel: undefined },
			tier: "strong",
		});

		// 4. Missing provider API key -> 503 provider_key_missing
		const prevOpenAiKey = process.env.OPENAI_API_KEY;
		delete process.env.OPENAI_API_KEY;
		try {
			const noKeyRes = await productionTranslateEngineFor(chat, {
				version: 1,
				models: {
					cheap: { model: { provider: "openai", id: "gpt-4o-mini" } },
				},
			});
			assert.ok(noKeyRes instanceof Response);
			assert.equal(noKeyRes.status, 503);
			const noKeyBody = (await noKeyRes.json()) as { code: string; error: string };
			assert.equal(noKeyBody.code, "provider_key_missing");
		} finally {
			if (prevOpenAiKey !== undefined) process.env.OPENAI_API_KEY = prevOpenAiKey;
		}
	});

	it("translates uncached paragraphs via faux engine, persists to session, and rejects mismatched counts", async () => {
		const archive = seedMineruArchive({
			title: "Faux Translate Paper",
			markdown: "## 1 Introduction\n\nAlpha sentence.\n\nBeta sentence.\n\nGamma sentence.",
		});
		const chat = chatStore.createChat("Faux Translate", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "Faux" },
			status: "ready",
			artifacts: {
				markdownPath: archive.markdownPath,
				pagesJsonPath: archive.pagesJsonPath,
				cacheKey: archive.cacheKey,
				title: "Faux Translate Paper",
				language: "en",
				pageCount: 1,
			},
			translations: {
				p2: "已存在的 Alpha 译文。",
			},
		});

		let engineCalls = 0;
		const faux = createFauxCore({});
		const service = createPaperTranslateService({
			chatStore,
			settingsStore,
			engineFor: async () => ({
				model: faux.getModel(),
				level: "off",
				streamFn: (model, context, options) => {
					engineCalls += 1;
					return faux.streamSimple(model, context, options);
				},
			}),
		});

		// First: mismatched count (asks for p3 & p4, model returns only 1 item) -> 502, nothing persisted
		faux.setResponses([
			() => fauxAssistantMessage(JSON.stringify({ translations: ["只有一条"] })),
		]);
		const badRes = await service.translate(chat.id, { paragraphIds: ["p3", "p4"] });
		assert.equal(badRes.status, 502);
		assert.equal(chatStore.getChat(chat.id)?.paper?.translations?.p3, undefined);
		assert.equal(chatStore.getChat(chat.id)?.paper?.translations?.p4, undefined);

		// Second: section translate for p2, p3, p4 -> only p3 & p4 sent to model, p2 reused from cache
		let capturedUserPrompt = "";
		faux.setResponses([
			(ctx: TranscriptContext) => {
				const last = ctx.messages[ctx.messages.length - 1];
				if (last && "content" in last && Array.isArray(last.content)) {
					capturedUserPrompt = last.content.map((c) => ("text" in c ? c.text : "")).join("");
				}
				return fauxAssistantMessage(JSON.stringify({ translations: ["Beta 译文。", "Gamma 译文。"] }));
			},
		]);

		const callsBefore = engineCalls;
		const okRes = await service.translate(chat.id, { paragraphIds: ["p2", "p3", "p4"], targetLanguage: "中文" });
		assert.equal(okRes.status, 200);
		assert.equal(engineCalls, callsBefore + 1);
		assert.ok(!capturedUserPrompt.includes("Alpha sentence."), "cached p2 should not be re-sent to model");
		assert.ok(capturedUserPrompt.includes("Beta sentence."));
		assert.ok(capturedUserPrompt.includes("Gamma sentence."));

		const okBody = (await okRes.json()) as { translations: Record<string, string>; cached: boolean };
		assert.equal(okBody.cached, false);
		assert.deepEqual(okBody.translations, {
			p2: "已存在的 Alpha 译文。",
			p3: "Beta 译文。",
			p4: "Gamma 译文。",
		});

		// Verify persisted on ChatRecord
		const persisted = chatStore.getChat(chat.id)?.paper?.translations;
		assert.deepEqual(persisted, {
			p2: "已存在的 Alpha 译文。",
			p3: "Beta 译文。",
			p4: "Gamma 译文。",
		});

		// Subsequent call hits cache without calling model
		const callsAfterPersist = engineCalls;
		const cacheHitRes = await service.translate(chat.id, { paragraphId: "p3" });
		assert.equal(cacheHitRes.status, 200);
		assert.equal(engineCalls, callsAfterPersist);
		const cacheHitBody = (await cacheHitRes.json()) as { translations: Record<string, string>; cached: boolean };
		assert.equal(cacheHitBody.cached, true);
		assert.deepEqual(cacheHitBody.translations, { p3: "Beta 译文。" });
	});

	it("defaults targetLanguage to 中文 when omitted and honors explicit targetLanguage", async () => {
		const archive = seedMineruArchive({
			title: "Language Fallback Paper",
			markdown: "## 1 Introduction\n\nFirst sentence.\n\nSecond sentence.",
		});
		const chat = chatStore.createChat("Language Fallback", "paper", {
			source: { kind: "mineru-cache", cacheKey: archive.cacheKey, label: "Lang" },
			status: "ready",
			artifacts: {
				markdownPath: archive.markdownPath,
				pagesJsonPath: archive.pagesJsonPath,
				cacheKey: archive.cacheKey,
				title: "Language Fallback Paper",
				language: "en",
				pageCount: 1,
			},
		});

		const capturedPrompts: string[] = [];
		const faux = createFauxCore({});
		const service = createPaperTranslateService({
			chatStore,
			settingsStore,
			engineFor: async () => ({
				model: faux.getModel(),
				level: "off",
				streamFn: (model, context, options) => {
					const last = context.messages[context.messages.length - 1];
					if (last && "content" in last && Array.isArray(last.content)) {
						capturedPrompts.push(last.content.map((c) => ("text" in c ? c.text : "")).join(""));
					}
					return faux.streamSimple(model, context, options);
				},
			}),
		});

		faux.setResponses([
			() => fauxAssistantMessage(JSON.stringify({ translations: ["第一句译文。"] })),
			() => fauxAssistantMessage(JSON.stringify({ translations: ["二番目の文。"] })),
		]);

		const defaultRes = await service.translate(chat.id, { paragraphId: "p2" });
		assert.equal(defaultRes.status, 200);
		assert.match(capturedPrompts[0] ?? "", /"targetLanguage": "中文"/);

		const explicitRes = await service.translate(chat.id, { paragraphId: "p3", targetLanguage: "日本語" });
		assert.equal(explicitRes.status, 200);
		assert.match(capturedPrompts[1] ?? "", /"targetLanguage": "日本語"/);
	});
});

/**
 * Server-layer Paper Figure Index wiring and HTTP document assembly.
 *
 * - Wires the production vision model resolver (`vision` slot -> active session
 *   model -> `strong` slot) into `src/agent/subagents/paper-figures.ts`.
 * - Assembles the enriched `GET /api/chats/:id/paper/document` payload fusing
 *   the persisted Figure Index with non-blocking background calibration.
 */

import { codexModelUnavailableError } from "../agent/codex-cli/provider.ts";
import { piEngineForSpec } from "../agent/models.ts";
import {
	getPaperFigureCalibrationSnapshot,
	invalidateArchiveFigureCalibration,
	invalidateChatFigureCalibration,
	mutatePaperFigureIndex,
	paperFigureVisionEngineOverride,
	readPaperFigureIndex,
	setPaperFigureVisionEngineResolver,
	startPaperFigureCalibration,
	waitForPageCalibration,
	waitForPaperFigureCalibrationIdle,
	type PaperFigureTarget,
	type PaperFigureVisionEngineResolution,
} from "../agent/subagents/paper-figures.ts";
import { isSubscriptionProvider } from "../agent/subscription-connections.ts";
import { setFileAccessPolicy } from "../agent/tools/file-access.ts";
import { loadPaperDocument, relocatePaperArtifactsIfStale } from "../agent/tools/paper-document.ts";
import type { ChatSettings } from "../core/contracts.ts";
import { collectPaperTranslationsFromMessages, inferPaperBilingual } from "../core/paper-excerpt.ts";
import { fusePaperFiguresWithIndex } from "../core/paper-figures.ts";
import { resolveSlot, type EffectiveModelSpec } from "../core/settings-resolution.ts";
import { fileAccessPolicy } from "./file-access.ts";
import { providerKeyPresent } from "./keys.ts";
import { refreshConnectionCatalog } from "./model-catalog.ts";
import { paperErrorResponse } from "./paper-errors.ts";
import { stores } from "./stores.ts";

/**
 * Resolve a vision-capable model engine for per-page figure calibration:
 * 1. `settings.models.vision`
 * 2. Active session `chatSettings.model`
 * 3. `settings.models.strong`
 *
 * Strictly verifies provider availability, API key presence, catalog lookup,
 * and `engine.model.input.includes("image")`. Never throws on unavailability.
 */
export async function resolveProductionPaperVisionEngine(opts: {
	chatSettings?: ChatSettings;
}): Promise<PaperFigureVisionEngineResolution> {
	const settings = stores.settingsStore.readSettings();
	const candidates: Array<{ spec: EffectiveModelSpec; tier: "vision" | "strong" }> = [];
	const seen = new Set<string>();

	const pushCandidate = (spec: EffectiveModelSpec | null | undefined, tier: "vision" | "strong") => {
		if (!spec || !spec.provider.trim() || !spec.id.trim()) return;
		const key = `${spec.provider.trim()}:${spec.id.trim()}`;
		if (seen.has(key)) return;
		seen.add(key);
		candidates.push({
			spec: {
				provider: spec.provider.trim(),
				id: spec.id.trim(),
				...(spec.thinkingLevel ? { thinkingLevel: spec.thinkingLevel } : {}),
			},
			tier,
		});
	};

	const visionSlot = resolveSlot(settings?.models?.vision);
	if (visionSlot) {
		pushCandidate(
			{ provider: visionSlot.provider, id: visionSlot.id, thinkingLevel: visionSlot.thinkingLevel },
			"vision",
		);
	}

	if (opts.chatSettings?.model?.provider && opts.chatSettings?.model?.id) {
		pushCandidate(
			{
				provider: opts.chatSettings.model.provider,
				id: opts.chatSettings.model.id,
				...(opts.chatSettings.thinkingLevel ? { thinkingLevel: opts.chatSettings.thinkingLevel } : {}),
			},
			"strong",
		);
	}

	const strongSlot = resolveSlot(settings?.models?.strong);
	if (strongSlot) {
		pushCandidate(
			{ provider: strongSlot.provider, id: strongSlot.id, thinkingLevel: strongSlot.thinkingLevel },
			"strong",
		);
	}

	if (candidates.length === 0) {
		return {
			ok: false,
			code: "no_vision_model",
			reason: "未配置支持图像输入的视觉模型（请在设置中配置 vision 槽位或支持图像的模型）。",
		};
	}

	const missingKeyProviders: string[] = [];
	let sawNonVision = false;
	let lastError: string | undefined;

	for (const { spec, tier } of candidates) {
		if (isSubscriptionProvider(spec.provider)) {
			await refreshConnectionCatalog(spec.provider).catch(() => undefined);
		}
		const codexErr = codexModelUnavailableError(spec.provider, spec.id);
		if (codexErr) {
			lastError = codexErr.message;
			continue;
		}
		if (!providerKeyPresent(spec.provider)) {
			if (!missingKeyProviders.includes(spec.provider)) {
				missingKeyProviders.push(spec.provider);
			}
			continue;
		}
		try {
			const engine = piEngineForSpec(spec, true, undefined, () => settings?.models?.[tier]?.cacheRetention);
			if (!engine.model.input.includes("image")) {
				sawNonVision = true;
				continue;
			}
			return {
				ok: true,
				engine,
				modelId: `${spec.provider}:${spec.id}`,
				tier,
			};
		} catch (err) {
			lastError = err instanceof Error ? err.message : String(err);
		}
	}

	if (missingKeyProviders.length > 0) {
		return {
			ok: false,
			code: "missing_provider_key",
			reason: `视觉校准所需的提供商（${missingKeyProviders.join("、")}）尚未配置 API 密钥。`,
		};
	}
	if (sawNonVision) {
		return {
			ok: false,
			code: "no_vision_model",
			reason: "当前配置的模型均不支持图像输入，图片将诚实保持为未核验状态。",
		};
	}
	return {
		ok: false,
		code: "model_unavailable",
		reason: lastError || "当前没有可用的视觉校准模型。",
	};
}

// Wire server composition seams on module load (matching src/server/mineru-preparse.ts).
setFileAccessPolicy(fileAccessPolicy);
setPaperFigureVisionEngineResolver(resolveProductionPaperVisionEngine);

/** Build the HTTP response for `GET /api/chats/[id]/paper/document`. */
export async function getPaperDocumentResponse(chatId: string): Promise<Response> {
	const chat = stores.chatStore.getChat(chatId);
	if (!chat) {
		return Response.json({ error: "Chat not found" }, { status: 404 });
	}
	if (chat.kind !== "paper" || chat.paper?.status !== "ready" || !chat.paper.artifacts) {
		return Response.json({ error: "Paper document is not ready for this session" }, { status: 409 });
	}

	try {
		const artifacts = await relocatePaperArtifactsIfStale(chat.paper.artifacts);
		const doc = await loadPaperDocument(artifacts);
		const target: PaperFigureTarget = {
			chatId,
			artifacts,
			chatSettings: chat.settings,
			chatStore: stores.chatStore,
		};

		// Non-blocking auto-calibration for image-bearing pages lacking a persisted record.
		const calibration = await startPaperFigureCalibration(target, doc);
		const persistedIndex = await readPaperFigureIndex(target);

		const assetUrlForPath = (relPath: string) =>
			`/api/chats/${encodeURIComponent(chatId)}/paper/asset?kind=image&path=${encodeURIComponent(relPath)}`;
		const { figures, ignoredFigures } = fusePaperFiguresWithIndex(doc.figures, persistedIndex, assetUrlForPath);

		const excerptStats = collectPaperTranslationsFromMessages(chat.messages);
		const bilingual = inferPaperBilingual({
			language: artifacts.language,
			excerptStats,
		});
		// Formal guided-reading excerpts (`paper_bilingual_excerpt`) override on-demand translations.
		const translations: Record<string, string> = {
			...(chat.paper.translations ?? {}),
			...excerptStats.translations,
		};

		return Response.json({
			title: doc.title,
			pageCount: doc.pageCount,
			hasPdf: doc.hasPdf,
			bilingual,
			sections: doc.sections,
			paragraphs: doc.paragraphs,
			figures,
			ignoredFigures,
			figureCalibration: calibration.snapshot,
			translations,
		});
	} catch (err) {
		return paperErrorResponse(err, "Paper markdown file not found");
	}
}

export {
	getPaperFigureCalibrationSnapshot,
	invalidateArchiveFigureCalibration,
	invalidateChatFigureCalibration,
	mutatePaperFigureIndex,
	paperFigureVisionEngineOverride,
	readPaperFigureIndex,
	startPaperFigureCalibration,
	waitForPageCalibration,
	waitForPaperFigureCalibrationIdle,
	type PaperFigureTarget,
	type PaperFigureVisionEngineResolution,
};

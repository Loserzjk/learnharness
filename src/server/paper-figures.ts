/**
 * Server-layer Paper Figure Index wiring and HTTP document assembly.
 *
 * - Wires the production vision model resolver (`vision` slot -> active session
 *   model -> `strong` slot) into `src/agent/subagents/paper-figures.ts`.
 * - Assembles the enriched `GET /api/chats/:id/paper/document` payload fusing
 *   the persisted Figure Index with non-blocking background calibration.
 */

import * as path from "node:path";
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
import { resolveSourcePath } from "../agent/tools/fs-shared.ts";
import { inspectMineruLayoutCache, resolveMineruArchiveArtifacts, resolveMineruEnvironment } from "../agent/subagents/mineru.ts";
import type { ChatSettings } from "../core/contracts.ts";
import { inferPaperBilingual } from "../core/paper-excerpt.ts";
import { collectPaperWorkbenchArtifacts } from "../core/paper-workbench-projection.ts";
import {
	PAPER_FIGURE_INDEX_VERSION,
	fusePaperFiguresWithIndex,
	normalizeFigureRelativePath,
	parseFigureReference,
	stableFigureId,
	type PaperFigureCategory,
	type PaperFigureEntry,
	type PaperFigureIndex,
} from "../core/paper-figures.ts";
import { resolveSlot, type EffectiveModelSpec } from "../core/settings-resolution.ts";
import { fileAccessPolicy } from "./file-access.ts";
import { providerKeyPresent } from "./keys.ts";
import { refreshConnectionCatalog } from "./model-catalog.ts";
import { paperErrorResponse } from "./paper-errors.ts";
import { effectiveSettings, stores } from "./stores.ts";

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
	const ready = getReadyPaperChat(chatId);
	if (!ready.ok) return ready.error;
	const { chat, paper, artifacts: rawArtifacts } = ready;

	try {
		const artifacts = await relocatePaperArtifactsIfStale(rawArtifacts);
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

		const { excerptStats, paragraphTurnMap, shownFigures } = collectPaperWorkbenchArtifacts(paper, chat.messages);
		const bilingual = inferPaperBilingual({
			language: artifacts.language,
			excerptStats,
		});
		// Formal guided-reading excerpts (`paper_bilingual_excerpt`) override on-demand translations.
		const translations: Record<string, string> = {
			...(paper.translations ?? {}),
			...excerptStats.translations,
		};
		let canUpgradeLayoutIndex = false;
		let canUpgradeLayoutIndexFromCache = false;
		if (!doc.hasLayoutIndex && artifacts.cacheKey) {
			const archive = await resolveMineruArchiveArtifacts(artifacts.cacheKey);
			if (archive?.originalPath) {
				try {
					resolveSourcePath(archive.originalPath);
					const settings = effectiveSettings().agent.mineru;
					canUpgradeLayoutIndexFromCache = await inspectMineruLayoutCache(artifacts.cacheKey, { settings });
					canUpgradeLayoutIndex = canUpgradeLayoutIndexFromCache || (settings.enabled !== false && !!resolveMineruEnvironment(settings));
				} catch { /* Access denial disables upgrade without breaking normal reading. */ }
			}
		}

		return Response.json({
			title: doc.title,
			pageCount: doc.pageCount,
			hasPdf: doc.hasPdf,
			hasLayoutIndex: doc.hasLayoutIndex ?? false,
			canUpgradeLayoutIndex,
			canUpgradeLayoutIndexFromCache,
			layoutPages: doc.layoutPages,
			bilingual,
			sections: doc.sections,
			paragraphs: doc.paragraphs,
			figures,
			ignoredFigures,
			figureCalibration: calibration.snapshot,
			translations,
			paragraphTurnMap,
			shownFigures,
		});
	} catch (err) {
		return paperErrorResponse(err, "Paper markdown file not found");
	}
}

function getReadyPaperChat(chatId: string) {
	const chat = stores.chatStore.getChat(chatId);
	if (!chat) {
		return { ok: false as const, error: Response.json({ error: "Chat not found" }, { status: 404 }) };
	}
	if (chat.kind !== "paper" || chat.paper?.status !== "ready" || !chat.paper.artifacts) {
		return {
			ok: false as const,
			error: Response.json({ error: "Paper document is not ready for this session" }, { status: 409 }),
		};
	}
	return { ok: true as const, chat, paper: chat.paper, artifacts: chat.paper.artifacts };
}

/** Build the HTTP response for `POST /api/chats/[id]/paper/figures/calibrate`. */
export async function calibratePaperFiguresResponse(chatId: string, req: Request): Promise<Response> {
	const ready = getReadyPaperChat(chatId);
	if (!ready.ok) return ready.error;

	let body: { page?: unknown; force?: unknown } = {};
	const rawText = await req.text().catch(() => "");
	if (rawText.trim()) {
		try {
			const parsed = JSON.parse(rawText);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				return Response.json({ error: "Request body must be a JSON object" }, { status: 400 });
			}
			body = parsed as { page?: unknown; force?: unknown };
		} catch {
			return Response.json({ error: "Invalid JSON body" }, { status: 400 });
		}
	}

	let page: number | undefined;
	if (body.page !== undefined) {
		if (typeof body.page !== "number" || !Number.isInteger(body.page) || body.page < 1) {
			return Response.json({ error: "Invalid page number" }, { status: 400 });
		}
		page = body.page;
	}

	const force = typeof body.force === "boolean" ? body.force : true;

	try {
		const artifacts = await relocatePaperArtifactsIfStale(ready.artifacts);
		const doc = await loadPaperDocument(artifacts);
		if (page !== undefined && page > doc.pageCount) {
			return Response.json({ error: `Page ${page} exceeds document pageCount (${doc.pageCount})` }, { status: 400 });
		}

		const target: PaperFigureTarget = {
			chatId,
			artifacts,
			chatSettings: ready.chat.settings,
			chatStore: stores.chatStore,
		};

		const calibration = await startPaperFigureCalibration(
			target,
			doc,
			page !== undefined
				? { pages: [page], priorityPages: [page], force, preserveManual: false }
				: { force, preserveManual: true },
		);

		if (calibration.snapshot.status === "unavailable" || calibration.snapshot.unavailableCode) {
			return Response.json(
				{
					error: calibration.snapshot.unavailableReason || "当前没有可用的视觉校准模型。",
					code: calibration.snapshot.unavailableCode ?? "model_unavailable",
					calibration: calibration.snapshot,
				},
				{ status: 503 },
			);
		}

		return Response.json({
			started: calibration.started,
			calibration: calibration.snapshot,
		});
	} catch (err) {
		return paperErrorResponse(err, "Paper markdown file not found");
	}
}

function hasUnsafeRelativePath(rawPath: string): boolean {
	const normalized = rawPath.replace(/\\/g, "/");
	if (normalized.includes("\0")) return true;
	if (path.isAbsolute(rawPath) || path.win32.isAbsolute(rawPath) || normalized.startsWith("/")) return true;
	return normalized.split("/").some((seg) => seg === "..");
}

/** Build the HTTP response for `PATCH /api/chats/[id]/paper/figures`. */
export async function patchPaperFigureResponse(chatId: string, req: Request): Promise<Response> {
	const ready = getReadyPaperChat(chatId);
	if (!ready.ok) return ready.error;

	let body: {
		path?: unknown;
		label?: unknown;
		summary?: unknown;
		decorative?: unknown;
		reset?: unknown;
	};
	try {
		const parsed = await req.json();
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return Response.json({ error: "Request body must be a JSON object" }, { status: 400 });
		}
		body = parsed as typeof body;
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}

	if (typeof body.path !== "string" || !body.path.trim()) {
		return Response.json({ error: "Figure path is required" }, { status: 400 });
	}
	if (hasUnsafeRelativePath(body.path)) {
		return Response.json({ error: "Invalid figure path" }, { status: 400 });
	}
	const normPath = normalizeFigureRelativePath(body.path);
	if (!normPath) {
		return Response.json({ error: "Invalid figure path" }, { status: 400 });
	}

	if (body.label !== undefined && typeof body.label !== "string") {
		return Response.json({ error: "label must be a string" }, { status: 400 });
	}
	if (body.summary !== undefined && typeof body.summary !== "string") {
		return Response.json({ error: "summary must be a string" }, { status: 400 });
	}
	if (body.decorative !== undefined && typeof body.decorative !== "boolean") {
		return Response.json({ error: "decorative must be a boolean" }, { status: 400 });
	}
	if (body.reset !== undefined && typeof body.reset !== "boolean") {
		return Response.json({ error: "reset must be a boolean" }, { status: 400 });
	}
	const labelInput = typeof body.label === "string" ? body.label : undefined;
	const summaryInput = typeof body.summary === "string" ? body.summary : undefined;
	const decorativeInput = typeof body.decorative === "boolean" ? body.decorative : undefined;
	const isReset = body.reset === true;

	try {
		const artifacts = await relocatePaperArtifactsIfStale(ready.artifacts);
		const doc = await loadPaperDocument(artifacts);
		const rawFig = doc.figures
			.flatMap((g) => g.items)
			.find((item) => normalizeFigureRelativePath(item.path) === normPath);
		if (!rawFig) {
			return Response.json({ error: "Figure not found in this paper document" }, { status: 404 });
		}

		const target: PaperFigureTarget = {
			chatId,
			artifacts,
			chatSettings: ready.chat.settings,
			chatStore: stores.chatStore,
		};

		const nowIso = new Date().toISOString();
		let updatedEntry: PaperFigureEntry | null = null;

		await mutatePaperFigureIndex(target, (current) => {
			const base: PaperFigureIndex = current ?? {
				version: PAPER_FIGURE_INDEX_VERSION,
				updatedAt: nowIso,
				entries: {},
				pages: {},
			};
			const nextEntries = { ...base.entries };
			const nextPages = { ...base.pages };

			if (isReset) {
				delete nextEntries[normPath];
				delete nextPages[String(rawFig.page)];
				updatedEntry = null;
				return {
					version: PAPER_FIGURE_INDEX_VERSION,
					updatedAt: nowIso,
					entries: nextEntries,
					pages: nextPages,
				};
			}

			const existing = nextEntries[normPath];
			const nextSummary =
				summaryInput !== undefined
					? summaryInput.trim().slice(0, 280)
					: (existing?.summary ?? rawFig.caption ?? "").trim().slice(0, 280);

			const isDecorative =
				decorativeInput !== undefined ? decorativeInput : existing?.category === "decorative";

			if (isDecorative) {
				updatedEntry = {
					id: stableFigureId(normPath),
					page: rawFig.page,
					path: normPath,
					category: "decorative",
					keys: [],
					summary: nextSummary,
					status: "verified",
					source: "manual",
					updatedAt: nowIso,
				};
			} else {
				const rawLabel =
					labelInput !== undefined
						? labelInput.trim()
						: existing?.category === "decorative"
							? ""
							: (existing?.label ?? "").trim();
				const parsed = rawLabel ? parseFigureReference(rawLabel) : null;
				const category: PaperFigureCategory = parsed ? parsed.category : "unnumbered";

				updatedEntry = {
					id: stableFigureId(normPath),
					page: rawFig.page,
					path: normPath,
					category,
					...(parsed ? { label: parsed.canonicalLabel } : rawLabel ? { label: rawLabel } : {}),
					...(parsed?.primaryKey ? { primaryKey: parsed.primaryKey } : {}),
					...(parsed?.parentKey ? { parentKey: parsed.parentKey } : {}),
					keys: parsed ? parsed.keys : [],
					summary: nextSummary,
					status: "verified",
					source: "manual",
					updatedAt: nowIso,
				};
			}

			nextEntries[normPath] = updatedEntry;
			return {
				version: PAPER_FIGURE_INDEX_VERSION,
				updatedAt: nowIso,
				entries: nextEntries,
				pages: nextPages,
			};
		});

		return Response.json({
			ok: true,
			reset: isReset,
			entry: updatedEntry,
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

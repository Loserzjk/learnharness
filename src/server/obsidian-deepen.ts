import * as path from "node:path";
import { codexModelUnavailableError } from "../agent/codex-cli/provider.ts";
import { piEngineForSpec, type PiEngine } from "../agent/models.ts";
import { isSubscriptionProvider } from "../agent/subscription-connections.ts";
import { runAtomicDeepenAgent } from "../agent/subagents/obsidian-deepen.ts";
import type { ChatRecord, ChatSummary } from "../core/contracts/chat.ts";
import type { GraphChain, GraphNode, NotesSource } from "../core/contracts/graph.ts";
import { getGraph, type DerivedGraph } from "../core/graph.ts";
import { userFacingTextOf } from "../core/native-messages.ts";
import { extractPracticeInsights, matchPracticeProblemToNode, type PracticeChatInsights } from "../core/obsidian-atomic.ts";
import {
	computeAtomicDeepeningFingerprints,
	type AtomicDeepenPromptContext,
	type AtomicDeepeningFingerprints,
	type AtomicDeepeningRecord,
	type ObsidianDeepenNodeFailure,
	type ObsidianDeepenNodeSkipped,
	type ObsidianDeepenNodeSuccess,
	type ObsidianDeepenPreflight,
	type ObsidianDeepenPreflightItem,
	type ObsidianDeepenRunReport,
	type ObsidianDeepenScope,
} from "../core/obsidian-deepening.ts";
import { renderObsidianLearningRecord, type ObsidianWeakPoint } from "../core/obsidian-record.ts";
import { isPaperSectionThreadsEnabled } from "../core/paper-outline.ts";
import {
	ModelsNotConfiguredError,
	ProviderKeyMissingError,
	type UserSettings,
} from "../core/settings.ts";
import { resolveRoleSpec, type EffectiveModelSpec } from "../core/settings-resolution.ts";
import type { SourceOrganization } from "../core/source-organization.ts";
import type { ObsidianDeepeningStore } from "../core/ports.ts";
import { providerKeyPresent } from "./keys.ts";
import { resolveObsidianScopedTargets } from "./obsidian-sync.ts";
import { refreshConnectionCatalog } from "./model-catalog.ts";
import { stores } from "./stores.ts";
import type { CacheRetention } from "@earendil-works/pi-ai";

export type ObsidianDeepenEngineResolver = (spec: EffectiveModelSpec) => PiEngine | undefined;

/**
 * Single high-level test seam for the atomic-note AI deepening engine
 * (isomorphic to `folderOpenerOverride` / `createFauxCore` engine hooks).
 */
export const obsidianDeepenEngineOverride: {
	current?: ObsidianDeepenEngineResolver;
} = {};

export class ObsidianDeepenRequestError extends Error {
	readonly status: number;
	readonly code: string;
	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = "ObsidianDeepenRequestError";
		this.status = status;
		this.code = code;
	}
}

export interface ObsidianDeepenOptions {
	scope?: ObsidianDeepenScope;
	targetId?: string;
	redeepen?: boolean;
	signal?: AbortSignal;
}

export interface ObsidianDeepenServiceDeps {
	deepeningStore: ObsidianDeepeningStore;
	readSettings: () => UserSettings | null;
	providerKeyPresent: (provider: string) => boolean;
	engineResolver?: ObsidianDeepenEngineResolver;
	refreshSubscriptionCatalog?: (provider: string) => Promise<unknown>;
	codexModelUnavailableError?: (provider: string, id: string) => Error | null | undefined;
	piEngineForSpec?: typeof piEngineForSpec;
	retentionForSlot?: () => CacheRetention | undefined;
	readGraph: () => Pick<DerivedGraph, "nodes" | "chains"> & { positions?: Record<string, unknown> };
	listChatSummaries: () => ChatSummary[];
	getChat: (chatId: string) => ChatRecord | null | undefined;
	readOrganization: () => SourceOrganization;
	readSources: () => NotesSource[];
}

interface SingleNodeSettledOutcome {
	kind: "success" | "failure";
	nodeId: string;
	name: string;
	record?: AtomicDeepeningRecord;
	wasRedeepened?: boolean;
	error?: string;
}

const deepenGlobals = globalThis as typeof globalThis & {
	__lhObsidianDeepenInFlight?: Map<string, Promise<SingleNodeSettledOutcome>>;
};

function getInFlightDeepenMap(): Map<string, Promise<SingleNodeSettledOutcome>> {
	return (deepenGlobals.__lhObsidianDeepenInFlight ??= new Map<string, Promise<SingleNodeSettledOutcome>>());
}

function defaultRetentionForCheap(readSettings: () => UserSettings | null): CacheRetention | undefined {
	return readSettings()?.models?.cheap?.cacheRetention;
}

function collectNodeExplanationPool(
	chat: ChatRecord,
	sectionId?: string,
): { pool: ChatRecord["messages"]; sectionLabel?: string } {
	if (chat.kind === "paper" && chat.paper && isPaperSectionThreadsEnabled(chat.paper)) {
		if (sectionId === "overview") {
			return {
				pool: chat.paper.sections?.overview?.messages ?? chat.messages,
				sectionLabel: "全篇鸟瞰",
			};
		}
		if (sectionId === "synthesis") {
			return {
				pool: chat.paper.sections?.synthesis?.messages ?? chat.messages,
				sectionLabel: "收尾复盘",
			};
		}
		if (sectionId && chat.paper.sections?.[sectionId]) {
			const outlineTitle = chat.paper.outline?.sections.find((s) => s.id === sectionId)?.title;
			return {
				pool: chat.paper.sections[sectionId]!.messages,
				sectionLabel: outlineTitle || chat.paper.sections[sectionId]!.title || sectionId,
			};
		}
		return {
			pool: [
				...Object.values(chat.paper.sections ?? {}).flatMap((s) => s.messages),
				...chat.messages,
			],
		};
	}
	return { pool: chat.messages };
}

function extractExplanationText(pool: ChatRecord["messages"], messageId: string): string {
	if (messageId) {
		const idx = pool.findIndex((m) => m.id === messageId);
		if (idx >= 0) {
			const msg = pool[idx]!;
			const parts: string[] = [];
			// Include immediately preceding learner prompt/question for grounding if nearby
			if (idx > 0 && pool[idx - 1]?.role === "user") {
				const userText = userFacingTextOf(pool[idx - 1]!.content).join("\n").trim();
				if (userText) parts.push(`【学习者提问】${userText}`);
			}
			if (msg.role === "assistant") {
				const teacherText = userFacingTextOf(msg.content).join("\n").trim();
				if (teacherText) parts.push(teacherText);
			}
			if (parts.length > 0) return parts.join("\n\n");
		}
	}
	const teacherBlocks: string[] = [];
	for (const m of pool) {
		if (m.role !== "assistant") continue;
		const txt = userFacingTextOf(m.content).join("\n").trim();
		if (txt) teacherBlocks.push(txt);
	}
	return teacherBlocks.join("\n\n");
}

function matchesWeakPointForNode(
	node: GraphNode,
	chatId: string,
	w: ObsidianWeakPoint,
	matchingTerms: readonly string[],
	sectionId?: string,
): boolean {
	for (const pt of node.provenance) {
		if (pt.chatId !== chatId) continue;
		if (w.sourceMessageId && pt.messageId && w.sourceMessageId === pt.messageId) return true;
		if (sectionId && pt.sectionId && sectionId === pt.sectionId) return true;
		if (!pt.messageId) return true;
	}
	const haystack = w.label.toLowerCase();
	return matchingTerms.some((term) => term.length >= 2 && haystack.includes(term));
}

function buildContextAndFingerprintsForNode(params: {
	node: GraphNode;
	nodesById: ReadonlyMap<string, GraphNode>;
	chains: readonly GraphChain[];
	summaryById: ReadonlyMap<string, ChatSummary>;
	sourcesById: ReadonlyMap<string, NotesSource>;
	org: SourceOrganization;
	getChatCached: (chatId: string) => ChatRecord | undefined;
	getPracticeInsightsCached: (chat: ChatRecord) => PracticeChatInsights;
	getWeakPointsCached: (chat: ChatRecord, sectionId?: string) => ObsidianWeakPoint[];
	practiceSummaries: readonly ChatSummary[];
}): {
	context: AtomicDeepenPromptContext;
	fingerprints: AtomicDeepeningFingerprints;
} {
	const { node, nodesById, chains, summaryById, sourcesById, org } = params;

	// Chain neighbors (direct premises + direct conclusions)
	const premiseIds = new Set<string>();
	const conclusionIds = new Set<string>();
	for (const chain of chains) {
		if (chain.conclusion === node.id) {
			for (const pid of chain.premises) premiseIds.add(pid);
		}
		if (chain.premises.includes(node.id)) {
			conclusionIds.add(chain.conclusion);
		}
	}
	const premises = Array.from(premiseIds)
		.map((id) => nodesById.get(id))
		.filter((n): n is GraphNode => Boolean(n))
		.map((n) => ({ name: n.name, statement: n.statement }));
	const conclusions = Array.from(conclusionIds)
		.map((id) => nodesById.get(id))
		.filter((n): n is GraphNode => Boolean(n))
		.map((n) => ({ name: n.name, statement: n.statement }));

	const notesImportedAtById = new Map<string, string>();
	const explanations: AtomicDeepenPromptContext["explanations"] = [];
	const seenExplanations = new Set<string>();
	const weakPoints: AtomicDeepenPromptContext["weakPoints"] = [];
	const seenWeakKeys = new Set<string>();
	const weakFingerprintKeys: string[] = [];

	const nodeFolderIds = new Set<string>();
	const matchingTerms = Array.from(
		new Set(
			[node.name, ...node.aliases]
				.map((t) => t.replace(/\s+/g, " ").trim().toLowerCase())
				.filter((t) => t.length >= 2),
		),
	);

	for (const pt of node.provenance) {
		const fid = org.placements[pt.chatId]?.folderId;
		if (fid) nodeFolderIds.add(fid);

		const noteSrc = sourcesById.get(pt.chatId);
		if (noteSrc) {
			notesImportedAtById.set(noteSrc.id, noteSrc.importedAt);
			const base = path.basename(noteSrc.filePath);
			const label = org.placements[noteSrc.id]?.name || base;
			const dedupe = `src:${noteSrc.id}`;
			if (!seenExplanations.has(dedupe)) {
				seenExplanations.add(dedupe);
				explanations.push({
					sourceLabel: `外部导入笔记：${label}`,
					text: `来源文件「${base}」（导入时间 ${noteSrc.importedAt}）。`,
				});
			}
			continue;
		}

		const summary = summaryById.get(pt.chatId);
		const chat = params.getChatCached(pt.chatId);
		if (!chat) continue;

		const chatTitle = org.placements[chat.id]?.name || summary?.title || chat.title || chat.id;
		const { pool, sectionLabel } = collectNodeExplanationPool(chat, pt.sectionId);
		const text = extractExplanationText(pool, pt.messageId);
		const dedupe = `chat:${chat.id}:${pt.sectionId ?? ""}:${pt.messageId}`;
		if (text && !seenExplanations.has(dedupe)) {
			seenExplanations.add(dedupe);
			explanations.push({
				sourceLabel: sectionLabel ? `${chatTitle} · ${sectionLabel}` : chatTitle,
				text,
			});
		}

		const chatWeakPoints = params.getWeakPointsCached(chat, pt.sectionId);
		for (const w of chatWeakPoints) {
			if (!matchesWeakPointForNode(node, chat.id, w, matchingTerms, pt.sectionId)) continue;
			const wkKey = `${chat.id}:${pt.sectionId ?? ""}:${w.anchorId}:${w.reason}`;
			if (seenWeakKeys.has(wkKey)) continue;
			seenWeakKeys.add(wkKey);
			weakPoints.push({
				sourceTitle: sectionLabel ? `${chatTitle} · ${sectionLabel}` : chatTitle,
				reason: w.reason,
				label: w.label,
			});
			weakFingerprintKeys.push(`${chat.id}:${w.sourceMessageId ?? ""}:${pt.sectionId ?? ""}:${w.reason}:${w.label}`);
		}
	}

	const practiceExamples: AtomicDeepenPromptContext["practiceExamples"] = [];
	const seenPractice = new Set<string>();
	const practiceFingerprintKeys: string[] = [];

	for (const pSum of params.practiceSummaries) {
		const pChat = params.getChatCached(pSum.id);
		if (!pChat) continue;
		const pFid = org.placements[pChat.id]?.folderId ?? null;
		const insights = params.getPracticeInsightsCached(pChat);
		const chatTitle = org.placements[pChat.id]?.name || pSum.title || pChat.title || pChat.id;

		for (const prob of insights.problems) {
			const match = matchPracticeProblemToNode({
				nodeId: node.id,
				problem: prob,
				contextNodeIds: insights.contextNodeIds,
				practiceFolderId: pFid,
				nodeFolderIds,
			});
			if (!match.matched) continue;
			const isDirect = match.isDirectTarget;
			const key = `${pChat.id}:${prob.problemCallId}`;
			if (seenPractice.has(key)) continue;
			seenPractice.add(key);
			practiceExamples.push({
				chatTitle,
				statement: prob.statement,
				outcome: prob.outcome,
				verdict: prob.verdict,
				isDirectTarget: isDirect,
			});
			practiceFingerprintKeys.push(
				`${pChat.id}:${prob.problemCallId}:${prob.outcome ?? ""}:${prob.verdict ?? ""}:${isDirect ? 1 : 0}`,
			);
		}
	}

	const fingerprints = computeAtomicDeepeningFingerprints({
		node,
		notesImportedAtById,
		weakKeys: weakFingerprintKeys,
		practiceKeys: practiceFingerprintKeys,
	});

	return {
		context: {
			nodeId: node.id,
			nodeName: node.name,
			statement: node.statement,
			aliases: [...node.aliases],
			premises,
			conclusions,
			explanations,
			practiceExamples,
			weakPoints,
		},
		fingerprints,
	};
}

export function createObsidianDeepeningService(deps?: Partial<ObsidianDeepenServiceDeps>) {
	const deepeningStore = deps?.deepeningStore ?? stores.obsidianDeepeningStore;
	const readSettings = deps?.readSettings ?? (() => stores.settingsStore.readSettings());
	const keyPresentFn = deps?.providerKeyPresent ?? providerKeyPresent;
	const refreshSubFn = deps?.refreshSubscriptionCatalog ?? refreshConnectionCatalog;
	const codexErrFn = deps?.codexModelUnavailableError ?? codexModelUnavailableError;
	const piEngineForSpecFn = deps?.piEngineForSpec ?? piEngineForSpec;
	const retentionFn = deps?.retentionForSlot ?? (() => defaultRetentionForCheap(readSettings));
	const readGraphFn = deps?.readGraph ?? (() => getGraph(stores.graphStore));
	const listChatsFn = deps?.listChatSummaries ?? (() => stores.chatStore.listChats());
	const getChatFn = deps?.getChat ?? ((id: string) => stores.chatStore.getChat(id) ?? undefined);
	const readOrgFn = deps?.readOrganization ?? (() => stores.sourceOrganizationStore.read());
	const readSourcesFn = deps?.readSources ?? (() => stores.graphStore.readSources());

	async function resolveEngineOrThrow(): Promise<{ engine: PiEngine; spec: EffectiveModelSpec }> {
		const settings = readSettings();
		const spec = resolveRoleSpec("atomicDeepener", settings);
		if (!spec) {
			throw new ModelsNotConfiguredError(["cheap"]);
		}
		const customResolver = deps?.engineResolver ?? obsidianDeepenEngineOverride.current;
		if (!customResolver && isSubscriptionProvider(spec.provider)) {
			await refreshSubFn(spec.provider);
		}
		const unavailable = codexErrFn(spec.provider, spec.id);
		if (unavailable) {
			throw new ProviderKeyMissingError(spec.provider, ["cheap"]);
		}
		if (!keyPresentFn(spec.provider)) {
			throw new ProviderKeyMissingError(spec.provider, ["cheap"]);
		}
		const engine = customResolver
			? customResolver(spec)
			: piEngineForSpecFn(spec, true, undefined, retentionFn);
		if (!engine) {
			throw new ModelsNotConfiguredError(["cheap"]);
		}
		return { engine, spec };
	}

	function evaluateScope(options: ObsidianDeepenOptions = {}) {
		const scope: ObsidianDeepenScope = options.scope ?? "all";
		const redeepen = options.redeepen === true;
		const org = readOrgFn();
		const allSummaries = listChatsFn();
		const graph = readGraphFn();
		const allSources = readSourcesFn();
		const resolved = resolveObsidianScopedTargets({
			scope,
			targetId: options.targetId,
			allSummaries,
			org,
			allSources,
			graph,
			getChat: getChatFn,
			loadAllChats: false,
		});
		if (!resolved.ok) {
			throw new ObsidianDeepenRequestError(resolved.status, resolved.code, resolved.error);
		}

		const existingRecords = deepeningStore.readAllDeepenings();
		const nodesById = new Map<string, GraphNode>(graph.nodes.map((n) => [n.id, n]));
		const summaryById = new Map<string, ChatSummary>(allSummaries.map((s) => [s.id, s]));
		const sourcesById = new Map<string, NotesSource>(allSources.map((s) => [s.id, s]));
		const practiceSummaries = allSummaries.filter((s) => s.kind === "practice");

		const chatCache = new Map<string, ChatRecord | undefined>();
		const getChatCached = (chatId: string): ChatRecord | undefined => {
			if (!chatCache.has(chatId)) {
				chatCache.set(chatId, getChatFn(chatId) ?? undefined);
			}
			return chatCache.get(chatId);
		};

		const practiceCache = new Map<string, PracticeChatInsights>();
		const getPracticeInsightsCached = (chat: ChatRecord): PracticeChatInsights => {
			let hit = practiceCache.get(chat.id);
			if (!hit) {
				hit = extractPracticeInsights(chat, graph.nodes);
				practiceCache.set(chat.id, hit);
			}
			return hit;
		};

		const weakCache = new Map<string, ObsidianWeakPoint[]>();
		const getWeakPointsCached = (chat: ChatRecord, sectionId?: string): ObsidianWeakPoint[] => {
			const cacheKey = `${chat.id}:${sectionId ?? ""}`;
			let hit = weakCache.get(cacheKey);
			if (!hit) {
				const { pool } = collectNodeExplanationPool(chat, sectionId);
				hit = renderObsidianLearningRecord(chat, {
					messages: pool,
					includeHeader: false,
				}).weakPoints;
				weakCache.set(cacheKey, hit);
			}
			return hit;
		};

		const evaluatedNodes = resolved.inScopeNodes.map((node) => {
			const built = buildContextAndFingerprintsForNode({
				node,
				nodesById,
				chains: graph.chains,
				summaryById,
				sourcesById,
				org,
				getChatCached,
				getPracticeInsightsCached,
				getWeakPointsCached,
				practiceSummaries,
			});
			const existing = existingRecords[node.id];
			const hasNewSignificantSources = Boolean(
				existing && existing.significantSourceKey !== built.fingerprints.significantSourceKey,
			);
			const shouldDeepen = !existing || redeepen;
			const status: ObsidianDeepenPreflightItem["status"] = !existing
				? "new"
				: hasNewSignificantSources
					? "needs_refresh"
					: "already_deepened";
			return {
				node,
				existing,
				hasNewSignificantSources,
				shouldDeepen,
				status,
				...built,
			};
		});

		const unDeepenedCount = evaluatedNodes.filter((n) => !n.existing).length;
		const alreadyDeepenedCount = evaluatedNodes.filter((n) => Boolean(n.existing)).length;
		const toDeepenCount = evaluatedNodes.filter((n) => n.shouldDeepen).length;
		const skippedCount = evaluatedNodes.length - toDeepenCount;
		const newSourcesHintItems = evaluatedNodes.filter((n) => n.hasNewSignificantSources);

		const preflight: ObsidianDeepenPreflight = {
			scope,
			...(options.targetId ? { targetId: options.targetId } : {}),
			redeepen,
			totalInScope: evaluatedNodes.length,
			unDeepenedCount,
			alreadyDeepenedCount,
			toDeepenCount,
			skippedCount,
			newSourcesHintCount: newSourcesHintItems.length,
			newSourcesNodeNames: newSourcesHintItems.map((n) => n.node.name),
			items: evaluatedNodes.map((n) => ({
				nodeId: n.node.id,
				name: n.node.name,
				status: n.status,
				hasNewSignificantSources: n.hasNewSignificantSources,
				...(n.existing ? { deepenedAt: n.existing.deepenedAt, model: n.existing.model } : {}),
			})),
		};

		return { preflight, evaluatedNodes };
	}

	return {
		preflight(options: ObsidianDeepenOptions = {}): ObsidianDeepenPreflight {
			return evaluateScope(options).preflight;
		},

		async run(options: ObsidianDeepenOptions = {}): Promise<ObsidianDeepenRunReport> {
			const scope: ObsidianDeepenScope = options.scope ?? "all";
			const redeepen = options.redeepen === true;
			const { engine, spec } = await resolveEngineOrThrow();
			const { preflight, evaluatedNodes } = evaluateScope(options);

			const skipped: ObsidianDeepenNodeSkipped[] = [];
			const targets = evaluatedNodes.filter((item) => {
				if (!item.shouldDeepen) {
					skipped.push({
						nodeId: item.node.id,
						name: item.node.name,
						reason: "already_deepened",
						hasNewSignificantSources: item.hasNewSignificantSources,
						deepenedAt: item.existing?.deepenedAt,
					});
					return false;
				}
				return true;
			});

			const inFlightMap = getInFlightDeepenMap();
			const modelTag = `${spec.provider}:${spec.id}`;

			const runOneNode = (item: (typeof evaluatedNodes)[number]): Promise<SingleNodeSettledOutcome> => {
				const existingFlight = inFlightMap.get(item.node.id);
				if (existingFlight) {
					return existingFlight;
				}

				const flight = (async (): Promise<SingleNodeSettledOutcome> => {
					try {
						const content = await runAtomicDeepenAgent({
							context: item.context,
							engine,
							signal: options.signal,
						});
						const record: AtomicDeepeningRecord = {
							nodeId: item.node.id,
							deepenedAt: new Date().toISOString(),
							model: modelTag,
							...(spec.thinkingLevel ? { thinkingLevel: spec.thinkingLevel } : {}),
							sourceFingerprint: item.fingerprints.sourceFingerprint,
							significantSourceKey: item.fingerprints.significantSourceKey,
							provenanceCount: item.fingerprints.provenanceCount,
							significantSourceCount: item.fingerprints.significantSourceCount,
							...content,
						};
						await deepeningStore.upsertDeepening(record);
						return {
							kind: "success",
							nodeId: item.node.id,
							name: item.node.name,
							record,
							wasRedeepened: Boolean(item.existing),
						};
					} catch (err) {
						return {
							kind: "failure",
							nodeId: item.node.id,
							name: item.node.name,
							error: err instanceof Error ? err.message : String(err),
						};
					} finally {
						inFlightMap.delete(item.node.id);
					}
				})();

				inFlightMap.set(item.node.id, flight);
				return flight;
			};

			const settled = await Promise.all(targets.map((item) => runOneNode(item)));
			const deepened: ObsidianDeepenNodeSuccess[] = [];
			const failed: ObsidianDeepenNodeFailure[] = [];

			for (const outcome of settled) {
				if (outcome.kind === "success" && outcome.record) {
					deepened.push({
						nodeId: outcome.nodeId,
						name: outcome.name,
						model: outcome.record.model,
						deepenedAt: outcome.record.deepenedAt,
						status: outcome.wasRedeepened ? "redeepened" : "deepened",
					});
				} else {
					failed.push({
						nodeId: outcome.nodeId,
						name: outcome.name,
						error: outcome.error || "原子笔记深化失败",
					});
				}
			}

			return {
				ok: true,
				scope,
				...(options.targetId ? { targetId: options.targetId } : {}),
				redeepen,
				totalInScope: preflight.totalInScope,
				toDeepenCount: targets.length,
				deepenedCount: deepened.length,
				skippedCount: skipped.length,
				failedCount: failed.length,
				newSourcesHintCount: preflight.newSourcesHintCount,
				deepened,
				skipped,
				failed,
			};
		},
	};
}

let defaultService: ReturnType<typeof createObsidianDeepeningService> | undefined;

function getDefaultDeepeningService() {
	return (defaultService ??= createObsidianDeepeningService());
}

export function preflightObsidianDeepening(options: ObsidianDeepenOptions = {}): ObsidianDeepenPreflight {
	return getDefaultDeepeningService().preflight(options);
}

export function runObsidianDeepening(options: ObsidianDeepenOptions = {}): Promise<ObsidianDeepenRunReport> {
	return getDefaultDeepeningService().run(options);
}

/**
 * Pure, browser-safe Obsidian projection for Baseline Atomic Notes (Ticket 06):
 * - Zero LLM calls: deterministically formats proposition statement, aliases, folders,
 *   bidirectional single/multi-premise reasoning chains, block-anchored backlinks,
 *   external NotesSource filename provenance, practice examples, and weak points.
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ChatRecord } from "./contracts/chat.ts";
import type { GraphChain, GraphNode } from "./contracts/graph.ts";
import { resolveTargetId } from "./chains.ts";
import {
	PRACTICE_CONCLUDE_TOOL,
	PRACTICE_PROBLEM_TOOL,
	practiceProblemForCall,
	type LhMessage,
} from "./native-messages.ts";
import type { AtomicDeepeningRecord } from "./obsidian-deepening.ts";
import { formatCollapsedCallout, normalizeObsidianLatex, outcomeLabelZh, sanitizeObsidianBlockId } from "./obsidian-format.ts";

export interface AtomicNoteProvenanceSource {
	kind: "teach" | "paper-overview" | "paper-section" | "paper-synthesis" | "paper-legacy" | "notes" | "archived";
	sourceId: string;
	label: string;
	/** Vault note path without `.md`; undefined when source is external NotesSource or unsynced. */
	notePath?: string;
	/** Deterministic block anchor without leading `#^` (e.g. `"msg-m1"`). */
	blockAnchor?: string;
	/** Original filename for external NotesSource (never copied into Vault). */
	fileName?: string;
	/** Short single-line excerpt from the teacher passage. */
	excerpt?: string;
}

export interface AtomicNotePracticeExample {
	chatId: string;
	chatTitle: string;
	/** Vault practice note path without `.md`; undefined if unsynced. */
	notePath?: string;
	/** Deterministic block anchor on the posed problem (`"prob-<callId>"`). */
	problemAnchor?: string;
	/** Block anchor if this problem became a weak point (`"weak-N"`). */
	weakAnchor?: string;
	statement: string;
	mode?: string;
	outcome?: string;
	verdict?: string;
	/** True when explicitly targeted (`problem.target` or `graph-context`); false when topic-matched via folder. */
	isDirectTarget: boolean;
}

export interface AtomicNoteWeakPoint {
	sourceTitle: string;
	notePath?: string;
	anchorId: string;
	reason: string;
	label: string;
}

export interface RenderObsidianAtomicNoteInput {
	node: GraphNode;
	nodesById: ReadonlyMap<string, GraphNode>;
	chains: readonly GraphChain[];
	/** Map from GraphNode.id -> Vault relative path without `.md` for notes present in Vault. */
	atomicNotePathById: ReadonlyMap<string, string>;
	/** All LearnHarness folder paths associated with this proposition (e.g. `["数学/线性代数"]`). */
	folders: readonly string[];
	/** Map from folder path -> `_索引` path without `.md` for folders present in Vault. */
	folderIndexPathByFolder?: ReadonlyMap<string, string>;
	provenanceSources: readonly AtomicNoteProvenanceSource[];
	practiceExamples?: readonly AtomicNotePracticeExample[];
	weakPoints?: readonly AtomicNoteWeakPoint[];
	/** Optional persisted AI deepening content merged into `托管区` cleanly (zero-LLM at sync time). */
	deepening?: AtomicDeepeningRecord | null;
	/** Optional deepened marker; defaults to `"deepened"` when `deepening` is provided, else `"basic"`. */
	deepenStatus?: "basic" | "deepened";
}

export interface RenderedObsidianAtomicNote {
	lhId: string;
	title: string;
	managedBody: string;
	tags: string[];
	aliases: string[];
	folders: string[];
	sources: string[];
	deepenStatus: "basic" | "deepened";
}

export function escapeObsidianLinkDisplay(text: string): string {
	return text
		.replace(/[\r\n]+/g, " ")
		.replace(/\s+/g, " ")
		.replace(/\|/g, "｜")
		.replace(/\[/g, "(")
		.replace(/\]/g, ")")
		.trim();
}

export function formatAtomicNodeLink(
	nodeId: string,
	nodesById: ReadonlyMap<string, GraphNode>,
	atomicNotePathById: ReadonlyMap<string, string>,
): string {
	const targetNode = nodesById.get(nodeId);
	const displayName = escapeObsidianLinkDisplay(targetNode?.name ?? nodeId);
	const targetPath = atomicNotePathById.get(nodeId);
	if (targetPath) {
		return `[[${targetPath}|${displayName}]]`;
	}
	return `${displayName}（未同步）`;
}

function normalizeSingleLine(text: string, maxLen = 140): string {
	const oneLine = normalizeObsidianLatex(text).replace(/\s+/g, " ").trim();
	if (oneLine.length <= maxLen) return oneLine;
	return `${oneLine.slice(0, maxLen - 1).trimEnd()}…`;
}

function isWeakPracticeOutcome(outcome?: string): boolean {
	return outcome === "surrendered" || outcome === "movedOn" || outcome === "dismissed";
}

export function matchPracticeProblemToNode(params: {
	nodeId: string;
	problem: Pick<PracticeProblemInsight, "targetNodeIds">;
	contextNodeIds: readonly string[];
	practiceFolderId: string | null;
	nodeFolderIds: ReadonlySet<string>;
}): { matched: true; isDirectTarget: boolean } | { matched: false } {
	const isDirectTarget =
		params.problem.targetNodeIds.includes(params.nodeId) ||
		(params.problem.targetNodeIds.length === 0 && params.contextNodeIds.includes(params.nodeId));
	const isTopic =
		!isDirectTarget &&
		params.practiceFolderId !== null &&
		params.nodeFolderIds.has(params.practiceFolderId);
	if (!isDirectTarget && !isTopic) {
		return { matched: false };
	}
	return { matched: true, isDirectTarget };
}

/**
 * Render a zero-LLM baseline atomic note's managed body & controlled metadata.
 */
export function renderObsidianAtomicNote(input: RenderObsidianAtomicNoteInput): RenderedObsidianAtomicNote {
	const {
		node,
		nodesById,
		chains,
		atomicNotePathById,
		folders,
		folderIndexPathByFolder,
		provenanceSources,
		practiceExamples = [],
		weakPoints = [],
		deepening = null,
		deepenStatus: explicitDeepenStatus,
	} = input;
	const deepenStatus = explicitDeepenStatus ?? (deepening ? "deepened" : "basic");

	const cleanFolders = Array.from(new Set(folders.map((f) => f.trim()).filter(Boolean)));
	const cleanAliases = Array.from(
		new Set(
			node.aliases
				.map((a) => a.replace(/\s+/g, " ").trim())
				.filter((a) => a.length > 0 && a !== node.name.trim()),
		),
	);
	const sourceLabels = Array.from(
		new Set(
			provenanceSources
				.map((s) => (s.fileName?.trim() || s.label.trim()))
				.filter(Boolean),
		),
	);

	const hasDirectPracticeWeak = practiceExamples.some(
		(ex) => ex.isDirectTarget && (Boolean(ex.weakAnchor) || isWeakPracticeOutcome(ex.outcome)),
	);
	const hasWeakSignal = weakPoints.length > 0 || hasDirectPracticeWeak;

	const tags: string[] = ["lh/原子笔记"];
	for (const folder of cleanFolders) {
		tags.push(`lh/主题/${folder}`);
	}
	if (hasWeakSignal) {
		tags.push("lh/薄弱点");
	}
	if (deepenStatus === "deepened") {
		tags.push("lh/已深化");
	}

	const folderDisplayLinks = cleanFolders.map((folder) => {
		const idxPath = folderIndexPathByFolder?.get(folder);
		return idxPath ? `[[${idxPath}|${escapeObsidianLinkDisplay(folder)}]]` : folder;
	});

	const metaLines: string[] = [];
	if (folderDisplayLinks.length > 0) {
		metaLines.push(`- **所属主题：** ${folderDisplayLinks.join(" · ")}`);
	}
	if (cleanAliases.length > 0) {
		metaLines.push(`- **别名 / 曾用表述：** ${cleanAliases.map((a) => `\`${a}\``).join("、")}`);
	}
	metaLines.push(
		`- **深化状态：** ${deepenStatus === "deepened" ? "AI 深化版" : "基础版（离线零模型生成）"}`,
	);
	if (deepenStatus === "deepened" && deepening) {
		metaLines.push(
			`- **深化模型：** \`${deepening.model}\`（${deepening.deepenedAt.slice(0, 10)}）`,
		);
	}

	// Reasoning chains: incoming (premises -> node) and outgoing (node + co-premises -> conclusion)
	const incomingChains = chains
		.filter((c) => c.conclusion === node.id && c.premises.length > 0)
		.sort((a, b) => a.id.localeCompare(b.id));
	const outgoingChains = chains
		.filter((c) => c.premises.includes(node.id))
		.sort((a, b) => a.id.localeCompare(b.id));

	const incomingLines: string[] = [];
	for (const chain of incomingChains) {
		const premiseLinks = chain.premises.map((pid) => formatAtomicNodeLink(pid, nodesById, atomicNotePathById));
		if (chain.premises.length === 1) {
			const pid = chain.premises[0]!;
			const pStmt = nodesById.get(pid)?.statement;
			const detail = pStmt ? ` — ${normalizeSingleLine(pStmt, 100)}` : "";
			incomingLines.push(`- ${premiseLinks[0]} → **${escapeObsidianLinkDisplay(node.name)}**${detail}`);
		} else {
			incomingLines.push(`- 联合前提：${premiseLinks.join(" + ")} ⟹ **${escapeObsidianLinkDisplay(node.name)}**`);
		}
	}

	const outgoingLines: string[] = [];
	for (const chain of outgoingChains) {
		const conclusionLink = formatAtomicNodeLink(chain.conclusion, nodesById, atomicNotePathById);
		const coPremises = chain.premises.filter((pid) => pid !== node.id);
		if (coPremises.length === 0) {
			const cStmt = nodesById.get(chain.conclusion)?.statement;
			const detail = cStmt ? ` — ${normalizeSingleLine(cStmt, 100)}` : "";
			outgoingLines.push(`- **${escapeObsidianLinkDisplay(node.name)}** → ${conclusionLink}${detail}`);
		} else {
			const coLinks = coPremises.map((pid) => formatAtomicNodeLink(pid, nodesById, atomicNotePathById));
			outgoingLines.push(`- **${escapeObsidianLinkDisplay(node.name)}** + ${coLinks.join(" + ")} ⟹ ${conclusionLink}`);
		}
	}

	// Provenance & practice examples & weak points
	const sourceLines: string[] = [];
	for (const src of provenanceSources) {
		if (src.kind === "notes") {
			const fname = src.fileName || src.label;
			sourceLines.push(`- **外部导入笔记源：** \`${fname}\`（仅标注原始文件名，未复制外部原文件）`);
			continue;
		}
		const kindBadge =
			src.kind === "teach"
				? "教学会话"
				: src.kind === "paper-section"
					? "论文精读分节"
					: src.kind === "paper-overview"
						? "论文全篇鸟瞰"
						: src.kind === "paper-synthesis"
							? "论文收尾复盘"
							: src.kind === "paper-legacy"
								? "论文精读"
								: "历史记录";
		if (src.notePath) {
			const anchor = src.blockAnchor ? `#^${src.blockAnchor}` : "";
			const link = `[[${src.notePath}${anchor}|${escapeObsidianLinkDisplay(src.label)}]]`;
			const excerptPart = src.excerpt ? `：${normalizeSingleLine(src.excerpt, 120)}` : "";
			sourceLines.push(`- **[${kindBadge}]** ${link}${excerptPart}`);
		} else {
			sourceLines.push(`- **[${kindBadge}]** ${src.label}（尚未同步至同步库）`);
		}
	}

	const practiceLines: string[] = [];
	for (const ex of practiceExamples) {
		const tagPrefix = ex.isDirectTarget ? "关联练习" : "同主题练习参考";
		const outcomeText = outcomeLabelZh(ex.outcome);
		const weakSuffix =
			ex.weakAnchor && ex.notePath
				? ` · [[${ex.notePath}#^${ex.weakAnchor}|错题卡点 #lh/薄弱点]]`
				: isWeakPracticeOutcome(ex.outcome)
					? " · **薄弱点** #lh/薄弱点"
					: "";
		const targetLink = ex.notePath
			? `[[${ex.notePath}${ex.problemAnchor ? `#^${ex.problemAnchor}` : ""}|${escapeObsidianLinkDisplay(ex.chatTitle)}]]`
			: `${ex.chatTitle}（尚未同步至同步库）`;
		const verdictPart = ex.verdict ? ` — ${normalizeSingleLine(ex.verdict, 100)}` : "";
		practiceLines.push(
			`- **[${tagPrefix} · ${outcomeText}]** ${targetLink}${weakSuffix}：${normalizeSingleLine(ex.statement, 110)}${verdictPart}`,
		);
	}

	const weakLines: string[] = [];
	for (const w of weakPoints) {
		if (w.notePath) {
			weakLines.push(
				`- **薄弱点（${w.reason}）：** [[${w.notePath}#^${w.anchorId}|${escapeObsidianLinkDisplay(w.sourceTitle)} · ${escapeObsidianLinkDisplay(w.label)}]] #lh/薄弱点`,
			);
		} else {
			weakLines.push(`- **薄弱点（${w.reason}）：** ${w.sourceTitle} · ${w.label} #lh/薄弱点`);
		}
	}

	const coreLines: string[] = [normalizeObsidianLatex(node.statement.trim())];
	if (cleanAliases.length > 0) {
		coreLines.push(`**等价表述：** ${cleanAliases.map((a) => normalizeObsidianLatex(a)).join("；")}`);
	}

	const provenanceAndExamples: string[] = [];
	if (sourceLines.length > 0) {
		provenanceAndExamples.push(`### 出处回链\n\n${sourceLines.join("\n")}`);
	} else {
		provenanceAndExamples.push("### 出处回链\n\n（暂无可定位来源记录）");
	}
	if (practiceLines.length > 0) {
		provenanceAndExamples.push(`### 练习例证与实战卡点\n\n${practiceLines.join("\n")}`);
	}
	if (weakLines.length > 0) {
		provenanceAndExamples.push(`### 关联薄弱点\n\n${weakLines.join("\n")}`);
	}

	const bodyParts: string[] = [
		`# ${node.name}`,
		tags.map((t) => `#${t}`).join(" "),
		metaLines.join("\n"),
		`## 核心陈述\n\n${coreLines.join("\n\n")}`,
		[
			"## 推理逻辑脉络",
			`### 前提 / 依赖\n\n${incomingLines.length > 0 ? incomingLines.join("\n") : "（暂无前置前提）"}`,
			`### 推论 / 延伸\n\n${outgoingLines.length > 0 ? outgoingLines.join("\n") : "（暂无后续推论）"}`,
		].join("\n\n"),
		`## 来源与例证\n\n${provenanceAndExamples.join("\n\n")}`,
	];

	if (deepenStatus === "deepened" && deepening) {
		const qaBlocks = deepening.selfCheckQuestions
			.slice(0, 2)
			.map((qa, idx) => {
				const questionLine = `**自测 ${idx + 1}：** ${normalizeObsidianLatex(qa.question.trim())}`;
				const answerCallout = formatCollapsedCallout("question", "查看参考答案与解析", [
					normalizeObsidianLatex(qa.answer.trim()),
				]);
				return `${questionLine}\n\n${answerCallout}`;
			})
			.filter(Boolean);

		const deepenedSubsections = [
			"## AI 深化解析",
			`### 核心直觉\n\n${normalizeObsidianLatex(deepening.intuition.trim())}`,
			`### 公式与适用条件 / 边界\n\n${normalizeObsidianLatex(deepening.conditionsAndBoundaries.trim())}`,
			`### 常见误区与反例\n\n${normalizeObsidianLatex(deepening.pitfallsAndCounterexamples.trim())}`,
		];
		if (qaBlocks.length > 0) {
			deepenedSubsections.push(`### 离线自测问答\n\n${qaBlocks.join("\n\n")}`);
		}
		bodyParts.push(deepenedSubsections.join("\n\n"));
	}

	return {
		lhId: `node:${node.id}`,
		title: node.name,
		managedBody: bodyParts.join("\n\n"),
		tags,
		aliases: cleanAliases,
		folders: cleanFolders,
		sources: sourceLabels,
		deepenStatus,
	};
}

export interface ObsidianAssociatedAtomicNote {
	nodeId: string;
	name: string;
	notePath: string;
	statement?: string;
	roleLabel?: string;
}

export function renderAssociatedAtomicNotesSection(
	notes: readonly ObsidianAssociatedAtomicNote[] | undefined,
): string | null {
	if (!notes || notes.length === 0) return null;
	const lines = notes.map((n) => {
		const link = `[[${n.notePath}|${escapeObsidianLinkDisplay(n.name)}]]`;
		const role = n.roleLabel ? `（${n.roleLabel}）` : "";
		const stmt = n.statement ? ` — ${normalizeSingleLine(n.statement, 100)}` : "";
		return `- ${link}${role}${stmt}`;
	});
	return `## 关联原子笔记\n\n${lines.join("\n")}`;
}

export interface PracticeProblemInsight {
	problemCallId: string;
	problemAnchor: string;
	statement: string;
	mode?: string;
	targetNodeIds: string[];
	outcome?: string;
	verdict?: string;
	weakAnchor?: string;
}

export interface PracticeChatInsights {
	contextNodeIds: string[];
	problems: PracticeProblemInsight[];
}

function cleanToolCallIds(messages: readonly LhMessage[]): Set<string> {
	const ids = new Set<string>();
	for (const m of messages) {
		if (m.role === "toolResult" && !m.isError) ids.add(m.toolCallId);
	}
	return ids;
}

/**
 * Extract explicit `graph-context` propositions, posed practice problems (`target`, `mode`, `statement`),
 * conclude outcomes/verdicts, and matching weak anchors from a practice ChatRecord.
 */
export function extractPracticeInsights(
	chat: Pick<ChatRecord, "messages">,
	graphNodes: ReadonlyArray<Pick<GraphNode, "id" | "name">>,
	weakPoints: ReadonlyArray<{ anchorId: string; problemCallId?: string }> = [],
): PracticeChatInsights {
	const contextNodeIds: string[] = [];
	const seenContext = new Set<string>();
	const weakByProblemCall = new Map<string, string>();
	for (const w of weakPoints) {
		if (w.problemCallId && !weakByProblemCall.has(w.problemCallId)) {
			weakByProblemCall.set(w.problemCallId, w.anchorId);
		}
	}

	const clean = cleanToolCallIds(chat.messages);
	const problems: PracticeProblemInsight[] = [];
	const problemByCallId = new Map<string, PracticeProblemInsight>();

	for (const message of chat.messages) {
		if (message.role === "custom" && message.customType === "graph-context") {
			const props = (message.details as { propositions?: unknown } | undefined)?.propositions;
			if (Array.isArray(props)) {
				for (const item of props) {
					const rawId = typeof (item as { id?: unknown })?.id === "string" ? (item as { id: string }).id : "";
					const resolved = rawId ? (resolveTargetId(rawId, graphNodes) ?? rawId) : "";
					if (resolved && !seenContext.has(resolved)) {
						seenContext.add(resolved);
						contextNodeIds.push(resolved);
					}
				}
			}
			continue;
		}
		if (message.role !== "assistant") continue;
		const assistant = message as AssistantMessage & { id: string };
		for (let bi = 0; bi < assistant.content.length; bi++) {
			const block = assistant.content[bi]!;
			if (block.type !== "toolCall" || !clean.has(block.id)) continue;

			if (block.name === PRACTICE_CONCLUDE_TOOL) {
				const args = (block.arguments ?? {}) as { outcome?: unknown; verdict?: unknown };
				const outcome = typeof args.outcome === "string" ? args.outcome.trim() : undefined;
				const verdict = typeof args.verdict === "string" ? args.verdict.trim() : undefined;
				// Associate with the newest prior clean posed problem
				const latest = problems.at(-1);
				if (latest && latest.outcome === undefined) {
					latest.outcome = outcome;
					latest.verdict = verdict;
				}
				continue;
			}

			const pose = practiceProblemForCall(chat.messages, {
				messageId: message.id,
				contentIndex: bi,
				toolCallId: block.id,
				toolName: block.name,
			});
			if (!pose) continue;
			const input = (pose.input ?? {}) as {
				statement?: unknown;
				mode?: unknown;
				target?: unknown;
			};
			const statement = typeof input.statement === "string" ? input.statement.trim() : "";
			const mode = typeof input.mode === "string" ? input.mode.trim() : undefined;
			const rawTargets = Array.isArray(input.target) ? input.target : [];
			const targetNodeIds = Array.from(
				new Set(
					rawTargets
						.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
						.map((t) => resolveTargetId(t, graphNodes) ?? t),
				),
			);
			const insight: PracticeProblemInsight = {
				problemCallId: block.id,
				problemAnchor: `prob-${sanitizeObsidianBlockId(block.id)}`,
				statement: statement || "(练习题)",
				mode,
				targetNodeIds,
				weakAnchor: weakByProblemCall.get(block.id),
			};
			problems.push(insight);
			problemByCallId.set(block.id, insight);
		}
	}

	return { contextNodeIds, problems };
}

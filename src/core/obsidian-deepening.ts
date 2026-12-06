import { createHash } from "node:crypto";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { GraphNode } from "./contracts/graph.ts";

export interface AtomicDeepeningSelfCheck {
	question: string;
	answer: string;
}

export interface AtomicDeepeningContent {
	intuition: string;
	conditionsAndBoundaries: string;
	pitfallsAndCounterexamples: string;
	selfCheckQuestions: AtomicDeepeningSelfCheck[];
}

export interface AtomicDeepeningRecord extends AtomicDeepeningContent {
	nodeId: string;
	deepenedAt: string;
	model: string;
	thinkingLevel?: ThinkingLevel;
	/** Full content/provenance fingerprint for traceability. */
	sourceFingerprint: string;
	/** Signature of significant sources (unique provenances, notes timestamps, weak points, practice targets). */
	significantSourceKey: string;
	provenanceCount: number;
	significantSourceCount: number;
}

export type ObsidianDeepenScope = "all" | "folder" | "chat";

export interface ObsidianDeepenPreflightItem {
	nodeId: string;
	name: string;
	status: "new" | "already_deepened" | "needs_refresh";
	hasNewSignificantSources: boolean;
	deepenedAt?: string;
	model?: string;
}

export interface ObsidianDeepenPreflight {
	scope: ObsidianDeepenScope;
	targetId?: string;
	redeepen: boolean;
	totalInScope: number;
	unDeepenedCount: number;
	alreadyDeepenedCount: number;
	toDeepenCount: number;
	skippedCount: number;
	newSourcesHintCount: number;
	newSourcesNodeNames: string[];
	items: ObsidianDeepenPreflightItem[];
}

export interface ObsidianDeepenNodeSuccess {
	nodeId: string;
	name: string;
	model: string;
	deepenedAt: string;
	status: "deepened" | "redeepened";
}

export interface ObsidianDeepenNodeSkipped {
	nodeId: string;
	name: string;
	reason: "already_deepened";
	hasNewSignificantSources: boolean;
	deepenedAt?: string;
}

export interface ObsidianDeepenNodeFailure {
	nodeId: string;
	name: string;
	error: string;
}

export interface ObsidianDeepenRunReport {
	ok: true;
	scope: ObsidianDeepenScope;
	targetId?: string;
	redeepen: boolean;
	totalInScope: number;
	toDeepenCount: number;
	deepenedCount: number;
	skippedCount: number;
	failedCount: number;
	newSourcesHintCount: number;
	deepened: ObsidianDeepenNodeSuccess[];
	skipped: ObsidianDeepenNodeSkipped[];
	failed: ObsidianDeepenNodeFailure[];
}

export interface AtomicDeepenPromptContext {
	nodeId: string;
	nodeName: string;
	statement: string;
	aliases: string[];
	premises: Array<{ name: string; statement: string }>;
	conclusions: Array<{ name: string; statement: string }>;
	explanations: Array<{ sourceLabel: string; text: string }>;
	practiceExamples: Array<{
		chatTitle: string;
		statement: string;
		outcome?: string;
		verdict?: string;
		isDirectTarget: boolean;
	}>;
	weakPoints: Array<{
		sourceTitle: string;
		reason: string;
		label: string;
	}>;
}

export interface AtomicDeepeningFingerprints {
	sourceFingerprint: string;
	significantSourceKey: string;
	provenanceCount: number;
	significantSourceCount: number;
}

function sha256Json(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value), "utf-8").digest("hex");
}

/**
 * Compute deterministic provenance & full-source fingerprints for a proposition node
 * so preflight checks detect when new significant sources (sessions, paper sections,
 * imported notes, weak points, or practice records) arrived after the last deepening.
 */
export function computeAtomicDeepeningFingerprints(input: {
	node: Pick<GraphNode, "id" | "statement" | "aliases" | "provenance">;
	notesImportedAtById?: ReadonlyMap<string, string>;
	weakKeys?: readonly string[];
	practiceKeys?: readonly string[];
}): AtomicDeepeningFingerprints {
	const provKeys = Array.from(
		new Set(
			input.node.provenance.map((pt) => {
				const noteTs = input.notesImportedAtById?.get(pt.chatId) ?? "";
				return `${pt.chatId}|${pt.sectionId ?? ""}|${pt.messageId ?? ""}|${noteTs}`;
			}),
		),
	).sort();

	const cleanWeakKeys = Array.from(new Set((input.weakKeys ?? []).map((k) => k.trim()).filter(Boolean))).sort();
	const cleanPracticeKeys = Array.from(new Set((input.practiceKeys ?? []).map((k) => k.trim()).filter(Boolean))).sort();

	const significantPayload = {
		provenance: provKeys,
		weakKeys: cleanWeakKeys,
		practiceKeys: cleanPracticeKeys,
	};
	const significantSourceKey = sha256Json(significantPayload);
	const sourceFingerprint = sha256Json({
		statement: input.node.statement.trim(),
		aliases: [...input.node.aliases].map((a) => a.trim()).filter(Boolean).sort(),
		significantSourceKey,
	});

	return {
		sourceFingerprint,
		significantSourceKey,
		provenanceCount: input.node.provenance.length,
		significantSourceCount: provKeys.length + cleanWeakKeys.length + cleanPracticeKeys.length,
	};
}

function truncateText(text: string, maxChars: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= maxChars) return trimmed;
	return `${trimmed.slice(0, maxChars).trimEnd()}…`;
}

/**
 * Build the structured Chinese prompt fed to the atomic-note deepening agent,
 * combining proposition identity, logical neighbors, original teaching/paper prose,
 * practice examples, and learner weak points.
 */
export function buildAtomicDeepenPromptText(ctx: AtomicDeepenPromptContext): string {
	const lines: string[] = [
		`请围绕以下知识图谱命题生成结构化、可脱离原对话独立复习的 AI 深化内容：`,
		"",
		`## 目标命题`,
		`- **名称：** ${ctx.nodeName}`,
		`- **核心陈述：** ${ctx.statement}`,
	];

	if (ctx.aliases.length > 0) {
		lines.push(`- **别名 / 曾用表述：** ${ctx.aliases.join("；")}`);
	}

	if (ctx.premises.length > 0 || ctx.conclusions.length > 0) {
		lines.push("", "## 推理逻辑上下游");
		for (const p of ctx.premises) {
			lines.push(`- 前提「${p.name}」：${p.statement}`);
		}
		for (const c of ctx.conclusions) {
			lines.push(`- 推论「${c.name}」：${c.statement}`);
		}
	}

	if (ctx.explanations.length > 0) {
		lines.push("", "## 原讲解 / 论文精读上下文");
		let remainingBudget = 8000;
		for (const exp of ctx.explanations) {
			if (remainingBudget <= 0) break;
			const snippet = truncateText(exp.text, Math.min(2400, remainingBudget));
			if (!snippet) continue;
			remainingBudget -= snippet.length;
			lines.push(`### 来源：${exp.sourceLabel}`, snippet, "");
		}
	}

	if (ctx.practiceExamples.length > 0) {
		lines.push("", "## 关联练习例证与错题诊断");
		for (const ex of ctx.practiceExamples.slice(0, 8)) {
			const statusParts = [
				ex.isDirectTarget ? "直接靶向练习" : "同主题关联练习",
				ex.outcome ? `结果=${ex.outcome}` : undefined,
				ex.verdict ? `诊断=${ex.verdict}` : undefined,
			].filter(Boolean);
			lines.push(`- [${ex.chatTitle}] ${truncateText(ex.statement, 500)}（${statusParts.join("，")}）`);
		}
	}

	if (ctx.weakPoints.length > 0) {
		lines.push("", "## 学习者历史薄弱点");
		for (const wp of ctx.weakPoints.slice(0, 10)) {
			lines.push(`- [${wp.sourceTitle}]（${wp.reason}）：${truncateText(wp.label, 300)}`);
		}
	}

	lines.push(
		"",
		"## 输出要求",
		"1. `intuition`（核心直觉）：用通俗却精准的物理/几何/语义直觉讲透为什么命题成立，帮助离线快速回想。",
		"2. `conditionsAndBoundaries`（公式与适用条件/边界）：明确核心公式或结构化表述，严格列出成立所需的前提假设、边界条件与失效场景（公式用 `$...$` 或 `$$...$$`）。",
		"3. `pitfallsAndCounterexamples`（常见误区与反例）：优先结合上述薄弱点与练习错因，给出具体误区剖析与反例。",
		"4. `selfCheckQuestions`（1–2 道自测问答）：设计 1–2 道能检验本质理解的主动回忆题，每题含 `question` 与简洁清晰的 `answer`（含关键推导步骤）。",
		"请直接调用 `submit_atomic_deepening` 工具提交结果。",
	);

	return lines.join("\n");
}

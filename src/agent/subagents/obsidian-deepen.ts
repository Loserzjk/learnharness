import { Type, type Static } from "typebox";
import {
	buildAtomicDeepenPromptText,
	type AtomicDeepenPromptContext,
	type AtomicDeepeningContent,
} from "../../core/obsidian-deepening.ts";
import type { PiEngine } from "../models.ts";
import { runSubmitAgent } from "./submit-agent.ts";

const SelfCheckQuestionSchema = Type.Object({
	question: Type.String({ minLength: 1 }),
	answer: Type.String({ minLength: 1 }),
});

const AtomicDeepeningSubmitSchema = Type.Object({
	intuition: Type.String({ minLength: 1 }),
	conditionsAndBoundaries: Type.String({ minLength: 1 }),
	pitfallsAndCounterexamples: Type.String({ minLength: 1 }),
	selfCheckQuestions: Type.Array(SelfCheckQuestionSchema, { minItems: 1, maxItems: 2 }),
});

type RawAtomicDeepening = Static<typeof AtomicDeepeningSubmitSchema>;

const ATOMIC_DEEPEN_SYSTEM_PROMPT = `你是知识库深度精炼助手，负责为 LearnHarness 的知识图谱原子命题补充结构化、严谨、便于离线主动回忆的深度学习笔记。

严格要求：
1. 忠于提供给你的核心陈述、原讲解上下文、练习例证与薄弱点，不得编造无依据的假事实；若存在多个推导前提或反例，确保数学符号或公式严谨准确（行内用 $...$，独立公式用 $$...$$）。
2. 核心直觉（intuition）：提炼最核心的几何、物理或直觉理解，1–3 段简洁精炼。
3. 公式与适用条件 / 边界（conditionsAndBoundaries）：明确写出核心公式（如适用）及每条生效前提、边界与反常情形。
4. 常见误区与反例（pitfallsAndCounterexamples）：针对学习者真实错因、薄弱点或经典反例展开澄清。
5. 自测问答（selfCheckQuestions）：必须提供 1–2 道能考察是否真正理解边界/反例的短问答题。
6. 仅通过调用 \`submit_atomic_deepening\` 工具返回结构化结果。`;

function healSelfCheckArray(raw: unknown): unknown {
	if (!raw || typeof raw !== "object") return raw;
	const copy = { ...(raw as Record<string, unknown>) };
	if (typeof copy.selfCheckQuestions === "string" && copy.selfCheckQuestions.trim()) {
		try {
			const parsed: unknown = JSON.parse(copy.selfCheckQuestions);
			if (Array.isArray(parsed)) copy.selfCheckQuestions = parsed;
		} catch {
			// leave for TypeBox validation retry
		}
	}
	return copy;
}

export async function runAtomicDeepenAgent(opts: {
	context: AtomicDeepenPromptContext;
	engine: PiEngine;
	signal?: AbortSignal;
}): Promise<AtomicDeepeningContent> {
	const prompt = buildAtomicDeepenPromptText(opts.context);

	return runSubmitAgent<AtomicDeepeningContent>({
		role: "atomicDeepener",
		toolName: "submit_atomic_deepening",
		toolDescription: "提交原子笔记的结构化 AI 深化内容（核心直觉、适用条件与边界、常见误区与反例、1–2 道自测问答）。",
		parameters: AtomicDeepeningSubmitSchema,
		fill: (raw: RawAtomicDeepening): AtomicDeepeningContent => ({
			intuition: raw.intuition.trim(),
			conditionsAndBoundaries: raw.conditionsAndBoundaries.trim(),
			pitfallsAndCounterexamples: raw.pitfallsAndCounterexamples.trim(),
			selfCheckQuestions: raw.selfCheckQuestions.slice(0, 2).map((q) => ({
				question: q.question.trim(),
				answer: q.answer.trim(),
			})),
		}),
		prepareArguments: healSelfCheckArray,
		validate: (value) => {
			if (!value.intuition) return "intuition 不能为空";
			if (!value.conditionsAndBoundaries) return "conditionsAndBoundaries 不能为空";
			if (!value.pitfallsAndCounterexamples) return "pitfallsAndCounterexamples 不能为空";
			if (value.selfCheckQuestions.length < 1 || value.selfCheckQuestions.length > 2) {
				return "selfCheckQuestions 必须包含 1 到 2 道自测题";
			}
			for (const item of value.selfCheckQuestions) {
				if (!item.question || !item.answer) {
					return "每道自测题的 question 与 answer 都不能为空";
				}
			}
			return null;
		},
		systemPrompt: ATOMIC_DEEPEN_SYSTEM_PROMPT,
		prompt,
		engine: opts.engine,
		signal: opts.signal,
		maxTurns: 3,
		onStep: () => {},
		neverSubmitted: `原子命题「${opts.context.nodeName}」未提交有效的结构化深化内容。`,
	});
}

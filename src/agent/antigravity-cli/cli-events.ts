import type { Usage } from "@earendil-works/pi-ai";

export type AntigravityCliUsage = Partial<Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">>;

export type AntigravityCliEvent =
	| { type: "init"; conversationId: string; tools: string[] }
	| { type: "textDelta"; stepIndex: number; text: string; done: boolean; usage?: AntigravityCliUsage }
	| { type: "agentDone"; stepIndex: number; usage?: AntigravityCliUsage }
	| { type: "toolActive"; stepIndex: number; toolName: string; parameters?: Record<string, unknown> }
	| { type: "toolDone"; stepIndex: number; toolName: string }
	| { type: "toolError"; stepIndex: number; toolName: string; message: string }
	| { type: "resultSuccess"; response: string; usage?: AntigravityCliUsage; deniedActions?: string[] }
	| { type: "resultError"; status: string; error: string; response: string };

type RawUsage = {
	input_tokens?: number | null;
	output_tokens?: number | null;
	cache_read_tokens?: number | null;
};

type RawStepUpdate = {
	conversation_id?: string;
	step_index?: number;
	state?: string;
	step_type?: string;
	tool_name?: string;
	text_delta?: string;
	usage?: RawUsage;
	tool_info?: {
		name?: string;
		parameters?: Record<string, unknown>;
		error?: { type?: string; message?: string };
	};
};

type RawResult = {
	conversation_id?: string;
	status?: string;
	response?: string;
	error?: string;
	usage?: RawUsage;
	denied_actions?: { action?: string; display_name?: string }[];
};

type RawLine = {
	event?: string;
	conversation_id?: string;
	init?: { tools?: string[] };
	step_update?: RawStepUpdate;
	result?: RawResult;
};

function toUsage(raw: RawUsage | undefined): AntigravityCliUsage | undefined {
	if (!raw) return undefined;
	const usage: AntigravityCliUsage = {};
	if (typeof raw.input_tokens === "number") usage.input = raw.input_tokens;
	if (typeof raw.output_tokens === "number") usage.output = raw.output_tokens;
	if (typeof raw.cache_read_tokens === "number") usage.cacheRead = raw.cache_read_tokens;
	return usage;
}

export function parseAntigravityCliLine(line: string): AntigravityCliEvent | null {
	let parsed: RawLine;
	try {
		parsed = JSON.parse(line) as RawLine;
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object") return null;

	switch (parsed.event) {
		case "init":
			return {
				type: "init",
				conversationId: typeof parsed.conversation_id === "string" ? parsed.conversation_id : "",
				tools: Array.isArray(parsed.init?.tools) ? parsed.init.tools.filter((t): t is string => typeof t === "string") : [],
			};

		case "step_update": {
			const step = parsed.step_update;
			if (!step || typeof step !== "object") return null;
			const stepIndex = typeof step.step_index === "number" ? step.step_index : -1;

			if (step.step_type === "agent_response") {
				const done = step.state === "DONE";
				const usage = done ? toUsage(step.usage) : undefined;
				if (typeof step.text_delta === "string" && step.text_delta.length > 0) {
					return { type: "textDelta", stepIndex, text: step.text_delta, done, usage };
				}
				if (done) return { type: "agentDone", stepIndex, usage };
				return null;
			}

			if (step.step_type === "tool") {
				const toolName = typeof step.tool_name === "string" ? step.tool_name : (typeof step.tool_info?.name === "string" ? step.tool_info.name : "");
				if (!toolName) return null;
				if (step.state === "ACTIVE") {
					return { type: "toolActive", stepIndex, toolName, parameters: step.tool_info?.parameters };
				}
				if (step.state === "DONE") {
					return { type: "toolDone", stepIndex, toolName };
				}
				if (step.state === "ERROR") {
					const message = step.tool_info?.error?.message ?? "Tool execution failed";
					return { type: "toolError", stepIndex, toolName, message };
				}
			}
			return null;
		}

		case "result": {
			const result = parsed.result;
			if (!result || typeof result !== "object") return null;
			const status = typeof result.status === "string" ? result.status : "ERROR";
			const response = typeof result.response === "string" ? result.response : "";
			if (status === "SUCCESS") {
				const deniedActions = Array.isArray(result.denied_actions)
					? result.denied_actions.map((d) => d.display_name || d.action || "tool").filter(Boolean)
					: undefined;
				return {
					type: "resultSuccess",
					response,
					usage: toUsage(result.usage),
					...(deniedActions && deniedActions.length > 0 ? { deniedActions } : {}),
				};
			}
			return {
				type: "resultError",
				status,
				error: typeof result.error === "string" && result.error ? result.error : `Antigravity CLI finished with status ${status}`,
				response,
			};
		}

		default:
			return null;
	}
}

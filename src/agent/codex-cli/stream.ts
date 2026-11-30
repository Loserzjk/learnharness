import { isDeepStrictEqual } from "node:util";
import { homedir, tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type AssistantMessageEventStream, type Message, type Model, type SimpleStreamOptions, type StreamFunction, type ToolResultMessage, type ToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { addLiveProcess, getLiveProcess, removeLiveProcess } from "../claude-code/live-processes.ts";
import { configurationForReuse, conversationForReuse } from "../claude-code/reuse-context.ts";
import { offerWorkerContinuation } from "../worker-request-admission.ts";
import { openCodexAppServer, type CodexAppServer } from "./app-server.ts";
import { getCodexBinary } from "./binary.ts";

type CodexInput =
	| { type: "text"; text: string; text_elements: [] }
	| { type: "image"; url: string };

function globalCodexHome(): string {
	return resolve(process.env.CODEX_HOME || join(homedir(), ".codex"));
}

function instructionSourcesAreGlobal(sources: unknown): sources is string[] {
	if (!Array.isArray(sources)) return false;
	const root = globalCodexHome();
	return sources.every((source) => {
		if (typeof source !== "string" || !isAbsolute(source)) return false;
		const path = resolve(source);
		const rel = relative(root, path);
		return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
	});
}

function appendMessageParts(out: CodexInput[], label: string, content: string | readonly { type: string; text?: string; data?: string; mimeType?: string }[]): void {
	if (typeof content === "string") {
		if (content) out.push({ type: "text", text: label ? `${label}\n${content}` : content, text_elements: [] });
		return;
	}
	const text = content.filter((block) => block.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n");
	if (text || content.length === 0) out.push({ type: "text", text: `${label}${text ? `\n${text}` : ""}`, text_elements: [] });
	for (const block of content) {
		if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") out.push({ type: "image", url: `data:${block.mimeType};base64,${block.data}` });
	}
}

function toCodexInputs(messages: TranscriptContext["messages"]): CodexInput[] {
	const out: CodexInput[] = [];
	const conversation = messages.filter((message) => message.role !== "system");
	if (conversation.length === 1 && conversation[0]?.role === "user") {
		appendMessageParts(out, "", conversation[0].content);
		return out;
	}
	for (const message of conversation) {
		switch (message.role) {
			case "user": appendMessageParts(out, "[user]", message.content); break;
			case "assistant": appendMessageParts(out, "[assistant]", message.content.flatMap((block) => block.type === "text" ? [{ type: "text", text: block.text }] : block.type === "toolCall" ? [{ type: "text", text: `[tool call ${block.name} id=${block.id}] ${JSON.stringify(block.arguments)}` }] : [])); break;
			case "toolResult": appendMessageParts(out, message.isError ? `[tool result ${message.toolName} id=${message.toolCallId} error]` : `[tool result ${message.toolName} id=${message.toolCallId}]`, message.content); break;
		}
	}
	return out;
}

function output(model: Model<Api>): AssistantMessage {
 return { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: "pending", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}
class Turn {
 readonly message: AssistantMessage;
 finished = false;
 private textIndex: number | undefined;
 private thinkingIndex: number | undefined;
 constructor(readonly stream: AssistantMessageEventStream, model: Model<Api>) { this.message = output(model); stream.push({ type: "start", partial: this.message }); }
 text(delta: string) {
  if (this.finished || !delta) return;
  if (this.textIndex === undefined) { this.textIndex = this.message.content.length; this.message.content.push({ type: "text", text: "" }); this.stream.push({ type: "text_start", contentIndex: this.textIndex, partial: this.message }); }
  const block = this.message.content[this.textIndex]!; if (block.type !== "text") return;
  block.text += delta; this.stream.push({ type: "text_delta", contentIndex: this.textIndex, delta, partial: this.message });
 }
 thinking(delta: string) {
  if (this.finished || !delta) return;
  if (this.thinkingIndex === undefined) { this.thinkingIndex = this.message.content.length; this.message.content.push({ type: "thinking", thinking: "" }); this.stream.push({ type: "thinking_start", contentIndex: this.thinkingIndex, partial: this.message }); }
  const block = this.message.content[this.thinkingIndex]!; if (block.type !== "thinking") return;
  block.thinking += delta; this.stream.push({ type: "thinking_delta", contentIndex: this.thinkingIndex, delta, partial: this.message });
 }
 tool(id: string, name: string, args: Record<string, unknown>) {
  if (this.finished) return;
  this.endText();
  const call: ToolCall = { type: "toolCall", id, name, arguments: args as ToolCall["arguments"] }; const contentIndex = this.message.content.length;
  this.message.content.push(call); this.stream.push({ type: "toolcall_start", contentIndex, partial: this.message }); this.stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: this.message });
  this.complete("toolUse");
 }
 private endText() { if (this.textIndex === undefined) return; const contentIndex = this.textIndex; const block = this.message.content[contentIndex]; this.textIndex = undefined; if (block?.type === "text") this.stream.push({ type: "text_end", contentIndex, content: block.text, partial: this.message }); }
 private endThinking() { if (this.thinkingIndex === undefined) return; const contentIndex = this.thinkingIndex; const block = this.message.content[contentIndex]; this.thinkingIndex = undefined; if (block?.type === "thinking") this.stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: this.message }); }
 complete(reason: "stop" | "toolUse") { if (this.finished) return; this.endText(); this.endThinking(); this.finished = true; this.message.stopReason = reason; this.stream.push({ type: "done", reason, message: this.message }); this.stream.end(); }
 fail(message: string, aborted = false) { if (this.finished) return; this.endText(); this.endThinking(); this.finished = true; this.message.stopReason = aborted ? "aborted" : "error"; this.message.errorMessage = message; this.stream.push({ type: "error", reason: this.message.stopReason, error: this.message }); this.stream.end(); }
}
class Run {
 toolCallIds: string[] = [];
 private resolveTool?: (value: unknown) => void;
 private rejectTool?: (error: Error) => void;
 private currentTurnId?: string;
 private threadId = "";
 private workingDirectory?: string;
 private closed = false;
 private cancelling?: Promise<void>;
 private signal?: AbortSignal;
 private readonly abort = () => {
  this.turn.fail("Request was aborted", true);
  this.cancelling ??= this.interruptAndKill();
 };
 constructor(readonly app: CodexAppServer, readonly owner: symbol, readonly sessionId: string | undefined, private turn: Turn, private readonly configuration: unknown, private conversation: unknown[], private readonly tools: Set<string>) {}
 async start(model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions | undefined) {
  this.setSignal(options?.signal);
  if (this.closed) return;
  this.app.onExit(error => { this.turn.fail(error.message); this.kill(); });
  this.app.onNotification((method, raw) => this.onNotification(method, raw));
  this.app.onRequest((method, raw) => this.onRequest(method, raw));
  const input = toCodexInputs(context.messages);
  if (input.length === 0) throw new Error("Codex CLI request has no transcript input.");
  if (input.some((item) => item.type === "image") && !model.input.includes("image")) throw new Error("The selected Codex CLI model does not support image input.");
  const config = await this.app.request<{ config?: { mcp_servers?: unknown } }>("config/read", { includeLayers: false });
  const servers = config.config?.mcp_servers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) throw new Error("Could not verify Codex CLI tool configuration.");
  const disabled = Object.fromEntries(Object.keys(servers).map(name => [name, { enabled: false }]));
  this.workingDirectory = await mkdtemp(join(tmpdir(), "learnharness-codex-turn-"));
  const started = await this.app.request<{ thread: { id?: unknown; ephemeral?: unknown }; instructionSources?: unknown }>("thread/start", { model: model.id, cwd: this.workingDirectory, baseInstructions: getCurrentSystemPrompt(context.messages), ephemeral: true, sandbox: "read-only", approvalPolicy: "never", config: { mcp_servers: disabled, web_search: "disabled", project_doc_max_bytes: 0, features: { shell_tool: false, browser_use: false, js_repl: false, memories: false, remote_plugin: false, tool_suggest: false, codex_apps_mcp_2026_07_28: false } }, dynamicTools: getCurrentTools(context.messages).map(t => ({ type: "function", name: t.name, description: t.description, inputSchema: JSON.parse(JSON.stringify(t.parameters)) })) });
  if (this.closed) return;
  if (!started?.thread || typeof started.thread.id !== "string" || !started.thread.id || started.thread.ephemeral !== true) throw new Error("Codex App Server did not create an ephemeral thread.");
  this.threadId = started.thread.id;
  if (!instructionSourcesAreGlobal(started.instructionSources)) throw new Error("Codex CLI loaded project-level instructions; the learning request was stopped.");
  const seen = new Set<string>(); let cursor: string | undefined;
  for (let page = 0; ; page++) {
   if (page >= 100) throw new Error("Could not verify Codex CLI tool isolation.");
   const status = await this.app.request<{ data?: unknown; nextCursor?: unknown }>("mcpServerStatus/list", { threadId: this.threadId, ...(cursor ? { cursor } : {}) });
   if (!Array.isArray(status.data) || status.data.some((row: any) => !row || row.runtimeStatus !== "disabled" || !row.tools || typeof row.tools !== "object" || Array.isArray(row.tools) || Object.keys(row.tools).length !== 0)) throw new Error("Codex CLI has external tools enabled; the learning request was stopped.");
   if (status.nextCursor === null || status.nextCursor === undefined) break;
   if (typeof status.nextCursor !== "string" || !status.nextCursor || seen.has(status.nextCursor)) throw new Error("Could not verify Codex CLI tool isolation.");
   seen.add(status.nextCursor); cursor = status.nextCursor;
  }
  if (this.closed) return;
  const result = await this.app.request<{ turn: { id: string } }>("turn/start", { threadId: this.threadId, input, ...(options?.reasoning ? { effort: options.reasoning } : {}) });
  this.currentTurnId = result.turn.id;
 }
 private onNotification(method: string, raw: unknown) {
  if (this.closed || !raw || typeof raw !== "object") return;
  const p = raw as Record<string, any>;
  if (p.threadId !== this.threadId || (this.currentTurnId && p.turnId && p.turnId !== this.currentTurnId)) return;
  if (method === "turn/started" && typeof p.turn?.id === "string") this.currentTurnId = p.turn.id;
  if (method === "item/agentMessage/delta" && typeof p.delta === "string") this.turn.text(p.delta);
  if ((method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") && typeof p.delta === "string") this.turn.thinking(p.delta);
  if (method === "thread/tokenUsage/updated") {
   const u = p.tokenUsage?.last; if (u && typeof u.inputTokens === "number" && typeof u.outputTokens === "number") { const m = this.turn.message.usage; m.input = u.inputTokens; m.output = u.outputTokens; m.reasoning = typeof u.reasoningOutputTokens === "number" ? u.reasoningOutputTokens : undefined; m.cacheRead = typeof u.cachedInputTokens === "number" ? u.cachedInputTokens : 0; m.cacheWrite = typeof u.cacheWriteInputTokens === "number" ? u.cacheWriteInputTokens : 0; m.totalTokens = typeof u.totalTokens === "number" ? u.totalTokens : m.input + m.output; }
  }
  if (method === "turn/completed" && (!this.currentTurnId || p.turn?.id === this.currentTurnId)) {
   if (p.turn?.status === "completed") this.turn.complete("stop");
   else this.turn.fail(p.turn?.error?.message || `Codex CLI turn ${p.turn?.status ?? "failed"}`, p.turn?.status === "interrupted");
   this.kill();
  }
 }
 private async onRequest(method: string, raw: unknown): Promise<unknown> {
  if (method !== "item/tool/call" || !raw || typeof raw !== "object" || this.closed) throw new Error("Unexpected Codex tool request");
  const p = raw as Record<string, any>;
  if (p.threadId !== this.threadId || !this.currentTurnId || p.turnId !== this.currentTurnId || p.namespace != null || typeof p.callId !== "string" || !p.callId) throw new Error("Unexpected Codex tool request identity");
  if (!this.tools.has(p.tool)) { this.turn.fail("Codex CLI sent an unexpected tool request."); this.kill(); throw new Error("Unexpected Codex tool request"); }
  if (!p.arguments || typeof p.arguments !== "object" || Array.isArray(p.arguments)) throw new Error("Codex CLI sent invalid tool arguments");
  if (this.resolveTool) throw new Error("Codex CLI sent a duplicate tool request");
  const wait = new Promise((resolve, reject) => { this.resolveTool = resolve; this.rejectTool = reject; });
  this.toolCallIds = [p.callId]; this.turn.tool(p.callId, p.tool, p.arguments);
  this.conversation.push(...structuredClone(conversationForReuse([this.turn.message])));
  if (this.sessionId) {
   addLiveProcess(this);
   const parked = this.turn; const request = this.signal;
   offerWorkerContinuation(request, { message: parked.message, handoff: owner => { if (this.closed || this.turn !== parked) return; this.setSignal(owner); return () => { if (this.turn === parked) this.kill(); }; } });
  } else this.kill();
  return wait;
 }
 private async interruptAndKill(): Promise<void> {
  if (this.closed) return;
  const threadId = this.threadId;
  const turnId = this.currentTurnId;
  if (threadId && turnId) {
   try {
    await Promise.race([
     this.app.request("turn/interrupt", { threadId, turnId }),
     new Promise((resolve) => setTimeout(resolve, 1_000)),
    ]);
   } catch {}
  }
  this.kill();
 }
 canContinue(configuration: unknown, messages: Message[], results: ToolResultMessage[]): boolean {
  return !this.closed && isDeepStrictEqual(configuration, this.configuration) && results.length === 1 && results[0]?.toolCallId === this.toolCallIds[0] && isDeepStrictEqual(conversationForReuse(messages.slice(0, -1)), this.conversation);
 }
 continue(turn: Turn, messages: Message[], result: ToolResultMessage, signal?: AbortSignal) {
  removeLiveProcess(this); this.turn = turn; this.conversation = structuredClone(conversationForReuse(messages)); this.setSignal(signal);
  if (this.closed) return;
  const contentItems = result.content.map(c => c.type === "text" ? { type: "inputText", text: c.text } : { type: "inputImage", imageUrl: `data:${c.mimeType};base64,${c.data}` });
  const resolve = this.resolveTool; this.resolveTool = undefined; this.rejectTool = undefined; this.toolCallIds = []; resolve?.({ contentItems, success: !result.isError });
 }
 kill() { if (this.closed) return; this.closed = true; removeLiveProcess(this); this.signal?.removeEventListener("abort", this.abort); this.rejectTool?.(new Error("Codex CLI closed")); this.resolveTool = undefined; this.rejectTool = undefined; const directory = this.workingDirectory; this.workingDirectory = undefined; void this.app.close().finally(() => { if (directory) void rm(directory, { recursive: true, force: true }); }); }
 private setSignal(signal?: AbortSignal) { this.signal?.removeEventListener("abort", this.abort); this.signal = signal; signal?.addEventListener("abort", this.abort, { once: true }); if (signal?.aborted) this.abort(); }
}
export type OpenCodex = () => Promise<CodexAppServer>;
export function createCodexCliStreamFunction(open: OpenCodex): StreamFunction<Api, SimpleStreamOptions> {
 const owner = Symbol("codex-cli stream owner");
 return (model, context, options) => {
  const stream = createAssistantMessageEventStream(); const turn = new Turn(stream, model);
  const configuration = configurationForReuse(model, context, options?.reasoning ?? "medium");
  const messages = context.messages; const index = messages.findLastIndex(m => m.role === "assistant"); const assistant = messages[index];
  if (assistant?.role === "assistant") {
   const ids = assistant.content.flatMap(c => c.type === "toolCall" ? [c.id] : []); const live = getLiveProcess(ids, owner, options?.sessionId);
   if (live instanceof Run) { const trailing = messages.slice(index + 1); const results = trailing.filter((m): m is ToolResultMessage => m.role === "toolResult"); if (trailing.length === results.length && live.canContinue(configuration, messages, results)) { live.continue(turn, messages, results[0]!, options?.signal); return stream; } live.kill(); }
  }
  void (async () => { if (options?.signal?.aborted) { turn.fail("Request was aborted", true); return; } const app = await open(); const run = new Run(app, owner, options?.sessionId, turn, configuration, structuredClone(conversationForReuse(messages)), new Set(getCurrentTools(messages).map(t => t.name))); try { await run.start(model, context, options); } catch (error) { run.kill(); throw error; } })().catch((error: unknown) => turn.fail(options?.signal?.aborted ? "Request was aborted" : error instanceof Error ? error.message : "Codex CLI failed to start", options?.signal?.aborted));
  return stream;
 };
}
/** Open one production app-server only after the same compatibility gate used
 * by the installation check. A future Codex release must expose effective
 * tool-surface evidence before ordinary learning turns are admitted. */
async function openProductionCodex(): Promise<CodexAppServer> {
 const binary = getCodexBinary();
 if (!binary) throw new Error("Codex CLI executable was not found.");
 const app = await openCodexAppServer({ binary });
 try {
  const compatibility = await app.probeCompatibility();
  if (!compatibility.toolIsolation || compatibility.isolationEvidence !== "effective-tool-surface") {
   throw new Error("Codex App Server tool isolation could not be verified.");
  }
  if (!await app.isSignedIn()) throw new Error("Codex CLI is not signed in.");
  return app;
 } catch (error) {
  await app.close();
  throw error;
 }
}

export const streamCodexCli = createCodexCliStreamFunction(openProductionCodex);

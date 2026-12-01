import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import { Type } from "typebox";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { createCodexCliStreamFunction } from "../src/agent/codex-cli/stream.ts";
import type { CodexAppServer } from "../src/agent/codex-cli/app-server.ts";

const model = { id: "gpt-test", name: "Test", provider: "codex-cli", api: "codex-cli", baseUrl: "", input: ["text", "image"], reasoning: true, contextWindow: 1000, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as never;
const { createProductionCodexOpener } = await import("../src/agent/codex-cli/stream.ts");
class FakeServer {
  notifyListener?: (method: string, params: unknown) => void;
  requestHandler?: (method: string, params: unknown) => Promise<unknown>;
  closed = false;
  status: unknown[] = [];
  configuredMcpServers: Record<string, unknown> = {};
  exitListener?: (error: Error) => void;
  requests: { method: string; params: any }[] = [];
  threadStartResult: unknown = { thread: { id: "t1", ephemeral: true }, instructionSources: [], approvalPolicy: "never", sandbox: { type: "readOnly", networkAccess: false } };
  async request(method: string, params: any) { this.requests.push({ method, params }); if (method === "config/read") return { config: { mcp_servers: this.configuredMcpServers } }; if (method === "mcpServerStatus/list") return { data: this.status, nextCursor: null }; if (method === "thread/start") return this.threadStartResult; if (method === "turn/start") return { turn: { id: "turn1" } }; return {}; }
  notify() {}
  onExit(fn: (error: Error) => void) { this.exitListener = fn; return () => {}; }
  onNotification(fn: (method: string, params: unknown) => void) { this.notifyListener = fn; return () => {}; }
  onRequest(fn: (method: string, params: unknown) => Promise<unknown>) { this.requestHandler = fn; return () => {}; }
  async listModels() { return []; }
  async isSignedIn() { return true; }
  async close() { this.closed = true; }
  emit(method: string, params: unknown) { this.notifyListener!(method, params); }
}
const user = { role: "user" as const, content: "Teach me", timestamp: 1 };
const tools = [{ name: "quiz", description: "Ask a quiz", parameters: Type.Object({ q: Type.String() }) }];
async function waitFor(predicate: () => boolean) { for (let i=0;i<100 && !predicate();i++) await new Promise(r => setTimeout(r, 2)); assert.ok(predicate()); }

test("production opener accepts native-tool mode only after runtime compatibility checks", async () => {
 const app = new FakeServer();
 Object.assign(app, {
  probeCompatibility: async () => ({ serverUserAgent: "codex/0.172.0", models: [], ephemeralThread: true, dynamicTools: true, toolIsolation: false, isolationEvidence: "configuration-only", cancellation: true }),
 });
 const open = createProductionCodexOpener({ findBinary: () => "codex", openAppServer: async () => app as unknown as CodexAppServer });
 assert.equal(await open(), app);
 assert.equal(app.closed, false);
 await app.close();
});

test("production opener accepts compatible custom-provider setup without an official account", async () => {
 const app = new FakeServer();
 app.isSignedIn = async () => false;
 Object.assign(app, {
  probeCompatibility: async () => ({ serverUserAgent: "codex/0.172.0", models: [], ephemeralThread: true, dynamicTools: true, toolIsolation: false, isolationEvidence: "configuration-only", cancellation: true }),
 });
 const open = createProductionCodexOpener({ findBinary: () => "codex", openAppServer: async () => app as unknown as CodexAppServer });
 assert.equal(await open(), app);
 assert.equal(app.closed, false);
 await app.close();
});

test("learning session streams text, returns a teaching tool result, and continues the same turn", async () => {
  const app = new FakeServer();
  const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
  const first = stream(model, normalizeContext({ systemPrompt: "Be concise", messages: [user], tools }), { sessionId: "s1" });
  await waitFor(() => !!app.requestHandler && app.requests.some(r => r.method === "turn/start"));
  const thread = app.requests.find(r => r.method === "thread/start")!.params;
  assert.deepEqual(thread.dynamicTools.map((t: any) => t.name), ["quiz"]);
  app.emit("item/agentMessage/delta", { threadId: "t1", turnId: "turn1", itemId: "m1", delta: "Question: " });
  const answer = app.requestHandler!("item/tool/call", { threadId: "t1", turnId: "turn1", callId: "c1", tool: "quiz", arguments: { q: "2+2?" } });
  const firstEvents = []; for await (const event of first) firstEvents.push(event);
  const firstMessage = firstEvents.find(e => e.type === "done")!.message;
  assert.equal(firstMessage.stopReason, "toolUse");
  assert.equal(firstEvents.find(e => e.type === "text_end")?.content, "Question: ");
  assert.equal(firstMessage.content.find(c => c.type === "text")?.text, "Question: ");
  assert.deepEqual(firstMessage.content.find(c => c.type === "toolCall"), { type: "toolCall", id: "c1", name: "quiz", arguments: { q: "2+2?" } });
  const result = { role: "toolResult" as const, toolCallId: "c1", toolName: "quiz", content: [{ type: "text" as const, text: "4" }], isError: false, timestamp: 2 };
  const second = stream(model, normalizeContext({ systemPrompt: "Be concise", messages: [user, firstMessage, result], tools }), { sessionId: "s1" });
  assert.deepEqual(await answer, { contentItems: [{ type: "inputText", text: "4" }], success: true });
  app.emit("item/agentMessage/delta", { threadId: "t1", turnId: "turn1", itemId: "m2", delta: "Correct!" });
  app.emit("turn/completed", { threadId: "t1", turn: { id: "turn1", status: "completed", error: null } });
  const events = []; for await (const event of second) events.push(event);
  const final = events.find(e => e.type === "done")!.message;
  assert.equal(final.content.find(c => c.type === "text")?.text, "Correct!");
  assert.equal(final.stopReason, "stop");
  assert.equal(app.closed, true);
});

test("a learner question tool pauses and resumes the same ephemeral Codex turn", async () => {
  const app = new FakeServer();
  const questionTool = [{ name: "ask_user_question", description: "Ask the learner", parameters: Type.Object({ question: Type.String() }) }];
  const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
  const first = stream(model, normalizeContext({ systemPrompt: "", messages: [user], tools: questionTool }), { sessionId: "question" });
  await waitFor(() => app.requests.some((r) => r.method === "turn/start"));
  const firstCall = app.requestHandler!("item/tool/call", { threadId: "t1", turnId: "turn1", callId: "question-1", tool: "ask_user_question", arguments: { question: "Which direction?" } });
  const firstEvents = []; for await (const event of first) firstEvents.push(event);
  assert.equal(firstEvents.find((event) => event.type === "done")?.reason, "toolUse");
  const firstThreadStarts = app.requests.filter((request) => request.method === "thread/start").length;
  const questionResult = { role: "toolResult" as const, toolCallId: "question-1", toolName: "ask_user_question", content: [{ type: "text" as const, text: "Forward" }], isError: false, timestamp: 2 };
  const second = stream(model, normalizeContext({ systemPrompt: "", messages: [user, firstEvents.find((event) => event.type === "done")!.message, questionResult], tools: questionTool }), { sessionId: "question" });
  assert.deepEqual(await firstCall, { contentItems: [{ type: "inputText", text: "Forward" }], success: true });
  assert.equal(app.requests.filter((request) => request.method === "thread/start").length, firstThreadStarts);
  app.emit("item/agentMessage/delta", { threadId: "t1", turnId: "turn1", delta: "Continuing" });
  app.emit("turn/completed", { threadId: "t1", turn: { id: "turn1", status: "completed", error: null } });
  const secondEvents = []; for await (const event of second) secondEvents.push(event);
  assert.equal(secondEvents.find((event) => event.type === "done")?.message.content.find((content) => content.type === "text")?.text, "Continuing");
});

test("cancelling a learning request closes its Codex process", async () => {
 const app = new FakeServer(); const controller = new AbortController();
 const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
 const events = stream(model, normalizeContext({ systemPrompt: "", messages: [user], tools }), { sessionId: "cancel", signal: controller.signal });
 await waitFor(() => app.requests.some(r => r.method === "turn/start")); controller.abort();
 const collected = []; for await (const event of events) collected.push(event);
 assert.equal(collected.find(e => e.type === "error")?.reason, "aborted");
 assert.equal(app.closed, true);
 assert.deepEqual(app.requests.filter((request) => request.method === "turn/interrupt").map((request) => request.params), [{ threadId: "t1", turnId: "turn1" }]);
});

test("cancelling while a learner question is pending interrupts the active turn and rejects late results", async () => {
 const app = new FakeServer(); const controller = new AbortController();
 const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
 const events = stream(model, normalizeContext({ systemPrompt: "", messages: [user], tools }), { sessionId: "cancel-question", signal: controller.signal });
 await waitFor(() => app.requests.some((request) => request.method === "turn/start"));
 const pending = app.requestHandler!("item/tool/call", { threadId: "t1", turnId: "turn1", callId: "cancel-q", tool: "quiz", arguments: { q: "?" } });
 pending.catch(() => undefined);
 controller.abort();
 const collected = []; for await (const event of events) collected.push(event);
 await new Promise((resolve) => setTimeout(resolve, 5));
 assert.deepEqual(app.requests.filter((request) => request.method === "turn/interrupt").map((request) => request.params), [{ threadId: "t1", turnId: "turn1" }]);
 assert.equal(app.closed, true);
 await assert.rejects(pending, /closed/);
 await assert.rejects(app.requestHandler!("item/tool/call", { threadId: "t1", turnId: "turn1", callId: "late", tool: "quiz", arguments: {} }), /Unexpected/);
 assert.equal(collected.find((event) => event.type === "done")?.reason, "toolUse");
});

test("a request after cancellation starts with a fresh app-server thread", async () => {
 const firstApp = new FakeServer(); const secondApp = new FakeServer(); const controller = new AbortController();
 const apps = [firstApp, secondApp]; let next = 0;
 const stream = createCodexCliStreamFunction(async () => apps[next++] as unknown as CodexAppServer);
 const first = stream(model, normalizeContext({ systemPrompt: "", messages: [user], tools }), { sessionId: "fresh", signal: controller.signal });
 await waitFor(() => firstApp.requests.some((request) => request.method === "turn/start")); controller.abort();
 for await (const _event of first) { /* drain */ }
 const second = stream(model, normalizeContext({ systemPrompt: "", messages: [user], tools }), { sessionId: "fresh" });
 await waitFor(() => secondApp.requests.some((request) => request.method === "turn/start"));
 assert.equal(firstApp.requests.filter((request) => request.method === "thread/start").length, 1);
 assert.equal(secondApp.requests.filter((request) => request.method === "thread/start").length, 1);
 secondApp.emit("turn/completed", { threadId: "t1", turn: { id: "turn1", status: "completed", error: null } });
 for await (const _event of second) { /* drain */ }
});

test("an undeclared teaching tool is rejected and never admitted", async () => {
 const app = new FakeServer(); const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
 const events = stream(model, normalizeContext({ systemPrompt: "", messages: [user], tools }), { sessionId: "reject" });
 await waitFor(() => app.requests.some(r => r.method === "turn/start"));
 await assert.rejects(app.requestHandler!("item/tool/call", { threadId: "t1", turnId: "turn1", callId: "bad", tool: "shell", arguments: {} }));
 const collected = []; for await (const event of events) collected.push(event);
 assert.equal(collected.some(e => e.type === "toolcall_end"), false);
 assert.equal(collected.find(e => e.type === "error")?.reason, "error");
 assert.equal(app.closed, true);
});

test("late or duplicate tool identities are rejected without corrupting the active turn", async () => {
 const app = new FakeServer(); const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
 const events = stream(model, normalizeContext({ systemPrompt: "", messages: [user], tools }), { sessionId: "identity" });
 await waitFor(() => app.requests.some((r) => r.method === "turn/start"));
 await assert.rejects(app.requestHandler!("item/tool/call", { threadId: "other-thread", turnId: "turn1", callId: "late", tool: "quiz", arguments: {} }), /identity/);
 assert.equal(app.closed, false);
 const pending = app.requestHandler!("item/tool/call", { threadId: "t1", turnId: "turn1", callId: "c1", tool: "quiz", arguments: { q: "now" } });
 pending.catch(() => undefined);
 await assert.rejects(app.requestHandler!("item/tool/call", { threadId: "t1", turnId: "turn1", callId: "c1", tool: "quiz", arguments: { q: "duplicate" } }), /duplicate/);
 const firstEvents = []; for await (const event of events) firstEvents.push(event);
 assert.equal(firstEvents.find((event) => event.type === "done")?.reason, "toolUse");
 await app.close();
});

test("an unexpected Codex process exit ends the learning request", async () => {
 const app = new FakeServer(); const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
 const events = stream(model, normalizeContext({ systemPrompt: "", messages: [user], tools }), { sessionId: "exit" });
 await waitFor(() => app.requests.some(r => r.method === "turn/start")); app.exitListener!(new Error("Codex App Server exited"));
 const collected = []; for await (const event of events) collected.push(event);
 assert.equal(collected.find(e => e.type === "error")?.error.errorMessage, "Codex App Server exited");
 assert.equal(app.closed, true);
});

test("learning session does not start when a configured external tool remains enabled", async () => {
 const app = new FakeServer(); app.configuredMcpServers = { external: { command: "user-mcp" } }; app.status = [{ name: "external", runtimeStatus: "ready", tools: { dangerous: {} } }];
 const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
 const events = stream(model, normalizeContext({ systemPrompt: "", messages: [user], tools }), { sessionId: "isolation" });
 const collected = []; for await (const event of events) collected.push(event);
 assert.equal(app.requests.some(r => r.method === "turn/start"), false);
 assert.equal(collected.find(e => e.type === "error")?.reason, "error");
 assert.equal(app.closed, true);
});

test("learning requests allow sandboxed Codex tools but disable configured MCP and networking", async () => {
 const app = new FakeServer();
 app.configuredMcpServers = { configured: { command: "user-mcp" } };
 app.status = [
  { name: "configured", runtimeStatus: "disabled", tools: {} },
  { name: "codex-native-plugin", pluginId: "codex-native", runtimeStatus: "connected", tools: { native: {} } },
 ];
 const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
 const events = stream(model, normalizeContext({ systemPrompt: "", messages: [user], tools }), { sessionId: "native-tools" });
 await waitFor(() => app.requests.some((request) => request.method === "turn/start"));
 const thread = app.requests.find((request) => request.method === "thread/start")!.params;
 assert.equal(thread.approvalPolicy, "never");
 assert.equal(thread.sandbox, "read-only");
 assert.deepEqual(thread.config.mcp_servers, { configured: { enabled: false } });
 assert.equal(thread.config.features.shell_tool, true);
 assert.equal(thread.config.features.apps, false);
 assert.equal(thread.config.web_search, "disabled");
 assert.equal(thread.config.features.browser_use, false);
 assert.equal(thread.config.features.js_repl, false);
 assert.equal(thread.config.features.remote_plugin, false);
 app.emit("turn/completed", { threadId: "t1", turn: { id: "turn1", status: "completed", error: null } });
 for await (const _event of events) { /* drain */ }
});

test("learning request fails closed when configured MCP status is incomplete", async () => {
 const app = new FakeServer();
 app.configuredMcpServers = { configured: { command: "user-mcp" } };
 const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
 const events = stream(model, normalizeContext({ systemPrompt: "", messages: [user], tools }), { sessionId: "missing-mcp-status" });
 const collected = []; for await (const event of events) collected.push(event);
 assert.equal(app.requests.some((request) => request.method === "turn/start"), false);
 assert.match(collected.find((event) => event.type === "error")?.error.errorMessage ?? "", /mcp/i);
 assert.equal(app.closed, true);
});

test("learning request stops before turn/start when the Codex sandbox differs from the approved boundary", async () => {
 const app = new FakeServer();
 app.threadStartResult = { thread: { id: "t1", ephemeral: true }, instructionSources: [], approvalPolicy: "never", sandbox: { type: "workspaceWrite", networkAccess: true } };
 const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
 const events = stream(model, normalizeContext({ systemPrompt: "", messages: [user], tools }), { sessionId: "unsafe-sandbox" });
 const collected = []; for await (const event of events) collected.push(event);
 assert.equal(app.requests.some((request) => request.method === "turn/start"), false);
 assert.match(collected.find((event) => event.type === "error")?.error.errorMessage ?? "", /sandbox|network/i);
 assert.equal(app.closed, true);
});

test("learning session reconstructs transcript into an ephemeral thread with native image input", async () => {
 const app = new FakeServer();
 const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
 const image = { type: "image" as const, data: Buffer.from("png").toString("base64"), mimeType: "image/png" };
 const messages = [
  { role: "user" as const, content: "First", timestamp: 1 },
  { role: "assistant" as const, content: [{ type: "text" as const, text: "Prior" }, { type: "toolCall" as const, id: "old", name: "quiz", arguments: { q: "x" } }], api: "codex-cli" as never, provider: "codex-cli", model: "gpt-test", timestamp: 2, stopReason: "toolUse" as const, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
  { role: "toolResult" as const, toolCallId: "old", toolName: "quiz", content: [{ type: "text" as const, text: "Answer" }, image], isError: false, timestamp: 3 },
  { role: "user" as const, content: [{ type: "text" as const, text: "Continue" }, image], timestamp: 4 },
 ] as never;
 const events = stream(model, normalizeContext({ systemPrompt: "System", messages, tools }), { sessionId: "transcript" });
 await waitFor(() => app.requests.some((r) => r.method === "turn/start"));
 const thread = app.requests.find((r) => r.method === "thread/start")!.params;
 const turn = app.requests.find((r) => r.method === "turn/start")!.params;
 assert.equal(thread.ephemeral, true);
 assert.equal(typeof thread.cwd, "string");
 assert.notEqual(thread.cwd, tmpdir());
 assert.ok(thread.cwd.startsWith(tmpdir()));
 assert.equal(thread.baseInstructions, "System");
 assert.equal(turn.input.filter((item: any) => item.type === "image").length, 2);
 const transcriptText = turn.input.filter((item: any) => item.type === "text").map((item: any) => item.text).join("\n");
 assert.match(transcriptText, /\[assistant\]/);
 assert.match(transcriptText, /\[tool call quiz id=old\]/);
 assert.match(transcriptText, /\[tool result quiz id=old\]/);
 assert.match(transcriptText, /Answer/);
 app.emit("turn/completed", { threadId: "t1", turn: { id: "turn1", status: "completed", error: null } });
 for await (const _event of events) { /* drain */ }
 await new Promise((resolve) => setTimeout(resolve, 10));
 assert.equal(existsSync(thread.cwd), false);
});

test("learning session forwards reasoning deltas and Codex token usage", async () => {
 const app = new FakeServer(); const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
 const events = stream(model, normalizeContext({ systemPrompt: "", messages: [user], tools }), { sessionId: "usage" });
 await waitFor(() => app.requests.some((r) => r.method === "turn/start"));
 app.emit("item/reasoning/summaryTextDelta", { threadId: "t1", turnId: "turn1", delta: "Because " });
 app.emit("thread/tokenUsage/updated", { threadId: "t1", turnId: "turn1", tokenUsage: { last: { inputTokens: 11, outputTokens: 7, cachedInputTokens: 2, cacheWriteInputTokens: 3, totalTokens: 18, reasoningOutputTokens: 4 } } });
 app.emit("item/agentMessage/delta", { threadId: "t1", turnId: "turn1", delta: "answer" });
 app.emit("turn/completed", { threadId: "t1", turn: { id: "turn1", status: "completed", error: null } });
 const collected = []; for await (const event of events) collected.push(event);
 const done = collected.find((event) => event.type === "done")!;
 assert.equal(done.message.content.find((content) => content.type === "thinking")?.thinking, "Because ");
 assert.equal(done.message.usage.input, 11);
 assert.equal(done.message.usage.output, 7);
 assert.equal(done.message.usage.reasoning, 4);
 assert.equal(done.message.usage.cacheRead, 2);
 assert.equal(done.message.usage.cacheWrite, 3);
});

test("malformed ephemeral thread response fails before starting a turn", async () => {
 const app = new FakeServer(); app.threadStartResult = { thread: { id: "t1", ephemeral: false }, instructionSources: [] };
 const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
 const events = stream(model, normalizeContext({ systemPrompt: "", messages: [user], tools }), { sessionId: "malformed" });
 const collected = []; for await (const event of events) collected.push(event);
 assert.equal(app.requests.some((r) => r.method === "turn/start"), false);
 assert.equal(collected.find((event) => event.type === "error")?.reason, "error");
 assert.equal(app.closed, true);
});

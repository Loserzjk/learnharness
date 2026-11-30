import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "typebox";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { createCodexCliStreamFunction } from "../src/agent/codex-cli/stream.ts";
import type { CodexAppServer } from "../src/agent/codex-cli/app-server.ts";

const model = { id: "gpt-test", name: "Test", provider: "codex-cli", api: "codex-cli", baseUrl: "", input: ["text"], reasoning: true, contextWindow: 1000, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as never;
class FakeServer {
  notifyListener?: (method: string, params: unknown) => void;
  requestHandler?: (method: string, params: unknown) => Promise<unknown>;
  closed = false;
  status: unknown[] = [];
  exitListener?: (error: Error) => void;
  requests: { method: string; params: any }[] = [];
  async request(method: string, params: any) { this.requests.push({ method, params }); if (method === "config/read") return { config: { mcp_servers: {} } }; if (method === "mcpServerStatus/list") return { data: this.status, nextCursor: null }; if (method === "thread/start") return { thread: { id: "t1" }, instructionSources: [] }; if (method === "turn/start") return { turn: { id: "turn1" } }; return {}; }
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

test("cancelling a learning request closes its Codex process", async () => {
 const app = new FakeServer(); const controller = new AbortController();
 const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
 const events = stream(model, normalizeContext({ systemPrompt: "", messages: [user], tools }), { sessionId: "cancel", signal: controller.signal });
 await waitFor(() => app.requests.some(r => r.method === "turn/start")); controller.abort();
 const collected = []; for await (const event of events) collected.push(event);
 assert.equal(collected.find(e => e.type === "error")?.reason, "aborted");
 assert.equal(app.closed, true);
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

test("an unexpected Codex process exit ends the learning request", async () => {
 const app = new FakeServer(); const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
 const events = stream(model, normalizeContext({ systemPrompt: "", messages: [user], tools }), { sessionId: "exit" });
 await waitFor(() => app.requests.some(r => r.method === "turn/start")); app.exitListener!(new Error("Codex App Server exited"));
 const collected = []; for await (const event of events) collected.push(event);
 assert.equal(collected.find(e => e.type === "error")?.error.errorMessage, "Codex App Server exited");
 assert.equal(app.closed, true);
});

test("learning session does not start when a configured external tool remains enabled", async () => {
 const app = new FakeServer(); app.status = [{ name: "external", runtimeStatus: "ready", tools: { dangerous: {} } }];
 const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
 const events = stream(model, normalizeContext({ systemPrompt: "", messages: [user], tools }), { sessionId: "isolation" });
 const collected = []; for await (const event of events) collected.push(event);
 assert.equal(app.requests.some(r => r.method === "turn/start"), false);
 assert.equal(collected.find(e => e.type === "error")?.reason, "error");
 assert.equal(app.closed, true);
});

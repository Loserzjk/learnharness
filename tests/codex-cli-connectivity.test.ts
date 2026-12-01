import assert from "node:assert/strict";
import test, { after } from "node:test";
import { Type } from "typebox";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { CodexAppServer } from "../src/agent/codex-cli/app-server.ts";
import { configureCodexRequestLifecycle } from "../src/agent/codex-cli/connectivity.ts";
import { createCodexCliStreamFunction } from "../src/agent/codex-cli/stream.ts";
import { createCodexCliStatusSession } from "../src/server/codex-cli.ts";

after(() => configureCodexRequestLifecycle(undefined));

const model = { id: "gpt-test", name: "Test", provider: "codex-cli", api: "codex-cli", baseUrl: "", input: ["text", "image"], reasoning: true, contextWindow: 1000, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as never;
const user = { role: "user" as const, content: "Teach me", timestamp: 1 };
const tools = [{ name: "quiz", description: "Ask a quiz", parameters: Type.Object({ q: Type.String() }) }];

class FakeServer {
	requestHandler?: (method: string, params: unknown) => Promise<unknown>;
	notifyListener?: (method: string, params: unknown) => void;
	closed = false;
	requests: Array<{ method: string; params: any }> = [];
	threadStartResult: unknown = { thread: { id: "t1", ephemeral: true }, instructionSources: [], approvalPolicy: "never", sandbox: { type: "readOnly", networkAccess: false } };
	async request(method: string, params: any) { this.requests.push({ method, params }); if (method === "config/read") return { config: { mcp_servers: {} } }; if (method === "mcpServerStatus/list") return { data: [], nextCursor: null }; if (method === "thread/start") return this.threadStartResult; if (method === "turn/start") return { turn: { id: "turn1" } }; return {}; }
	notify() {}
	onExit() { return () => {}; }
	onNotification(fn: (method: string, params: unknown) => void) { this.notifyListener = fn; return () => {}; }
	onRequest(fn: (method: string, params: unknown) => Promise<unknown>) { this.requestHandler = fn; return () => {}; }
	async listModels() { return []; }
	async isSignedIn() { return false; }
	async close() { this.closed = true; }
	emit(method: string, params: unknown) { this.notifyListener?.(method, params); }
}

async function waitFor(predicate: () => boolean) {
	for (let i = 0; i < 100 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 2));
	assert.ok(predicate());
}

test("a valid text delta verifies the active cycle even when the request later fails", async () => {
	const session = createCodexCliStatusSession(() => []);
	await session.checkAgain(true, async () => ({ status: { state: "available", version: "0.172.0", minimumVersion: "0.171.0" }, models: [] }));
	configureCodexRequestLifecycle(session);
	const app = new FakeServer();
	const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
	const events = stream(model, normalizeContext({ messages: [user] }));
	await waitFor(() => app.requests.some((request) => request.method === "turn/start"));
	app.emit("item/agentMessage/delta", { threadId: "t1", turnId: "turn1", delta: "partial" });
	app.emit("turn/completed", { threadId: "t1", turn: { id: "turn1", status: "failed", error: { message: "https://provider.invalid/v1 secret-key" } } });
	for await (const _event of events) { /* drain */ }
	assert.equal(session.get().providerConnectivity, "verified");
	assert.equal(session.get().lastRequestError, null);
});

test("cancellation without provider evidence publishes Request cancelled", async () => {
	const session = createCodexCliStatusSession(() => []);
	await session.checkAgain(true, async () => ({ status: { state: "available", version: "0.172.0", minimumVersion: "0.171.0" }, models: [] }));
	configureCodexRequestLifecycle(session);
	const app = new FakeServer();
	const controller = new AbortController();
	const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
	const events = stream(model, normalizeContext({ messages: [user] }), { signal: controller.signal });
	await waitFor(() => app.requests.some((request) => request.method === "turn/start"));
	controller.abort();
	for await (const _event of events) { /* drain */ }
	assert.equal(session.get().lastRequestError, "Request cancelled");
});

test("reasoning and validated tool events verify connectivity", async () => {
	const session = createCodexCliStatusSession(() => []);
	await session.checkAgain(true, async () => ({ status: { state: "available", version: "0.172.0", minimumVersion: "0.171.0" }, models: [] }));
	configureCodexRequestLifecycle(session);
	const app = new FakeServer();
	const stream = createCodexCliStreamFunction(async () => app as unknown as CodexAppServer);
	const events = stream(model, normalizeContext({ messages: [user], tools }));
	await waitFor(() => app.requests.some((request) => request.method === "turn/start"));
	app.emit("item/reasoning/summaryTextDelta", { threadId: "t1", turnId: "turn1", delta: "thinking" });
	app.emit("turn/completed", { threadId: "t1", turn: { id: "turn1", status: "completed" } });
	for await (const _event of events) { /* drain */ }
	assert.equal(session.get().providerConnectivity, "verified");
	assert.equal(session.get().lastRequestError, null);
});

test("concurrent request errors use the request that finishes last", () => {
	const session = createCodexCliStatusSession(() => []);
	const first = session.beginRequest();
	const second = session.beginRequest();
	first.finish("error", new Error("first timeout"));
	second.finish("error", new Error("second auth failure"));
	assert.equal(session.get().lastRequestError, "Provider request was rejected. Check the provider model access and quota.");
});

test("a successful request leaves the request error empty", () => {
	const session = createCodexCliStatusSession(() => []);
	session.setLastRequestError("previous failure");
	const request = session.beginRequest();
	request.finish("success");
	assert.equal(session.get().lastRequestError, null);
});

test("request errors never publish URLs, credentials, or complete diagnostics", () => {
	const session = createCodexCliStatusSession(() => []);
	const request = session.beginRequest();
	request.finish("error", new Error("POST https://secret.example/v1 body sk-secret timeout"));
	const error = session.get().lastRequestError ?? "";
	assert.equal(error, "Provider connection failed. Check the Codex provider and try again.");
	assert.ok(!error.includes("https://"));
	assert.ok(!error.includes("sk-secret"));
});

test("an old request cannot verify or overwrite a new verification cycle", () => {
	const session = createCodexCliStatusSession(() => []);
	const first = session.beginRequest();
	const firstCycle = session.verificationCycle();
	void session.checkAgain(true, async () => ({ status: { state: "available", version: "0.172.0", minimumVersion: "0.171.0" }, models: [] }));
	assert.notEqual(firstCycle, session.verificationCycle());
	first.evidence();
	first.finish("error", new Error("old request leaked"));
	assert.equal(session.get().providerConnectivity, "unverified");
	assert.equal(session.get().lastRequestError, null);
});

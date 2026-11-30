import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { openCodexAppServer, type CodexAppServer } from "../src/agent/codex-cli/app-server.ts";

class ControlledAppServerProcess extends EventEmitter {
	readonly stdin = new PassThrough();
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly requests: Array<{ method: string; params?: unknown }> = [];
	readonly responses: Array<{ id: string | number; error?: unknown; result?: unknown }> = [];
	readonly killed: string[] = [];
	private pending = "";
	private modelPage = 0;

	constructor() {
		super();
		this.stdin.on("data", (chunk: Buffer) => {
			this.pending += chunk.toString("utf8");
			for (;;) {
				const newline = this.pending.indexOf("\n");
				if (newline < 0) break;
				const line = this.pending.slice(0, newline);
				this.pending = this.pending.slice(newline + 1);
				this.handle(JSON.parse(line) as { id?: string | number; method: string; params?: unknown });
			}
		});
	}

	kill(signal = "SIGTERM") {
		this.killed.push(signal);
		this.emit("close", null, signal);
		return true;
	}

	private handle(message: { id?: string | number; method?: string; params?: unknown; error?: unknown; result?: unknown }) {
		if (message.method === undefined && message.id !== undefined) {
			this.responses.push({ id: message.id, ...(message.error === undefined ? {} : { error: message.error }), ...(message.result === undefined ? {} : { result: message.result }) });
			return;
		}
		if (message.id === undefined) return;
		this.requests.push({ method: message.method!, params: message.params });
		let result: unknown = {};
		if (message.method === "model/list") {
			const params = message.params as { cursor?: string };
			if (params.cursor === "page-2") {
				this.modelPage++;
				result = { data: [model("gpt-test-2", "Reasoning Two")], nextCursor: null };
			} else {
				this.modelPage++;
				result = { data: [model("gpt-test-1", "Reasoning One"), { ...model("hidden-model", "Hidden"), hidden: true }], nextCursor: "page-2" };
			}
		}
		if (message.method === "account/read") result = { account: null, userId: null, requiresOpenaiAuth: true, workspaceRouting: null };
		this.stdout.write(`${JSON.stringify({ id: message.id, result })}\n`);
	}
}

function model(id: string, displayName: string) {
	return {
		id, model: id, displayName, description: "", upgrade: null, upgradeInfo: null, availabilityNux: null,
		modelSpecialty: null, hidden: false, supportedReasoningEfforts: [{ reasoningEffort: "medium", description: null }],
		defaultReasoningEffort: "medium", inputModalities: ["text"], supportsPersonality: false,
		multiAgentVersion: null, additionalSpeedTiers: [], serviceTiers: [], defaultServiceTier: null,
		availableAccessPrograms: null, isDefault: false,
	};
}

async function fixture() {
	const child = new ControlledAppServerProcess();
	const spawnCalls: Array<{ binary: string; args: string[]; options: unknown }> = [];
	const app = await openCodexAppServer({
		binary: "C:\\Codex\\codex.exe",
		spawnProcess: ((binary: string, args: string[], options: unknown) => {
			spawnCalls.push({ binary, args, options });
			return child;
		}) as never,
	});
	return { app, child, spawnCalls };
}

test("App Server startup uses stdio and disables native tools and configured MCP servers", async () => {
	const { app, child, spawnCalls } = await fixture();
	try {
		assert.deepEqual(spawnCalls[0]?.args.slice(0, 3), ["app-server", "--listen", "stdio://"]);
		const args = spawnCalls[0]?.args.join(" ") ?? "";
		assert.match(args, /mcp_servers=\{\}/);
		assert.match(args, /features\.shell_tool=false/);
		assert.match(args, /web_search="disabled"/);
		assert.match(args, /features\.browser_use=false/);
		assert.deepEqual(child.requests[0]?.method, "initialize");
		assert.deepEqual(child.requests[0]?.params, {
			clientInfo: { name: "learnharness", title: "LearnHarness", version: "0.7.0" },
			capabilities: { experimentalApi: true, requestAttestation: false },
		});
	} finally {
		await app.close();
	}
});

test("model discovery follows all App Server pages and omits hidden models", async () => {
	const { app, child } = await fixture();
	try {
		assert.deepEqual(await app.listModels(), [
			{ id: "gpt-test-1", name: "Reasoning One", reasoningEfforts: ["medium"], supportsImages: false },
			{ id: "gpt-test-2", name: "Reasoning Two", reasoningEfforts: ["medium"], supportsImages: false },
		]);
		assert.deepEqual(child.requests.filter((request) => request.method === "model/list").map((request) => request.params), [
			{ includeHidden: false }, { includeHidden: false, cursor: "page-2" },
		]);
	} finally {
		await app.close();
	}
});

test("account status is read without returning account identifiers", async () => {
	const { app } = await fixture();
	try {
		assert.equal(await app.isSignedIn(), false);
	} finally {
		await app.close();
	}
});

test("App Server notifications are delivered and unknown server requests fail closed", async () => {
	const { app, child } = await fixture();
	const notifications: unknown[] = [];
	app.onNotification((method, params) => notifications.push({ method, params }));
	try {
		child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { turnId: "turn-1" } })}\n`);
		child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: "request-1", method: "item/tool/requestUserInput", params: {} })}\n`);
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(notifications, [{ method: "turn/started", params: { turnId: "turn-1" } }]);
		assert.deepEqual(child.responses, [{ id: "request-1", error: { code: -32601, message: "Unsupported App Server request" } }]);
	} finally {
		await app.close();
	}
});


test("App Server delivers an admitted dynamic tool call and returns its result", async () => {
	const { app, child } = await fixture();
	app.onRequest(async (method, params) => {
		assert.equal(method, "item/tool/call");
		assert.deepEqual(params, { tool: "quiz" });
		return { contentItems: [{ type: "inputText", text: "4" }], success: true };
	});
	try {
		child.stdout.write(`${JSON.stringify({ id: "tool-1", method: "item/tool/call", params: { tool: "quiz" } })}\n`);
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(child.responses, [{ id: "tool-1", result: { contentItems: [{ type: "inputText", text: "4" }], success: true } }]);
	} finally { await app.close(); }
});

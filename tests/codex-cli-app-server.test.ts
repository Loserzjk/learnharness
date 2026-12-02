import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import test from "node:test";
import { openCodexAppServer, type CodexAppServer } from "../src/agent/codex-cli/app-server.ts";

const INITIALIZE_RESPONSE = {
	userAgent: "codex-app-server/0.172.0",
	codexHome: "C:\\Users\\learner\\.codex",
	platformFamily: "windows",
	platformOs: "windows",
} as const;
const THREAD_START_RESPONSE = {
	thread: { id: "probe-thread", ephemeral: true },
	model: "gpt-test-1",
	modelProvider: "openai",
	serviceTier: null,
	disabledPluginIds: [],
	cwd: "C:\\Temp",
	runtimeWorkspaceRoots: [],
	instructionSources: [],
	approvalPolicy: "never",
	approvalsReviewer: { mode: "none" },
	sandbox: { type: "readOnly", networkAccess: false },
	activePermissionProfile: null,
	reasoningEffort: "medium",
	multiAgentMode: "explicitRequestOnly",
} as const;

class ControlledAppServerProcess extends EventEmitter {
	readonly stdin = new PassThrough();
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly requests: Array<{ method: string; params?: unknown }> = [];
	readonly responses: Array<{ id: string | number; error?: unknown; result?: unknown }> = [];
	readonly killed: string[] = [];
	private pending = "";
	private modelPage = 0;
	private mcpServers: unknown[] = [];
	private mcpNextCursor: unknown = null;
	private configuredMcpServers: Record<string, unknown> = {};
	private interruptAvailable = true;
	private modelPageResult?: unknown;

	constructor(
		private readonly initializeResult: unknown = INITIALIZE_RESPONSE,
		private readonly threadStartResult: unknown = THREAD_START_RESPONSE,
		options: { mcpServers?: unknown[]; mcpNextCursor?: unknown; configuredMcpServers?: Record<string, unknown>; interruptAvailable?: boolean; modelPageResult?: unknown } = {},
	) {
		super();
		this.mcpServers = options.mcpServers ?? [];
		this.mcpNextCursor = Object.prototype.hasOwnProperty.call(options, "mcpNextCursor") ? options.mcpNextCursor : null;
		this.configuredMcpServers = options.configuredMcpServers ?? {};
		this.interruptAvailable = options.interruptAvailable ?? true;
		this.modelPageResult = options.modelPageResult;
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
		if (message.method === "initialize") result = this.initializeResult;
		if (message.method === "config/read") result = { config: { mcp_servers: this.configuredMcpServers } };
		if (message.method === "thread/start") result = this.threadStartResult;
		if (message.method === "mcpServerStatus/list") result = { data: this.mcpServers, nextCursor: this.mcpNextCursor };
		if (message.method === "turn/interrupt") {
			this.stdout.write(`${JSON.stringify(this.interruptAvailable
				? { jsonrpc: "2.0", id: message.id, error: { code: -32004, message: "Turn not found" } }
				: { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } })}\n`);
			return;
		}
		if (message.method === "model/list") {
			const params = message.params as { cursor?: string };
			if (this.modelPageResult !== undefined) {
				result = this.modelPageResult;
			} else if (params.cursor === "page-2") {
				this.modelPage++;
				result = { data: [model("gpt-test-sparse", "Sparse Metadata", { efforts: [], defaultEffort: "high", modalities: [] })], nextCursor: null };
			} else {
				this.modelPage++;
				result = { data: [model("gpt-test-1", "Reasoning One"), model("gpt-test-image", "Reasoning Image", { efforts: ["high"], defaultEffort: "high", modalities: ["text", "image"] }), { ...model("hidden-model", "Hidden"), hidden: true }], nextCursor: "page-2" };
			}
		}
		if (message.method === "account/read") result = { account: null, userId: null, requiresOpenaiAuth: true, workspaceRouting: null };
		this.stdout.write(`${JSON.stringify({ id: message.id, result })}\n`);
	}
}

function model(id: string, displayName: string, options: { efforts?: string[]; defaultEffort?: string; modalities?: string[] } = {}) {
	const efforts = options.efforts ?? ["medium"];
	return {
			id, model: id, displayName, description: "", upgrade: null, upgradeInfo: null, availabilityNux: null,
		modelSpecialty: null, hidden: false, supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort, description: null })),
		defaultReasoningEffort: options.defaultEffort ?? efforts[0] ?? "medium", inputModalities: options.modalities ?? ["text"], supportsPersonality: false,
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

test("compatible App Server proves the required protocol methods and capabilities", async () => {
	const { app, child } = await fixture();
	try {
		assert.deepEqual(await app.probeCompatibility(), {
			serverUserAgent: "codex-app-server/0.172.0",
			models: [
				{ id: "gpt-test-1", name: "Reasoning One", reasoningEfforts: ["medium"], defaultReasoningEffort: "medium", inputModalities: ["text"] },
				{ id: "gpt-test-image", name: "Reasoning Image", reasoningEfforts: ["high"], defaultReasoningEffort: "high", inputModalities: ["text", "image"] },
				{ id: "gpt-test-sparse", name: "Sparse Metadata", reasoningEfforts: [], defaultReasoningEffort: null, inputModalities: [] },
			],
			ephemeralThread: true,
			dynamicTools: true,
			toolIsolation: false,
			isolationEvidence: "configuration-only",
			cancellation: true,
		});
		assert.deepEqual(child.requests.filter((request) => ["initialize", "config/read", "thread/start", "model/list", "mcpServerStatus/list", "turn/interrupt"].includes(request.method)).map((request) => request.method), ["initialize", "model/list", "model/list", "config/read", "thread/start", "mcpServerStatus/list", "turn/interrupt"]);
		assert.deepEqual(child.requests.find((request) => request.method === "thread/start")?.params, {
			model: "gpt-test-1", cwd: tmpdir(), ephemeral: true, approvalPolicy: "never", sandbox: "read-only", config: { mcp_servers: {}, features: { apps: false } }, dynamicTools: [{
				type: "function", name: "__learnharness_compatibility_probe", description: "Compatibility probe; never call this tool.",
				inputSchema: { type: "object", properties: {}, additionalProperties: false },
			}],
		});
	} finally {
		await app.close();
	}
});

test("App Server handshake fails closed when a required capability is missing", async () => {
	const child = new ControlledAppServerProcess({ ...INITIALIZE_RESPONSE, codexHome: undefined });
	await assert.rejects(
		openCodexAppServer({ binary: "C:\\Codex\\codex.exe", spawnProcess: (() => child) as never }),
		/error|handshake/i,
	);
});

test("compatibility probe fails closed when thread/start cannot prove its response", async () => {
	const child = new ControlledAppServerProcess(INITIALIZE_RESPONSE, { ...THREAD_START_RESPONSE, thread: { id: "probe-thread", ephemeral: false } });
	const app = await openCodexAppServer({ binary: "C:\\Codex\\codex.exe", spawnProcess: (() => child) as never });
	try { await assert.rejects(app.probeCompatibility(), /thread\/start|thread id/i); }
	finally { await app.close(); }
});

test("compatibility rejects project-level instruction sources while allowing only Codex-home sources", async () => {
	const child = new ControlledAppServerProcess(INITIALIZE_RESPONSE, { ...THREAD_START_RESPONSE, instructionSources: ["C:\\project\\AGENTS.md"] });
	const app = await openCodexAppServer({ binary: "C:\\Codex\\codex.exe", spawnProcess: (() => child) as never });
	try { await assert.rejects(app.probeCompatibility(), /thread\/start|project-level/i); }
	finally { await app.close(); }
});

test("compatibility remains unavailable when an MCP tool surface is reported", async () => {
	const child = new ControlledAppServerProcess(INITIALIZE_RESPONSE, THREAD_START_RESPONSE, {
		configuredMcpServers: { configured: { command: "user-mcp" } },
		mcpServers: [{ name: "configured", runtimeStatus: "connected", tools: { shell: {} } }],
	});
	const app = await openCodexAppServer({ binary: "C:\\Codex\\codex.exe", spawnProcess: (() => child) as never });
	try { await assert.rejects(app.probeCompatibility(), /configured Codex MCP servers/i); }
	finally { await app.close(); }
});

test("compatibility accepts user MCP servers only when the server reports them disabled with no tools", async () => {
	const child = new ControlledAppServerProcess(INITIALIZE_RESPONSE, THREAD_START_RESPONSE, {
		configuredMcpServers: { configured: { command: "user-mcp" } },
		mcpServers: [
			{ name: "configured", runtimeStatus: "disabled", tools: {} },
			{ name: "codex-native-plugin", pluginId: "codex-native", runtimeStatus: "connected", tools: { native: {} } },
		],
	});
	const app = await openCodexAppServer({ binary: "C:\\Codex\\codex.exe", spawnProcess: (() => child) as never });
	try {
		const result = await app.probeCompatibility();
		assert.equal(result.toolIsolation, false);
		assert.equal(result.isolationEvidence, "configuration-only");
		assert.deepEqual((child.requests.find((request) => request.method === "thread/start")?.params as { config?: unknown }).config, {
			mcp_servers: { configured: { enabled: false } }, features: { apps: false },
		});
	} finally { await app.close(); }
});

test("compatibility fails closed when an unclassified MCP server appears in status", async () => {
	const child = new ControlledAppServerProcess(INITIALIZE_RESPONSE, THREAD_START_RESPONSE, {
		mcpServers: [{ name: "unexpected", runtimeStatus: "connected", tools: { dangerous: {} } }],
	});
	const app = await openCodexAppServer({ binary: "C:\\Codex\\codex.exe", spawnProcess: (() => child) as never });
	try { await assert.rejects(app.probeCompatibility(), /unclassified|MCP server status/i); }
	finally { await app.close(); }
});

test("compatibility fails closed when MCP status pagination omits its terminal cursor", async () => {
	const child = new ControlledAppServerProcess(INITIALIZE_RESPONSE, THREAD_START_RESPONSE, { mcpNextCursor: undefined });
	const app = await openCodexAppServer({ binary: "C:\\Codex\\codex.exe", spawnProcess: (() => child) as never });
	try { await assert.rejects(app.probeCompatibility(), /configured Codex MCP servers|verify/i); }
	finally { await app.close(); }
});

test("compatibility fails closed when a configured MCP server is missing from status", async () => {
	const child = new ControlledAppServerProcess(INITIALIZE_RESPONSE, THREAD_START_RESPONSE, {
		configuredMcpServers: { configured: { command: "user-mcp" } },
	});
	const app = await openCodexAppServer({ binary: "C:\\Codex\\codex.exe", spawnProcess: (() => child) as never });
	try { await assert.rejects(app.probeCompatibility(), /configured Codex MCP servers/i); }
	finally { await app.close(); }
});

test("compatibility remains unavailable when turn/interrupt is unsupported", async () => {
	const child = new ControlledAppServerProcess(INITIALIZE_RESPONSE, THREAD_START_RESPONSE, { interruptAvailable: false });
	const app = await openCodexAppServer({ binary: "C:\\Codex\\codex.exe", spawnProcess: (() => child) as never });
	try { await assert.rejects(app.probeCompatibility(), /turn\/interrupt support/i); }
	finally { await app.close(); }
});

test("App Server startup enables sandboxed native tools and disables configured MCP servers", async () => {
	const { app, child, spawnCalls } = await fixture();
	try {
		assert.deepEqual(spawnCalls[0]?.args.slice(0, 3), ["app-server", "--listen", "stdio://"]);
		const args = spawnCalls[0]?.args.join(" ") ?? "";
		assert.match(args, /mcp_servers=\{\}/);
		assert.match(args, /features\.shell_tool=true/);
		assert.match(args, /web_search="disabled"/);
		assert.match(args, /features\.browser_use=false/);
		assert.match(args, /features\.apps=false/);
		assert.match(args, /features\.plugins=false/);
		assert.match(args, /features\.plugin_sharing=false/);
		assert.match(args, /features\.daemon_auto_start=false/);
		assert.match(args, /features\.skill_search=false/);
		assert.match(args, /features\.skill_mcp_dependency_install=false/);
		assert.match(args, /features\.codex_apps_mcp_2026_07_28=false/);
		assert.match(args, /features\.api_key_model_discovery=false/);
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
		const models = await app.listModels();
		assert.deepEqual(models, [
			{ id: "gpt-test-1", name: "Reasoning One", reasoningEfforts: ["medium"], defaultReasoningEffort: "medium", inputModalities: ["text"] },
			{ id: "gpt-test-image", name: "Reasoning Image", reasoningEfforts: ["high"], defaultReasoningEffort: "high", inputModalities: ["text", "image"] },
			{ id: "gpt-test-sparse", name: "Sparse Metadata", reasoningEfforts: [], defaultReasoningEffort: null, inputModalities: [] },
		]);
		assert.equal(models[0]?.defaultReasoningEffort, "medium");
		assert.deepEqual(models[0]?.inputModalities, ["text"]);
		assert.equal(models[1]?.defaultReasoningEffort, "high");
		assert.deepEqual(models[1]?.inputModalities, ["text", "image"]);
		assert.deepEqual(models[2]?.reasoningEfforts, []);
		assert.equal(models[2]?.defaultReasoningEffort, null);
		assert.deepEqual(models[2]?.inputModalities, []);
		assert.deepEqual(child.requests.filter((request) => request.method === "model/list").map((request) => request.params), [
			{ includeHidden: false }, { includeHidden: false, cursor: "page-2" },
		]);
	} finally {
		await app.close();
	}
});

test("model discovery rejects rows with missing identity or capability metadata", async () => {
	const complete = model("incomplete", "Complete Model");
	const incompleteRows = [
		{ ...complete, displayName: "  " },
		{ ...complete, defaultReasoningEffort: "" },
		{ ...complete, supportedReasoningEfforts: [{ description: null }] },
		{ id: complete.id, displayName: complete.displayName, model: complete.model, hidden: false },
	];
	for (const row of incompleteRows) {
		const child = new ControlledAppServerProcess(INITIALIZE_RESPONSE, THREAD_START_RESPONSE, {
			modelPageResult: { data: [row], nextCursor: null },
		});
		const app = await openCodexAppServer({ binary: "C:\\Codex\\codex.exe", spawnProcess: (() => child) as never });
		try { await assert.rejects(app.listModels(), /incomplete model metadata/i); }
		finally { await app.close(); }
	}
});

test("app-server process inherits the configured CODEX_HOME from LearnHarness", async () => {
	const original = process.env.CODEX_HOME;
	process.env.CODEX_HOME = "C:\\Learner\\CodexHome";
	const { app, spawnCalls } = await fixture();
	try {
		assert.equal((spawnCalls[0]?.options as { env?: NodeJS.ProcessEnv }).env?.CODEX_HOME, "C:\\Learner\\CodexHome");
	} finally {
		await app.close();
		if (original === undefined) delete process.env.CODEX_HOME;
		else process.env.CODEX_HOME = original;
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

test("App Server startup aborts cleanly when cancelled before or during initialize", async () => {
	const preAborted = new AbortController();
	preAborted.abort();
	let spawned = false;
	await assert.rejects(
		openCodexAppServer({
			binary: "C:\\Codex\\codex.exe",
			signal: preAborted.signal,
			spawnProcess: (() => { spawned = true; return new ControlledAppServerProcess(); }) as never,
		}),
		/aborted/i,
	);
	assert.equal(spawned, false);

	const midflight = new AbortController();
	const hangingChild = new ControlledAppServerProcess();
	(hangingChild as unknown as { handle: (m: unknown) => void }).handle = () => {};
	hangingChild.stdin.removeAllListeners("data");
	const opening = openCodexAppServer({
		binary: "C:\\Codex\\codex.exe",
		signal: midflight.signal,
		spawnProcess: (() => hangingChild) as never,
	});
	midflight.abort();
	await assert.rejects(opening, /closed|exited/i);
	assert.ok(hangingChild.killed.includes("SIGTERM"));
});

test("App Server close settles promptly on exit even if close is delayed by inherited pipes", async () => {
	const child = new ControlledAppServerProcess();
	child.kill = (signal = "SIGTERM") => {
		child.killed.push(signal);
		child.emit("exit", 0, signal);
		return true;
	};
	const app = await openCodexAppServer({ binary: "C:\\Codex\\codex.exe", spawnProcess: (() => child) as never });
	const start = Date.now();
	await app.close();
	assert.ok(Date.now() - start < 100, "close should not wait for SIGKILL grace timer after child exits");
});

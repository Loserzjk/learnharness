import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import test, { after, type TestContext } from "node:test";
import { Type } from "typebox";

const testData = mkdtempSync(join(tmpdir(), "lh-agy-cli-test-"));
process.env.LH_DATA_DIR = testData;
after(() => rmSync(testData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const { SETTINGS_FILE } = await import("../config.ts");
const { PUT } = await import("../app/api/settings/[section]/route.ts");
const { normalizeContext } = await import("@earendil-works/pi-ai/utils/transcript");
const { ANTIGRAVITY_CLI_PROVIDER } = await import("../src/core/contracts/antigravity-cli.ts");
const { sanitizeUserSettings } = await import("../src/core/settings.ts");
const { resolveAntigravityBinary } = await import("../src/agent/antigravity-cli/binary.ts");
const { parseAntigravityCliLine } = await import("../src/agent/antigravity-cli/cli-events.ts");
const { ANTIGRAVITY_CLI_MODELS } = await import("../src/agent/antigravity-cli/provider.ts");
const { createAntigravityCliStreamFunction } = await import("../src/agent/antigravity-cli/stream.ts");
const { materializeStagedImages, toAntigravityInput } = await import("../src/agent/antigravity-cli/transcript.ts");
const { antigravityCliAvailable, antigravityCliEnabled } = await import("../src/server/antigravity-cli-config.ts");
const { antigravityCliInstallationResponse } = await import("../src/server/antigravity-cli.ts");
const { providerKeyPresent } = await import("../src/server/keys.ts");
const { modelCatalog, validateModelsSettings } = await import("../src/server/model-catalog.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");

function setupCliEnv(t: TestContext) {
	const previous = readSettings();
	const prevPath = process.env.PATH;
	const dir = mkdtempSync(join(tmpdir(), "agy-bin-"));
	writeFileSync(join(dir, process.platform === "win32" ? "agy.exe" : "agy"), "", { mode: 0o755 });
	process.env.PATH = `${dir}${delimiter}${prevPath ?? ""}`;
	t.after(() => {
		if (previous) writeSettings(previous);
		else rmSync(SETTINGS_FILE, { force: true });
		if (prevPath === undefined) delete process.env.PATH;
		else process.env.PATH = prevPath;
		rmSync(dir, { recursive: true, force: true });
	});
	writeSettings({ version: 1 });
}

test("resolveAntigravityBinary locates agy.exe on Windows and agy on POSIX", () => {
	const winBin = resolveAntigravityBinary({
		env: { PATH: "", LOCALAPPDATA: "C:\\Users\\Demo\\AppData\\Local" },
		platform: "win32",
		homeDir: "C:\\Users\\Demo",
		cwd: "C:\\work",
		isExecutable: (p) => p === "C:\\Users\\Demo\\AppData\\Local\\agy\\bin\\agy.exe",
	});
	assert.equal(winBin, "C:\\Users\\Demo\\AppData\\Local\\agy\\bin\\agy.exe");

	const posixBin = resolveAntigravityBinary({
		env: { PATH: "/usr/local/bin:/usr/bin" },
		platform: "linux",
		homeDir: "/home/demo",
		cwd: "/work",
		isExecutable: (p) => p === "/usr/local/bin/agy",
	});
	assert.equal(posixBin, "/usr/local/bin/agy");
});

test("parseAntigravityCliLine decodes init, text deltas, tool active, and result events", () => {
	assert.deepEqual(
		parseAntigravityCliLine(JSON.stringify({ event: "init", conversation_id: "c1", init: { tools: ["run_command"] } })),
		{ type: "init", conversationId: "c1", tools: ["run_command"] },
	);
	assert.deepEqual(
		parseAntigravityCliLine(JSON.stringify({
			event: "step_update",
			step_update: {
				step_index: 1,
				state: "DONE",
				step_type: "agent_response",
				text_delta: "Hello!",
				usage: { input_tokens: 100, output_tokens: 12, cache_read_tokens: 40 },
			},
		})),
		{ type: "textDelta", stepIndex: 1, text: "Hello!", done: true, usage: { input: 100, output: 12, cacheRead: 40 } },
	);
	assert.deepEqual(
		parseAntigravityCliLine(JSON.stringify({
			event: "step_update",
			step_update: { step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "mcp_learnharness_quiz", tool_info: { parameters: { q: "x" } } },
		})),
		{ type: "toolActive", stepIndex: 2, toolName: "mcp_learnharness_quiz", parameters: { q: "x" } },
	);
	assert.deepEqual(
		parseAntigravityCliLine(JSON.stringify({
			event: "result",
			result: { status: "SUCCESS", response: "Hello!", usage: { input_tokens: 100, output_tokens: 12, cache_read_tokens: 40 } },
		})),
		{ type: "resultSuccess", response: "Hello!", usage: { input: 100, output: 12, cacheRead: 40 } },
	);
});

test("toAntigravityInput stages image blocks into text placeholders", () => {
	const input = toAntigravityInput([
		{ role: "system", content: "You are a tutor.", timestamp: 1 } as never,
		{
			role: "user",
			content: [
				{ type: "text", text: "Inspect this figure" },
				{ type: "image", data: Buffer.from("pngbytes").toString("base64"), mimeType: "image/png" },
			],
			timestamp: 2,
		},
	]);
	assert.equal(input.systemPrompt, "You are a tutor.");
	assert.equal(input.stagedImages.length, 1);
	assert.equal(input.stagedImages[0]!.extension, "png");
	const materialized = materializeStagedImages(
		input.userText,
		new Map([[input.stagedImages[0]!.placeholder, "C:\\tmp\\img-0.png"]]),
	);
	assert.ok(materialized.includes("C:\\tmp\\img-0.png"));
	assert.ok(!materialized.includes("__LH_STAGED_IMAGE_0__"));
});

test("opt-in gate defaults off, preserves saved pins, and exposes catalog when enabled", async (t) => {
	setupCliEnv(t);
	const models = { strong: { model: { provider: ANTIGRAVITY_CLI_PROVIDER, id: "gemini-4-hydrogen-medium" } } };
	writeSettings({ version: 1, models });
	assert.equal(antigravityCliEnabled(), false);
	assert.equal(antigravityCliAvailable(), false);
	assert.equal(providerKeyPresent(ANTIGRAVITY_CLI_PROVIDER), false);
	assert(!modelCatalog().models.some((m) => m.provider === ANTIGRAVITY_CLI_PROVIDER));

	const forbidden = await antigravityCliInstallationResponse(
		new Request("http://test/api/antigravity-cli", { headers: { "x-learnharness-antigravity-cli": "1" } }),
		async () => assert.fail("disabled CLI must not run inspect"),
	);
	assert.equal(forbidden.status, 403);

	const res = await PUT(
		new Request("http://test/api/settings/antigravityCli", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ enabled: true }),
		}),
		{ params: Promise.resolve({ section: "antigravityCli" }) },
	);
	assert.equal(res.status, 200);
	assert.equal(antigravityCliEnabled(), true);
	assert.equal(antigravityCliAvailable(), true);
	assert.equal(providerKeyPresent(ANTIGRAVITY_CLI_PROVIDER), true);
	assert.equal(modelCatalog().models.filter((m) => m.provider === ANTIGRAVITY_CLI_PROVIDER).length, ANTIGRAVITY_CLI_MODELS.length);
	assert.equal(validateModelsSettings(models, models).ok, true);
	assert.equal(sanitizeUserSettings({ version: 1, antigravityCli: { enabled: "yes" } })?.antigravityCli?.enabled, undefined);
});

test("streamAntigravityCli streams text and supports parked MCP tool calls + continueTurn", async () => {
	class FakeChild extends EventEmitter {
		stdin = new PassThrough();
		stdout = new PassThrough();
		stderr = new PassThrough();
		killed = false;
		kill() {
			if (this.killed) return true;
			this.killed = true;
			this.emit("close", 0);
			return true;
		}
	}

	const child = new FakeChild();
	let spawnedArgs: string[] = [];
	let mcpEndpointUrl = "";
	let mcpAuthHeader = "";

	const streamFn = createAntigravityCliStreamFunction(async (args, options) => {
		spawnedArgs = args;
		const { readFileSync } = await import("node:fs");
		const cfg = JSON.parse(readFileSync(join(options.cwd, ".agents", "mcp_config.json"), "utf8"));
		mcpEndpointUrl = cfg.mcpServers.learnharness.serverUrl;
		mcpAuthHeader = cfg.mcpServers.learnharness.headers.Authorization;
		return child as never;
	});

	const model = ANTIGRAVITY_CLI_MODELS[0]!;
	const tools = [
		{ name: "quiz", description: "Ask a quiz", parameters: Type.Object({ q: Type.String() }) },
	];
	const userMsg = { role: "user" as const, content: "Teach me", timestamp: 1 };
	const stream1 = streamFn(model, normalizeContext({ systemPrompt: "Be concise.", messages: [userMsg], tools }), { sessionId: "s1" });

	const waitStart = new Promise<void>((resolve) => {
		child.stdin.once("data", () => resolve());
	});
	await waitStart;
	assert.ok(spawnedArgs.includes("--agent"));
	assert.ok(spawnedArgs.includes(model.id));

	// Simulate agy calling the local MCP server AND emitting step_update toolActive.
	const initRes = await fetch(mcpEndpointUrl, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Authorization: mcpAuthHeader,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "agy", version: "1.0" } },
		}),
	});
	assert.equal(initRes.status, 200);
	const mcpSessionId = initRes.headers.get("mcp-session-id")!;

	// Hold CallTool open just like agy does in production.
	const mcpCallPromise = fetch(mcpEndpointUrl, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Authorization: mcpAuthHeader,
			"mcp-session-id": mcpSessionId,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "quiz", arguments: { q: "2+2?" }, _meta: { progressToken: "tok:2" } },
		}),
	});

	child.stdout.write(JSON.stringify({
		event: "step_update",
		step_update: { step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "mcp_learnharness_quiz", tool_info: { parameters: { q: "2+2?" } } },
	}) + "\n");

	let admittedMsg: unknown;
	for await (const ev of stream1) {
		if (ev.type === "done") admittedMsg = ev.message;
	}
	const assistantMsg = admittedMsg as { stopReason: string; content: { type: string; id: string; name: string }[] };
	assert.equal(assistantMsg.stopReason, "toolUse");
	assert.equal(assistantMsg.content[0]!.name, "quiz");

	// Continue turn with learner tool result.
	const toolResultMsg = {
		role: "toolResult" as const,
		toolCallId: assistantMsg.content[0]!.id,
		toolName: "quiz",
		content: [{ type: "text" as const, text: "4" }],
		isError: false,
		timestamp: 2,
	};
	const stream2 = streamFn(
		model,
		normalizeContext({ systemPrompt: "Be concise.", messages: [userMsg, assistantMsg as never, toolResultMsg], tools }),
		{ sessionId: "s1" },
	);

	const mcpCallRes = await mcpCallPromise;
	assert.equal(mcpCallRes.status, 200);
	const mcpBodyText = await mcpCallRes.text();
	assert.ok(mcpBodyText.includes('"text":"4"'));

	child.stdout.write(JSON.stringify({
		event: "step_update",
		step_update: { step_index: 3, state: "DONE", step_type: "agent_response", text_delta: "Correct!", usage: { input_tokens: 50, output_tokens: 10, cache_read_tokens: 20 } },
	}) + "\n");
	child.stdout.write(JSON.stringify({
		event: "result",
		result: { status: "SUCCESS", response: "Correct!" },
	}) + "\n");

	let finalMsg: unknown;
	for await (const ev of stream2) {
		if (ev.type === "done") finalMsg = ev.message;
	}
	const finalAssistant = finalMsg as { stopReason: string; content: { type: string; text?: string }[]; usage: { input: number; output: number; cacheRead: number } };
	assert.equal(finalAssistant.stopReason, "stop");
	assert.equal(finalAssistant.content[0]!.text, "Correct!");
	assert.equal(finalAssistant.usage.input, 50);
	assert.equal(finalAssistant.usage.output, 10);
	assert.equal(finalAssistant.usage.cacheRead, 20);
});

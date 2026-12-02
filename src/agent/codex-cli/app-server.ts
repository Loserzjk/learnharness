import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptions } from "node:child_process";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { externalCliEnv } from "../../core/auth-env.ts";
import { instructionSourcesAreGlobal } from "./instructions.ts";
import { readDisabledCodexMcpConfiguration, verifyConfiguredCodexMcpDisabled } from "./mcp-boundary.ts";

type RpcId = string | number;
type RpcMessage = Record<string, unknown>;
type Child = Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout" | "stderr" | "once" | "kill">;
class AppServerRequestError extends Error {
	constructor(message: string, readonly code: number | undefined) { super(message); }
}
export type SpawnAppServer = (binary: string, args: string[], options: SpawnOptions) => Child;
export type CodexAppModel = { id: string; name: string; reasoningEfforts: string[]; defaultReasoningEffort: string | null; inputModalities: ("text" | "image")[] };
export type CodexCompatibility = {
	serverUserAgent: string;
	models: CodexAppModel[];
	ephemeralThread: true;
	dynamicTools: true;
	toolIsolation: boolean;
	isolationEvidence: "configuration-only" | "effective-tool-surface";
	cancellation: true;
};
export interface CodexAppServer {
	request<T = unknown>(method: string, params?: unknown): Promise<T>;
	notify(method: string, params?: unknown): void;
	onExit(listener: (error: Error) => void): () => void;
	onNotification(listener: (method: string, params: unknown) => void): () => void;
	onRequest(handler: (method: string, params: unknown) => Promise<unknown>): () => void;
	listModels(): Promise<CodexAppModel[]>;
	isSignedIn(): Promise<boolean>;
	probeCompatibility(): Promise<CodexCompatibility>;
	close(): Promise<void>;
}

const MODEL_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);
const REQUEST_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 10_000;
const CLOSE_GRACE_MS = process.platform === "win32" ? 150 : 250;

function key(id: RpcId): string {
	return String(typeof id) + ":" + String(id);
}

class JsonRpcAppServer implements CodexAppServer {
	private id = 0;
	private closed = false;
	private handshake?: { userAgent: string; codexHome: string };
	private pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
	private exitListeners = new Set<(error: Error) => void>();
	private listeners = new Set<(method: string, params: unknown) => void>();
	private requestHandler?: (method: string, params: unknown) => Promise<unknown>;
	private lines: ReturnType<typeof createInterface>;
	private probeTimeoutMs?: number;

	constructor(private child: Child) {
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stderr.resume();
		this.lines = createInterface({ input: child.stdout });
		this.lines.on("line", (line) => this.handleLine(line));
		child.once("error", (cause) => this.handleExit(new Error(`Codex App Server failed to start: ${cause.message}`)));
		child.once("close", () => {
			this.handleExit(new Error("Codex App Server exited"));
		});
	}

	async initialize(): Promise<void> {
		const result = await this.request<{ userAgent?: unknown; codexHome?: unknown; platformFamily?: unknown; platformOs?: unknown }>("initialize", {
			clientInfo: { name: "learnharness", title: "LearnHarness", version: "0.7.0" },
			capabilities: { experimentalApi: true, requestAttestation: false },
		}, PROBE_TIMEOUT_MS);
		if (!result || typeof result.userAgent !== "string" || !result.userAgent.trim()
			|| typeof result.codexHome !== "string" || !result.codexHome.trim()
			|| typeof result.platformFamily !== "string" || !result.platformFamily.trim()
			|| typeof result.platformOs !== "string" || !result.platformOs.trim()) {
			throw new Error("Codex App Server protocol handshake was incompatible");
		}
		this.handshake = { userAgent: result.userAgent, codexHome: result.codexHome };
		this.notify("initialized");
	}

	async probeCompatibility(): Promise<CodexCompatibility> {
		const handshake = this.handshake;
		if (!handshake) throw new Error("Codex App Server protocol handshake is unavailable");
		this.probeTimeoutMs = PROBE_TIMEOUT_MS;
		try {
			const models = await this.listModels(PROBE_TIMEOUT_MS);
			if (models.length === 0) throw new Error("Codex App Server is incompatible: model/list returned no usable model metadata");
			const mcpConfiguration = await readDisabledCodexMcpConfiguration(this);
			const result = await this.request<{
				thread?: { id?: unknown; ephemeral?: unknown };
				instructionSources?: unknown;
				approvalPolicy?: unknown;
				sandbox?: { type?: unknown; networkAccess?: unknown };
			}>("thread/start", {
				model: models[0]!.id,
				cwd: tmpdir(),
				ephemeral: true,
				approvalPolicy: "never",
				sandbox: "read-only",
				config: { mcp_servers: mcpConfiguration.disabledServers, features: { apps: false } },
				dynamicTools: [{
					type: "function",
					name: "__learnharness_compatibility_probe",
					description: "Compatibility probe; never call this tool.",
					inputSchema: { type: "object", properties: {}, additionalProperties: false },
				}],
			}, PROBE_TIMEOUT_MS);
			const thread = result?.thread;
			if (!thread || typeof thread.id !== "string" || !thread.id || thread.ephemeral !== true
				|| !instructionSourcesAreGlobal(result.instructionSources, handshake.codexHome) || result.approvalPolicy !== "never"
				|| !result.sandbox || result.sandbox.type !== "readOnly" || result.sandbox.networkAccess !== false) {
				throw new Error("Codex App Server is incompatible: thread/start did not return a thread id");
			}
			await verifyConfiguredCodexMcpDisabled(this, thread.id, mcpConfiguration.serverNames);
			try {
				await this.request("turn/interrupt", { threadId: thread.id, turnId: "learnharness-compatibility-probe-no-turn" }, PROBE_TIMEOUT_MS);
			} catch (error) {
				if (!(error instanceof AppServerRequestError) || error.code === -32601) {
					throw new Error("Codex App Server is incompatible: turn/interrupt support could not be verified");
				}
			}
			return {
				serverUserAgent: handshake.userAgent,
				models,
				ephemeralThread: true,
				dynamicTools: true,
				// Codex 0.172.0 exposes no effective-tool-surface RPC. LearnHarness
				// intentionally permits Codex native tools within the verified
				// read-only, no-network sandbox; only MCP tools must be disabled.
				toolIsolation: false,
				isolationEvidence: "configuration-only",
				cancellation: true,
			};
		} finally {
			this.probeTimeoutMs = undefined;
		}
	}

	request<T = unknown>(method: string, params?: unknown, timeoutMs = this.probeTimeoutMs ?? REQUEST_TIMEOUT_MS): Promise<T> {
		if (this.closed) return Promise.reject(new Error("Codex App Server is closed"));
		const id = ++this.id;
		const requestKey = key(id);
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(requestKey);
				reject(new Error("Codex App Server request timed out"));
			}, timeoutMs);
			timer.unref();
			this.pending.set(requestKey, { resolve: resolve as (value: unknown) => void, reject, timer });
			try {
				const message = { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
				this.child.stdin.write(JSON.stringify(message) + "\n");
			} catch {
				clearTimeout(timer);
				this.pending.delete(requestKey);
				reject(new Error("Could not write to Codex App Server"));
			}
		});
	}

	notify(method: string, params?: unknown): void {
		if (this.closed) return;
		const message = { jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) };
		try { this.child.stdin.write(JSON.stringify(message) + "\n"); } catch {}
	}

	onExit(listener: (error: Error) => void): () => void {
		this.exitListeners.add(listener);
		return () => this.exitListeners.delete(listener);
	}

	onNotification(listener: (method: string, params: unknown) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	onRequest(handler: (method: string, params: unknown) => Promise<unknown>): () => void {
		this.requestHandler = handler;
		return () => { if (this.requestHandler === handler) this.requestHandler = undefined; };
	}

	async listModels(timeoutMs = REQUEST_TIMEOUT_MS): Promise<CodexAppModel[]> {
		const models: CodexAppModel[] = [];
		const seen = new Set<string>();
		const cursors = new Set<string>();
		let cursor: string | undefined;
		for (let page = 0; page < 100; page++) {
			const params = { includeHidden: false, ...(cursor ? { cursor } : {}) };
			const result = await this.request<{ data?: unknown; nextCursor?: unknown }>("model/list", params, timeoutMs);
			if (!Array.isArray(result.data)) throw new Error("Codex App Server returned an invalid model page");
			for (const raw of result.data) {
				if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Codex App Server returned invalid model metadata");
				const row = raw as {
					id?: unknown; displayName?: unknown; hidden?: unknown; inputModalities?: unknown; model?: unknown;
					defaultReasoningEffort?: unknown; supportedReasoningEfforts?: unknown;
				};
				if (typeof row.id !== "string" || !row.id.trim() || typeof row.displayName !== "string" || !row.displayName.trim()
					|| typeof row.model !== "string" || !row.model.trim() || !Array.isArray(row.inputModalities)
					|| !row.inputModalities.every((value) => typeof value === "string")
					|| typeof row.defaultReasoningEffort !== "string" || !row.defaultReasoningEffort.trim()
					|| !Array.isArray(row.supportedReasoningEfforts) || typeof row.hidden !== "boolean") {
					throw new Error("Codex App Server returned incomplete model metadata");
				}
				if (!row.supportedReasoningEfforts.every((item) => !!item && typeof item === "object"
					&& typeof (item as { reasoningEffort?: unknown }).reasoningEffort === "string")) {
					throw new Error("Codex App Server returned incomplete model metadata");
				}
				if (row.hidden === true || typeof row.id !== "string" || !row.id || seen.has(row.id)) continue;
				seen.add(row.id);
				const efforts = Array.isArray(row.supportedReasoningEfforts)
					? row.supportedReasoningEfforts.flatMap((item) => {
							if (!item || typeof item !== "object") return [];
							const effort = (item as { reasoningEffort?: unknown }).reasoningEffort;
							return typeof effort === "string" && MODEL_EFFORTS.has(effort) ? [effort] : [];
						})
					: [];
				const uniqueEfforts = [...new Set(efforts)];
				models.push({
					id: row.id,
					name: row.displayName,
					reasoningEfforts: uniqueEfforts,
					defaultReasoningEffort: uniqueEfforts.includes(row.defaultReasoningEffort) ? row.defaultReasoningEffort : null,
					inputModalities: row.inputModalities.filter((value): value is "text" | "image" => value === "text" || value === "image"),
				});
			}
				if (result.nextCursor === null) return models;
				if (typeof result.nextCursor !== "string" || !result.nextCursor) throw new Error("Codex App Server returned an invalid model cursor");
			if (cursors.has(result.nextCursor)) throw new Error("Codex App Server repeated a model cursor");
			cursors.add(result.nextCursor);
			cursor = result.nextCursor;
		}
		throw new Error("Codex App Server returned too many model pages");
	}

	async isSignedIn(): Promise<boolean> {
		const result = await this.request<{ account?: unknown }>("account/read", {});
		return result.account !== null && result.account !== undefined;
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.lines.close();
		this.failPending(new Error("Codex App Server closed"));
		await new Promise<void>((resolve) => {
			let settled = false;
			let timer: NodeJS.Timeout;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				const removable = this.child as Child & { off?: (event: string, listener: () => void) => void };
				removable.off?.("close", finish);
				removable.off?.("exit", finish);
				try { this.child.stdin.destroy?.(); } catch {}
				try { this.child.stdout.destroy?.(); } catch {}
				try { this.child.stderr.destroy?.(); } catch {}
				resolve();
			};
			this.child.once("close", finish);
			this.child.once("exit", finish);
			timer = setTimeout(() => {
				try { this.child.kill("SIGKILL"); } catch {}
				finish();
			}, CLOSE_GRACE_MS);
			timer.unref();
			try {
				this.child.stdin.end();
				this.child.kill("SIGTERM");
			} catch { finish(); }
		});
	}

	private handleLine(line: string): void {
		let message: RpcMessage;
		try {
			const parsed: unknown = JSON.parse(line);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
			message = parsed as RpcMessage;
		} catch { return; }
		if (message.jsonrpc !== undefined && message.jsonrpc !== "2.0") return;
		if (typeof message.method === "string") {
			if (message.id === undefined) {
				for (const listener of this.listeners) listener(message.method, message.params);
			} else {
				this.respondToRequest(message.id, message.method, message.params);
			}
			return;
		}
		if (typeof message.id !== "string" && typeof message.id !== "number") return;
		const requestKey = key(message.id);
		const pending = this.pending.get(requestKey);
		if (!pending) return;
		this.pending.delete(requestKey);
		clearTimeout(pending.timer);
		if (message.error && typeof message.error === "object") {
			const error = message.error as { code?: unknown; message?: unknown };
			pending.reject(new AppServerRequestError(
				typeof error.message === "string" ? error.message : "Codex App Server request failed",
				typeof error.code === "number" ? error.code : undefined,
			));
		} else {
			pending.resolve(message.result);
		}
	}

	private respondToRequest(id: unknown, method: string, params: unknown): void {
		if ((typeof id !== "string" && typeof id !== "number") || !this.requestHandler || method !== "item/tool/call") { this.respondUnsupported(id); return; }
		const handler = this.requestHandler;
		void Promise.resolve().then(() => handler(method, params)).then((result) => {
			if (!this.closed) this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
		}, () => { if (!this.closed) this.respondError(id, -32602, "Invalid dynamic tool request"); }).catch(() => {});
	}

	private respondError(id: unknown, code: number, message: string): void {
		if (typeof id !== "string" && typeof id !== "number") return;
		try { this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n"); } catch {}
	}

	private respondUnsupported(id: unknown): void {
		if (typeof id !== "string" && typeof id !== "number") return;
		const response = { jsonrpc: "2.0", id, error: { code: -32601, message: "Unsupported App Server request" } };
		try { this.child.stdin.write(JSON.stringify(response) + "\n"); } catch {}
	}

	private handleExit(error: Error): void {
		if (this.closed) return;
		this.closed = true;
		this.failPending(error);
		for (const listener of this.exitListeners) listener(error);
	}

	private failPending(error: Error): void {
		for (const entry of this.pending.values()) {
			clearTimeout(entry.timer);
			entry.reject(error);
		}
		this.pending.clear();
	}
}

export async function openCodexAppServer({
	binary,
	spawnProcess = spawn as unknown as SpawnAppServer,
	signal,
}: {
	binary: string;
	spawnProcess?: SpawnAppServer;
	signal?: AbortSignal;
}): Promise<CodexAppServer> {
	if (signal?.aborted) throw new Error("Codex App Server startup was aborted");
	const args = [
		"app-server", "--listen", "stdio://",
		"--config", "mcp_servers={}",
		"--config", "features.shell_tool=true",
		"--config", "web_search=\"disabled\"",
		"--config", "project_doc_max_bytes=0",
		"--config", "features.js_repl=false",
		"--config", "features.memories=false",
		"--config", "features.remote_plugin=false",
		"--config", "features.tool_suggest=false",
		"--config", "features.browser_use=false",
		"--config", "features.apps=false",
		"--config", "features.plugins=false",
		"--config", "features.plugin_sharing=false",
		"--config", "features.daemon_auto_start=false",
		"--config", "features.skill_search=false",
		"--config", "features.skill_mcp_dependency_install=false",
		"--config", "features.codex_apps_mcp_2026_07_28=false",
		"--config", "features.api_key_model_discovery=false",
	];
	const child = spawnProcess(binary, args, {
		cwd: tmpdir(),
		env: externalCliEnv(),
		stdio: "pipe",
		windowsHide: true,
	});
	const app = new JsonRpcAppServer(child);
	const onAbort = () => { void app.close(); };
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		await app.initialize();
		return app;
	} catch (error) {
		await app.close();
		throw error;
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}
}

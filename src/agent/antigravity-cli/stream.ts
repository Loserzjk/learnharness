import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";

import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type JsonObject,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type StreamFunction,
	type ToolCall,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";

import { externalCliEnv } from "../../core/auth-env.ts";
import { addLiveProcess, getLiveProcess, removeLiveProcess, type LiveProcess } from "../claude-code/live-processes.ts";
import { configurationForReuse, conversationForReuse } from "../claude-code/reuse-context.ts";
import { offerWorkerContinuation } from "../worker-request-admission.ts";
import { parseAntigravityCliLine, type AntigravityCliEvent, type AntigravityCliUsage } from "./cli-events.ts";
import { AntigravityCliError } from "./constants.ts";
import { createAntigravityLauncher, AntigravityLaunchError } from "./launch.ts";
import {
	BRIDGE_SERVER_NAME,
	createAntigravityToolBridge,
	toolNameFromMcp,
	type AntigravityToolBridge,
	type PendingAntigravityToolCall,
} from "./tool-bridge.ts";
import { materializeStagedImages, toAntigravityInput, toAntigravityStreamLine, type StagedImage } from "./transcript.ts";

type RunAntigravityOptions = { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal };

type AntigravityChild = ChildProcessWithoutNullStreams | null;
export type RunAntigravityCli = (args: string[], options: RunAntigravityOptions) => AntigravityChild | Promise<AntigravityChild>;

const PRIVATE_FILE_MODE = 0o600;
const AGENT_NAME = "lh-bridge";
const BATCH_SETTLE_MS = 60;
const MAX_BATCH_WAIT_MS = 300;

const ABORT_MESSAGE = "Request was aborted";
const START_FAILED_MESSAGE = "agy CLI failed to start";

type AntigravityArgsInput = {
	model: string;
	settingsJson: string;
};

export function toAntigravityArgs(input: AntigravityArgsInput): string[] {
	return [
		"--agent",
		AGENT_NAME,
		"--model",
		input.model,
		"--input-format",
		"stream-json",
		"--output-format",
		"stream-json",
		"--disable-slash-commands",
		"--print-timeout",
		"0s",
		"--settings",
		input.settingsJson,
	];
}

function toPermissionDir(dirPath: string): string {
	return dirPath.replace(/^[A-Za-z]:/, "").replace(/\\/g, "/").replace(/\/?$/, "/");
}

function buildBridgeAgentMarkdown(systemPrompt: string, hasTools: boolean, hasImages: boolean): string {
	const imageRule = hasImages
		? " EXCEPT `read_file` ONLY for staged image file paths explicitly provided in the message."
		: ".";
	const routingRule = hasTools
		? [
				"HEADLESS BACKEND RULES:",
				"- You are operating strictly as the headless model backend for LearnHarness.",
				`- NEVER call Antigravity built-in tools (ask_question, search_web, run_command, write_to_file, replace_file_content, multi_replace_file_content, list_dir, find_by_name, grep_search, browser_*, invoke_subagent, define_subagent, manage_*, schedule, generate_image)${imageRule}`,
				`- ONLY call the mcp_${BRIDGE_SERVER_NAME}_* tools exposed by the ${BRIDGE_SERVER_NAME} MCP server for all learning, probing, quizzing, explaining, planning, practice, file reading, and research actions.`,
			].join("\n")
		: [
				"HEADLESS BACKEND RULES:",
				"- You are operating strictly as the headless model backend for LearnHarness.",
				`- Answer directly without calling any external or built-in tools${imageRule}`,
			].join("\n");

	return `---
name: ${AGENT_NAME}
description: LearnHarness learning session bridge
mainAgent: true
---
${routingRule}

${systemPrompt}
`;
}

function buildSettingsJson(allowedPermissions: string[], imgDir: string | undefined): string {
	const deny = [
		"command(*)",
		"write_file(*)",
		"read_url(*)",
		"execute_url(*)",
		"download_url(*)",
		...(imgDir ? [] : ["read_file(*)"]),
	];
	const allow = [
		...allowedPermissions,
		...(imgDir ? [`read_file(${toPermissionDir(imgDir)})`] : []),
	];
	return JSON.stringify({
		allowNonWorkspaceAccess: false,
		toolPermission: "request-review",
		permissions: { deny, allow },
	});
}

function createOutput(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

function formatErrorText(rawError: string): string {
	if (/authentication required|not signed in|unauthorized|login/i.test(rawError)) {
		return "Antigravity CLI (agy) is not signed in. Run `agy` in your terminal to authenticate, then retry.";
	}
	return rawError;
}

class AntigravityTurn {
	private readonly output: AssistantMessage;
	private textContentIndex: number | undefined;
	private sawStepUsage = false;
	started = false;
	finished = false;

	constructor(
		private readonly stream: AssistantMessageEventStream,
		model: Model<Api>,
	) {
		this.output = createOutput(model);
	}

	handleEvent(event: AntigravityCliEvent): void {
		if (this.finished) return;

		switch (event.type) {
			case "textDelta":
				this.start();
				this.appendText(event.text);
				if (event.done) {
					this.closeTextBlock();
					if (event.usage) this.addUsage(event.usage);
				}
				return;

			case "agentDone":
				if (event.usage) this.addUsage(event.usage);
				this.closeTextBlock();
				return;

			case "resultSuccess": {
				const currentText = this.currentText();
				if (!currentText && event.response) {
					this.start();
					this.appendText(event.response);
				}
				this.closeTextBlock();
				if (!this.sawStepUsage && event.usage) this.addUsage(event.usage);
				if (!this.currentText() && event.deniedActions && event.deniedActions.length > 0) {
					this.fail(`agy CLI blocked required actions (${event.deniedActions.join(", ")})`, "error");
					return;
				}
				this.finish("stop");
				return;
			}

			case "resultError":
				this.closeTextBlock();
				this.fail(formatErrorText(event.error), "error");
				return;
		}
	}

	admit(calls: ToolCall[]): void {
		if (this.finished) return;
		this.start();
		this.closeTextBlock();
		for (const call of calls) {
			const contentIndex = this.output.content.length;
			this.output.content.push(call);
			this.stream.push({ type: "toolcall_start", contentIndex, partial: this.output });
			this.stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: this.output });
		}
		this.finish("toolUse");
	}

	fail(message: string, reason: "aborted" | "error"): void {
		if (this.finished) return;
		this.finished = true;
		this.output.stopReason = reason;
		this.output.errorMessage = message;
		this.stream.push({ type: "error", reason, error: this.output });
		this.stream.end();
	}

	getMessage(): AssistantMessage {
		return this.output;
	}

	private start(): void {
		if (this.started) return;
		this.started = true;
		this.stream.push({ type: "start", partial: this.output });
	}

	private appendText(delta: string): void {
		if (!delta) return;
		if (this.textContentIndex === undefined) {
			this.textContentIndex = this.output.content.length;
			this.output.content.push({ type: "text", text: "" });
			this.stream.push({ type: "text_start", contentIndex: this.textContentIndex, partial: this.output });
		}
		const block = this.output.content[this.textContentIndex];
		if (block?.type === "text") {
			block.text += delta;
			this.stream.push({ type: "text_delta", contentIndex: this.textContentIndex, delta, partial: this.output });
		}
	}

	private closeTextBlock(): void {
		if (this.textContentIndex === undefined) return;
		const block = this.output.content[this.textContentIndex];
		const index = this.textContentIndex;
		this.textContentIndex = undefined;
		if (block?.type === "text") {
			this.stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: this.output });
		}
	}

	private currentText(): string {
		return this.output.content
			.filter((b): b is { type: "text"; text: string } => b.type === "text")
			.map((b) => b.text)
			.join("");
	}

	private addUsage(usage: AntigravityCliUsage): void {
		this.sawStepUsage = true;
		if (typeof usage.input === "number") this.output.usage.input += usage.input;
		if (typeof usage.output === "number") this.output.usage.output += usage.output;
		if (typeof usage.cacheRead === "number") this.output.usage.cacheRead += usage.cacheRead;
		if (typeof usage.cacheWrite === "number") this.output.usage.cacheWrite += usage.cacheWrite;
		const { input, output, cacheRead, cacheWrite } = this.output.usage;
		this.output.usage.totalTokens = input + output + cacheRead + cacheWrite;
	}

	private finish(reason: "stop" | "length" | "toolUse"): void {
		if (this.finished) return;
		this.finished = true;
		this.output.stopReason = reason;
		this.stream.push({ type: "done", reason, message: this.output });
		this.stream.end();
	}
}

type TurnFiles = { cwd: string; privateDir: string; imgDir?: string; settingsJson: string };

async function createTurnFiles(
	systemPrompt: string,
	mcpConfig: string | null,
	allowedPermissions: string[],
	stagedImages: StagedImage[],
): Promise<{ files: TurnFiles; imagePaths: Map<string, string> }> {
	const cwd = await mkdtemp(join(tmpdir(), "antigravity-cli-cwd-"));
	let privateDir: string | undefined;
	try {
		privateDir = await mkdtemp(join(tmpdir(), "antigravity-cli-private-"));
		const agentsDir = join(cwd, ".agents", "agents");
		await mkdir(agentsDir, { recursive: true });
		await writeFile(
			join(agentsDir, `${AGENT_NAME}.md`),
			buildBridgeAgentMarkdown(systemPrompt, mcpConfig !== null, stagedImages.length > 0),
			{ mode: PRIVATE_FILE_MODE },
		);
		if (mcpConfig !== null) {
			await writeFile(join(cwd, ".agents", "mcp_config.json"), mcpConfig, { mode: PRIVATE_FILE_MODE });
		}
		const imagePaths = new Map<string, string>();
		let imgDir: string | undefined;
		if (stagedImages.length > 0) {
			imgDir = join(privateDir, "imgs");
			await mkdir(imgDir, { recursive: true });
			for (let i = 0; i < stagedImages.length; i++) {
				const item = stagedImages[i]!;
				const filePath = join(imgDir, `img-${i}.${item.extension}`);
				await writeFile(filePath, item.data, { mode: PRIVATE_FILE_MODE });
				imagePaths.set(item.placeholder, filePath);
			}
		}
		const settingsJson = buildSettingsJson(allowedPermissions, imgDir);
		return { files: { cwd, privateDir, imgDir, settingsJson }, imagePaths };
	} catch (error) {
		await Promise.all([
			rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }).catch(() => {}),
			...(privateDir ? [rm(privateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }).catch(() => {})] : []),
		]);
		throw error;
	}
}

async function removeTurnResources(bridge: AntigravityToolBridge | null, files: TurnFiles): Promise<void> {
	await Promise.all([
		...(bridge ? [bridge.close()] : []),
		rm(files.cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }).catch(() => {}),
		rm(files.privateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }).catch(() => {}),
	]);
}

type StdoutToolIntent = {
	stepIndex: number;
	name: string;
	parameters: JsonObject;
};

class AntigravityProcess implements LiveProcess {
	toolCallIds: string[] = [];
	private stderr = "";
	private closed = false;
	private stopping = false;
	private killTimer: NodeJS.Timeout | undefined;
	private settleTimer: NodeJS.Timeout | undefined;
	private batchStartMs = 0;
	private signal: AbortSignal | undefined;
	private workerOwner: AbortSignal | undefined;
	private stdoutIntents: StdoutToolIntent[] = [];
	private admitted: PendingAntigravityToolCall[] = [];
	private readonly cancelledIds = new Set<string>();
	private pendingError: string | undefined;

	constructor(
		private readonly child: ChildProcessWithoutNullStreams,
		private readonly bridge: AntigravityToolBridge | null,
		private readonly files: TurnFiles,
		private turn: AntigravityTurn,
		readonly owner: symbol,
		readonly sessionId: string | undefined,
		private readonly configuration: unknown,
		private conversation: unknown[],
		private readonly harnessToolNames: ReadonlySet<string>,
	) {}

	start(stdinLine: string, signal: AbortSignal | undefined): void {
		this.child.once("close", (code: number | null) => this.handleClose(`agy CLI exited with code ${code}`));
		this.child.once("error", (error) => {
			console.error("agy CLI process failed:", error);
			this.turn.fail(START_FAILED_MESSAGE, "error");
			this.handleClose(START_FAILED_MESSAGE);
		});
		this.child.stderr.setEncoding("utf8");
		this.child.stderr.on("data", (chunk: string) => {
			this.stderr = (this.stderr + chunk).slice(-65_536);
		});
		this.child.stdin.on("error", (error) => console.error("agy CLI stdin closed early:", error));
		createInterface({ input: this.child.stdout }).on("line", (line) => {
			try {
				this.handleLine(line);
			} catch {
				this.fail("agy CLI emitted malformed stream output");
			}
		});
		this.setSignal(signal);
		if (!this.stopping) this.child.stdin.write(`${stdinLine}\n`);
	}

	canContinue(owner: symbol, sessionId: string | undefined, configuration: unknown, messages: Message[], results: ToolResultMessage[]): boolean {
		const conversation = conversationForReuse(messages);
		return !this.stopping && owner === this.owner && !!sessionId && sessionId === this.sessionId
			&& isDeepStrictEqual(configuration, this.configuration)
			&& isDeepStrictEqual(conversation.slice(0, this.conversation.length), this.conversation)
			&& conversation.length === this.conversation.length + this.admitted.length
			&& results.length === this.admitted.length
			&& new Set(results.map((result) => result.toolCallId)).size === results.length
			&& this.admitted.every((call) => results.some((result) => result.toolCallId === call.id && result.toolName === call.name));
	}

	continueTurn(turn: AntigravityTurn, messages: Message[], results: ToolResultMessage[], signal: AbortSignal | undefined): void {
		removeLiveProcess(this);
		const admitted = this.admitted;
		this.admitted = [];
		this.conversation = structuredClone(conversationForReuse(messages));
		this.turn = turn;
		this.workerOwner = undefined;
		this.setSignal(signal);
		if (this.stopping || !this.bridge) return;
		for (const call of admitted) {
			const result = results.find((candidate) => candidate.toolCallId === call.id)!;
			this.bridge.resolveToolCall(call, result);
		}
		this.scheduleAdmissionCheck();
	}

	kill(): void {
		this.pendingError = undefined;
		this.workerOwner = undefined;
		this.setSignal(undefined);
		this.stopChild();
	}

	private stopChild(): void {
		removeLiveProcess(this);
		clearTimeout(this.settleTimer);
		this.settleTimer = undefined;
		if (this.stopping || this.closed) return;
		this.stopping = true;
		try { this.child.stdin.end(); } catch {}
		this.child.kill();
		this.killTimer = setTimeout(() => {
			try { this.child.kill("SIGKILL"); } catch {}
		}, 1000);
		this.killTimer.unref();
	}

	fail(message: string): void {
		if (this.stopping || this.closed) return;
		if (this.sessionId && this.turn.finished && this.toolCallIds.length > 0) this.pendingError = message;
		this.turn.fail(message, "error");
		if (this.pendingError) {
			this.stopChild();
			addLiveProcess(this);
		} else {
			this.kill();
		}
	}

	consumeFailure(owner: symbol, turn: AntigravityTurn): boolean {
		if (owner !== this.owner || !this.pendingError) return false;
		const message = this.pendingError;
		this.pendingError = undefined;
		this.kill();
		turn.fail(message, "error");
		return true;
	}

	cancelCall(call: PendingAntigravityToolCall): void {
		this.cancelledIds.add(call.id);
	}

	scheduleAdmissionCheck(): void {
		if (this.stopping || this.turn.finished || !this.bridge) return;
		const pending = this.bridge.getPendingToolCalls().filter((call) => !this.cancelledIds.has(call.id));
		if (pending.length === 0) return;

		if (this.batchStartMs === 0) this.batchStartMs = Date.now();
		const elapsed = Date.now() - this.batchStartMs;
		const delay = elapsed >= MAX_BATCH_WAIT_MS ? 0 : Math.min(BATCH_SETTLE_MS, MAX_BATCH_WAIT_MS - elapsed);

		clearTimeout(this.settleTimer);
		this.settleTimer = setTimeout(() => {
			this.settleTimer = undefined;
			this.flushAdmissions();
		}, delay);
		this.settleTimer.unref();
	}

	flushAdmissions(): void {
		if (this.stopping || this.turn.finished || !this.bridge) return;
		const pending = this.bridge.getPendingToolCalls().filter((call) => !this.cancelledIds.has(call.id));
		if (pending.length === 0) {
			this.batchStartMs = 0;
			return;
		}

		// Match every pending MCP request against stdout toolActive events when already emitted;
		// if stdout hasn't flushed a matching toolActive yet, allow a short wait up to MAX_BATCH_WAIT_MS.
		const matchedIntents: StdoutToolIntent[] = [];
		const unmatchedCalls: PendingAntigravityToolCall[] = [];
		const usedIntents = new Set<StdoutToolIntent>();

		for (const call of pending) {
			const match = this.stdoutIntents.find((intent) => {
				if (usedIntents.has(intent)) return false;
				if (intent.name !== call.name) return false;
				if (call.stepIndex !== undefined && intent.stepIndex !== call.stepIndex) return false;
				return isDeepStrictEqual(intent.parameters, call.arguments);
			});
			if (match) {
				usedIntents.add(match);
				matchedIntents.push(match);
			} else {
				unmatchedCalls.push(call);
			}
		}

		if (unmatchedCalls.length > 0 && Date.now() - this.batchStartMs < MAX_BATCH_WAIT_MS) {
			this.scheduleAdmissionCheck();
			return;
		}

		if (unmatchedCalls.length > 0) {
			this.fail("agy CLI compatibility error: MCP call did not match streamed tool intent");
			return;
		}

		this.batchStartMs = 0;
		this.stdoutIntents = this.stdoutIntents.filter((intent) => !usedIntents.has(intent));
		const calls: ToolCall[] = pending.map((call) => ({
			type: "toolCall",
			id: call.id,
			name: call.name,
			arguments: call.arguments,
		}));
		this.admitted = pending;
		this.toolCallIds = pending.map((call) => call.id);
		this.turn.admit(calls);
		this.conversation.push(...structuredClone(conversationForReuse([this.turn.getMessage()])));
		if (this.sessionId) {
			addLiveProcess(this);
			const parkedTurn = this.turn;
			const request = this.signal;
			offerWorkerContinuation(request, {
				message: parkedTurn.getMessage(),
				handoff: (owner) => {
					if (this.turn !== parkedTurn || this.signal !== request || (!this.pendingError && (this.stopping || this.closed))) return;
					this.workerOwner = owner;
					this.setSignal(owner);
					return () => {
						if (this.turn === parkedTurn && this.workerOwner === owner) this.kill();
					};
				},
			});
		} else {
			this.kill();
		}
	}

	private readonly abort = () => {
		this.turn.fail(ABORT_MESSAGE, "aborted");
		this.kill();
	};

	private setSignal(signal: AbortSignal | undefined): void {
		this.signal?.removeEventListener("abort", this.abort);
		this.signal = signal;
		signal?.addEventListener("abort", this.abort, { once: true });
		if (signal?.aborted) this.abort();
	}

	private handleLine(line: string): void {
		if (this.stopping || !line.trim()) return;
		const event = parseAntigravityCliLine(line);
		if (!event) return;

		if (event.type === "init") return;

		if (event.type === "toolActive") {
			if (event.toolName === "read_file" && this.files.imgDir) return;
			const mappedName = toolNameFromMcp(event.toolName);
			if (event.toolName.startsWith(`mcp_${BRIDGE_SERVER_NAME}_`) && this.harnessToolNames.has(mappedName)) {
				this.stdoutIntents.push({
					stepIndex: event.stepIndex,
					name: mappedName,
					parameters: (event.parameters ?? {}) as JsonObject,
				});
				this.scheduleAdmissionCheck();
			}
			return;
		}

		if (event.type === "toolDone" || event.type === "toolError") return;

		if (this.turn.finished) {
			// If agy moved past an unanswered parked MCP wait, fail continuation cleanly.
			if (event.type === "textDelta" || event.type === "resultSuccess" || event.type === "resultError") {
				this.fail("agy CLI moved on while harness tool calls were waiting for results");
			}
			return;
		}

		this.turn.handleEvent(event);
		if (this.turn.finished) this.kill();
	}

	private handleClose(message: string): void {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.killTimer);
		clearTimeout(this.settleTimer);
		removeLiveProcess(this);
		if (this.pendingError) addLiveProcess(this);
		if (!this.pendingError || !this.workerOwner) this.setSignal(undefined);
		if (this.stderr.trim()) console.error("agy CLI stderr:", this.stderr.trim());
		this.turn.fail(message, "error");
		removeTurnResources(this.bridge, this.files).catch((error: unknown) => {
			console.error("agy CLI cleanup failed:", error);
		});
	}
}

function continueLiveProcess(
	turn: AntigravityTurn,
	owner: symbol,
	sessionId: string | undefined,
	configuration: unknown,
	messages: Message[],
	signal: AbortSignal | undefined,
): boolean {
	const assistantIndex = messages.findLastIndex((message) => message.role === "assistant");
	const assistant = messages[assistantIndex];
	if (assistant?.role !== "assistant") return false;
	const ids = assistant.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []));
	const proc = getLiveProcess(ids, owner, sessionId);
	if (!(proc instanceof AntigravityProcess)) return false;
	if (proc.consumeFailure(owner, turn)) return true;
	const trailing = messages.slice(assistantIndex + 1);
	const results = trailing.filter((message) => message.role === "toolResult");
	if (trailing.length !== results.length || !proc.canContinue(owner, sessionId, configuration, messages, results)) {
		proc.kill();
		return false;
	}
	proc.continueTurn(turn, messages, results, signal);
	return true;
}

async function startProcess(
	runCli: RunAntigravityCli,
	turn: AntigravityTurn,
	model: Model<Api>,
	context: TranscriptContext,
	options: SimpleStreamOptions | undefined,
	owner: symbol,
	configuration: unknown,
	env: NodeJS.ProcessEnv,
): Promise<void> {
	if (options?.signal?.aborted) {
		turn.fail(ABORT_MESSAGE, "aborted");
		return;
	}
	const input = toAntigravityInput(context.messages);
	const harnessToolNames = new Set(input.tools.map((tool) => tool.name));
	let cliProcess: AntigravityProcess | undefined;

	const bridge = input.tools.length > 0
		? await createAntigravityToolBridge(input.tools, {
				onCall: () => cliProcess?.scheduleAdmissionCheck(),
				onError: (error) => cliProcess?.fail(error.message),
				onCancel: (call) => cliProcess?.cancelCall(call),
			})
		: null;

	let created: { files: TurnFiles; imagePaths: Map<string, string> };
	try {
		created = await createTurnFiles(
			input.systemPrompt,
			bridge ? bridge.mcpConfig : null,
			bridge ? bridge.allowedPermissions : [],
			input.stagedImages,
		);
	} catch (error) {
		if (bridge) await bridge.close();
		throw error;
	}
	const { files, imagePaths } = created;

	if (options?.signal?.aborted) {
		turn.fail(ABORT_MESSAGE, "aborted");
		await removeTurnResources(bridge, files);
		return;
	}

	let child: ChildProcessWithoutNullStreams | null;
	try {
		const args = toAntigravityArgs({
			model: model.id,
			settingsJson: files.settingsJson,
		});
		child = await runCli(args, { cwd: files.cwd, env, signal: options?.signal });
	} catch (error) {
		await removeTurnResources(bridge, files);
		throw error;
	}

	if (!child) {
		turn.fail(AntigravityCliError.CliNotFound, "error");
		await removeTurnResources(bridge, files);
		return;
	}

	const userText = materializeStagedImages(input.userText, imagePaths);
	cliProcess = new AntigravityProcess(
		child,
		bridge,
		files,
		turn,
		owner,
		options?.sessionId,
		configuration,
		structuredClone(conversationForReuse(context.messages)),
		harnessToolNames,
	);
	cliProcess.start(toAntigravityStreamLine(userText), options?.signal);
}

export function createAntigravityCliStreamFunction(runCli: RunAntigravityCli): StreamFunction<Api, SimpleStreamOptions> {
	const owner = Symbol("antigravity-cli stream owner");
	return (model, context, options) => {
		const stream = createAssistantMessageEventStream();
		const turn = new AntigravityTurn(stream, model);
		const env = externalCliEnv();
		const configuration = { request: configurationForReuse(model, context, model.id), env };
		if (continueLiveProcess(turn, owner, options?.sessionId, configuration, context.messages, options?.signal)) {
			return stream;
		}
		startProcess(runCli, turn, model, context, options, owner, configuration, env).catch((error: unknown) => {
			console.error("agy CLI turn failed:", error);
			turn.fail(
				options?.signal?.aborted
					? ABORT_MESSAGE
					: error instanceof AntigravityLaunchError
						? error.message
						: START_FAILED_MESSAGE,
				options?.signal?.aborted ? "aborted" : "error",
			);
		});
		return stream;
	};
}

export const streamAntigravityCli = createAntigravityCliStreamFunction(createAntigravityLauncher());

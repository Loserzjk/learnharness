import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import type { ImageContent, JsonObject, TextContent, Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	CallToolRequestSchema,
	ErrorCode,
	ListToolsRequestSchema,
	McpError,
	type CallToolResult,
	type Tool as McpTool,
} from "@modelcontextprotocol/sdk/types.js";

export const BRIDGE_SERVER_NAME = "learnharness";

const MCP_TOOL_PREFIX = `mcp_${BRIDGE_SERVER_NAME}_`;
const LOOPBACK_HOST = "127.0.0.1";
const TOKEN_BYTES = 32;
const MCP_TIMEOUT_SECONDS = 1800;

export type PendingAntigravityToolCall = {
	id: string;
	name: string;
	arguments: JsonObject;
	stepIndex?: number;
};

type BridgeCallbacks = {
	onCall(): void;
	onError(error: Error): void;
	onCancel?(call: PendingAntigravityToolCall): void;
};

export type AntigravityToolBridge = {
	mcpConfig: string;
	allowedPermissions: string[];
	waitForToolCalls(count: number): Promise<PendingAntigravityToolCall[]>;
	resolveToolCall(call: PendingAntigravityToolCall, result: ToolResultMessage): void;
	getPendingToolCalls(): PendingAntigravityToolCall[];
	close(): Promise<void>;
};

type ToolCallWaiter = {
	count: number;
	resolve: (calls: PendingAntigravityToolCall[]) => void;
	reject: (error: Error) => void;
};

export function toolNameFromMcp(name: string): string {
	return name.startsWith(MCP_TOOL_PREFIX) ? name.slice(MCP_TOOL_PREFIX.length) : name;
}

function parseStepIndex(meta: Record<string, unknown> | undefined): number | undefined {
	const token = meta?.progressToken;
	if (typeof token !== "string") return undefined;
	const match = /:(\d+)$/.exec(token);
	if (!match) return undefined;
	const index = Number(match[1]);
	return Number.isSafeInteger(index) ? index : undefined;
}

function toMcpContent(block: TextContent | ImageContent): CallToolResult["content"][number] {
	switch (block.type) {
		case "text":
			return { type: "text", text: block.text };

		case "image":
			return { type: "image", data: block.data, mimeType: block.mimeType };
	}
}

function toCallToolResult(result: ToolResultMessage): CallToolResult {
	return { content: result.content.map(toMcpContent), isError: result.isError };
}

function toMcpTool(tool: Tool): McpTool {
	return { name: tool.name, description: tool.description, inputSchema: tool.parameters as McpTool["inputSchema"] };
}

class ToolCallQueue {
	private readonly results = new Map<PendingAntigravityToolCall, (result: CallToolResult) => void>();
	private waiters: ToolCallWaiter[] = [];

	add(call: PendingAntigravityToolCall, signal: AbortSignal, onCancel?: (call: PendingAntigravityToolCall) => void): Promise<CallToolResult> {
		const result = new Promise<CallToolResult>((resolve) => {
			const cancel = () => {
				const settle = this.results.get(call);
				if (!settle) return;
				settle({ content: [{ type: "text", text: "MCP request cancelled" }], isError: true });
				onCancel?.(call);
			};
			this.results.set(call, (value) => {
				this.results.delete(call);
				signal.removeEventListener("abort", cancel);
				resolve(value);
			});
			signal.addEventListener("abort", cancel, { once: true });
			if (signal.aborted) cancel();
		});

		this.wakeWaiters();
		return result;
	}

	waitFor(count: number): Promise<PendingAntigravityToolCall[]> {
		return new Promise((resolve, reject) => {
			this.waiters.push({ count, resolve, reject });
			this.wakeWaiters();
		});
	}

	resolve(call: PendingAntigravityToolCall, result: ToolResultMessage): void {
		this.results.get(call)?.(toCallToolResult(result));
	}

	list(): PendingAntigravityToolCall[] {
		return [...this.results.keys()];
	}

	clear(): void {
		for (const settle of this.results.values()) {
			settle({ content: [{ type: "text", text: "MCP bridge closed" }], isError: true });
		}
		for (const waiter of this.waiters) waiter.reject(new Error("antigravity-cli tool bridge closed"));
		this.waiters = [];
	}

	private wakeWaiters(): void {
		const calls = this.list();
		const ready = this.waiters.filter((waiter) => calls.length >= waiter.count);
		this.waiters = this.waiters.filter((waiter) => calls.length < waiter.count);
		for (const waiter of ready) waiter.resolve(calls);
	}
}

function createMcpServer(tools: Tool[], queue: ToolCallQueue, callbacks?: BridgeCallbacks): Server {
	const server = new Server({ name: BRIDGE_SERVER_NAME, version: "1.0.0" }, { capabilities: { tools: {} } });

	server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: tools.map(toMcpTool) }));

	server.setRequestHandler(CallToolRequestSchema, (request, extra) => {
		if (!tools.some((tool) => tool.name === request.params.name)) {
			const error = new McpError(ErrorCode.InvalidParams, "agy CLI requested an undeclared harness tool");
			callbacks?.onError(error);
			throw error;
		}
		const stepIndex = parseStepIndex(request.params._meta as Record<string, unknown> | undefined);
		const id = `agy_${randomUUID()}`;
		const result = queue.add(
			{ id, name: request.params.name, arguments: (request.params.arguments ?? {}) as JsonObject, stepIndex },
			extra.signal,
			callbacks?.onCancel,
		);
		callbacks?.onCall();
		return result;
	});

	return server;
}

function isAuthorized(header: string | undefined, expected: Buffer): boolean {
	if (header === undefined) return false;
	const actual = Buffer.from(header);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function createHttpServer(transport: StreamableHTTPServerTransport, authorization: string): http.Server {
	const expected = Buffer.from(authorization);
	return http.createServer((req, res) => {
		if (!isAuthorized(req.headers.authorization, expected)) {
			res.writeHead(401).end();
			return;
		}
		transport.handleRequest(req, res).catch((error: unknown) => {
			console.error("antigravity-cli tool bridge request failed", error);
			if (!res.headersSent) res.writeHead(500);
			res.end();
		});
	});
}

function listen(server: http.Server): Promise<AddressInfo> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, LOOPBACK_HOST, () => resolve(server.address() as AddressInfo));
	});
}

function closeHttpServer(server: http.Server): Promise<void> {
	server.closeAllConnections();
	return new Promise((resolve, reject) => {
		server.close((error) => (error ? reject(error) : resolve()));
	});
}

function toMcpConfig(port: number, authorization: string, tools: Tool[]): string {
	const toolConfig = Object.fromEntries(tools.map((tool) => [tool.name, { eager: true }]));
	return JSON.stringify(
		{
			mcpServers: {
				[BRIDGE_SERVER_NAME]: {
					serverUrl: `http://${LOOPBACK_HOST}:${port}/mcp`,
					headers: { Authorization: authorization },
					timeoutSeconds: MCP_TIMEOUT_SECONDS,
					tools: toolConfig,
				},
			},
		},
		null,
		2,
	);
}

export async function createAntigravityToolBridge(tools: Tool[], callbacks?: BridgeCallbacks): Promise<AntigravityToolBridge> {
	const authorization = `Bearer ${randomBytes(TOKEN_BYTES).toString("hex")}`;
	const queue = new ToolCallQueue();
	const mcpServer = createMcpServer(tools, queue, callbacks);
	const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
	await mcpServer.connect(transport);

	const httpServer = createHttpServer(transport, authorization);
	let port: number;
	try {
		({ port } = await listen(httpServer));
	} catch (error) {
		await mcpServer.close();
		throw error;
	}

	return {
		mcpConfig: toMcpConfig(port, authorization, tools),
		allowedPermissions: tools.map((tool) => `mcp(${BRIDGE_SERVER_NAME}/${tool.name})`),
		waitForToolCalls: (count) => queue.waitFor(count),
		resolveToolCall: (call, result) => queue.resolve(call, result),
		getPendingToolCalls: () => queue.list(),
		close: async () => {
			queue.clear();
			await mcpServer.close();
			await closeHttpServer(httpServer);
		},
	};
}

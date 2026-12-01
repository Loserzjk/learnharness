import type { CodexAppServer } from "./app-server.ts";

type JsonObject = Record<string, unknown>;

export type DisabledCodexMcpConfiguration = {
	serverNames: string[];
	disabledServers: Record<string, { enabled: false }>;
};

function isObject(value: unknown): value is JsonObject {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Read only the user's MCP server names, then build a per-thread disable map.
 * Configuration values are never returned to the caller or copied into the
 * app-server request. */
export async function readDisabledCodexMcpConfiguration(app: CodexAppServer): Promise<DisabledCodexMcpConfiguration> {
	const response = await app.request<{ config?: { mcp_servers?: unknown } }>("config/read", { includeLayers: false });
	const configured = response?.config?.mcp_servers;
	if (!isObject(configured)) throw new Error("Could not verify Codex CLI MCP configuration.");
	const serverNames = Object.keys(configured);
	return {
		serverNames,
		disabledServers: Object.fromEntries(serverNames.map((name) => [name, { enabled: false as const }])),
	};
}

/** Verify each explicitly configured MCP server is disabled for this thread.
 * Codex-native/plugin tools outside the user's mcp_servers configuration are
 * deliberately not treated as user MCP servers. */
export async function verifyConfiguredCodexMcpDisabled(
	app: CodexAppServer,
	threadId: string,
	configuredNames: readonly string[],
): Promise<void> {
	const expected = new Set(configuredNames);
	const verified = new Set<string>();
	const seenCursors = new Set<string>();
	let cursor: string | undefined;
	for (let page = 0; ; page++) {
		if (page >= 100) throw new Error("Could not verify that configured Codex MCP servers are disabled.");
		const status = await app.request<{ data?: unknown; nextCursor?: unknown }>("mcpServerStatus/list", {
			threadId,
			detail: "full",
			...(cursor ? { cursor } : {}),
		});
		if (!Array.isArray(status?.data)) throw new Error("Could not verify that configured Codex MCP servers are disabled.");
		for (const server of status.data) {
			if (!isObject(server) || typeof server.name !== "string" || !server.name || !isObject(server.tools)) {
				throw new Error("Could not classify Codex MCP server status.");
			}
			if (verified.has(server.name)) throw new Error("Configured Codex MCP servers could not be disabled for the learning request.");
			if (expected.has(server.name)) {
				if (server.runtimeStatus !== "disabled" || Object.keys(server.tools).length !== 0 || server.pluginId != null) {
					throw new Error("Configured Codex MCP servers could not be disabled for the learning request.");
				}
				verified.add(server.name);
				continue;
			}
			// Codex-native/plugin MCP rows are outside the user's mcp_servers
			// configuration. The app-server's non-empty pluginId is the
			// authoritative marker that lets the approved native tool surface pass.
			if (typeof server.pluginId !== "string" || !server.pluginId.trim()) {
				throw new Error("Unexpected or unclassified Codex MCP server status.");
			}
		}
		if (status.nextCursor === null) break;
		if (typeof status.nextCursor !== "string" || !status.nextCursor || seenCursors.has(status.nextCursor)) {
			throw new Error("Could not verify that configured Codex MCP servers are disabled.");
		}
		seenCursors.add(status.nextCursor);
		cursor = status.nextCursor;
	}
	if (verified.size !== expected.size) throw new Error("Could not verify that all configured Codex MCP servers are disabled.");
}

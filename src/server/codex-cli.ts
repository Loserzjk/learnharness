import { inspectCodexInstallation, readCodexVersion, type ReadCodexVersion } from "../agent/codex-cli/installation.ts";
import { getCodexBinary } from "../agent/codex-cli/binary.ts";
import { openCodexAppServer, type CodexAppModel, type CodexAppServer } from "../agent/codex-cli/app-server.ts";
import { setCodexModels } from "../agent/codex-cli/provider.ts";
import type { CodexInstallationStatus } from "../core/contracts/codex-cli.ts";
import { initAuthEnv } from "./keys.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";
import { codexCliEnabled } from "./codex-cli-config.ts";

type RuntimeProbeResult = { status: CodexInstallationStatus; models: CodexAppModel[] };
type CodexRuntimeDeps = {
	findBinary: () => string | null;
	readVersion: ReadCodexVersion;
	openAppServer: (binary: string) => Promise<CodexAppServer>;
};

const defaultRuntimeDeps: CodexRuntimeDeps = {
	findBinary: getCodexBinary,
	readVersion: readCodexVersion,
	openAppServer: (binary) => openCodexAppServer({ binary }),
};
const MINIMUM_CODEX_VERSION = "0.171.0";

function probeFailureMessage(error: unknown): string {
	const message = error instanceof Error ? error.message.toLowerCase() : "";
	if (message.includes("timed out") || message.includes("timeout")) {
		return "Codex App Server did not respond in time. Check the CLI installation and try again.";
	}
	if (message.includes("start")) {
		return "Codex App Server could not start. Check executable discovery and the CLI installation.";
	}
	if (message.includes("mcp") || message.includes("tool isolation") || message.includes("external tools")) {
		return "Codex CLI tool isolation could not be verified for LearnHarness.";
	}
	return "Codex App Server protocol capabilities could not be verified. Check the CLI version and native login.";
}

/** One local-only check for installation, required protocol behavior, and
 * the existing Codex account. It never reads or writes LearnHarness keys. */
export async function inspectCodexRuntime(deps: CodexRuntimeDeps = defaultRuntimeDeps): Promise<RuntimeProbeResult> {
	const binary = deps.findBinary();
	const install = await inspectCodexInstallation(() => binary, deps.readVersion);
	if (!binary || install.state === "not-found") return { status: { ...install, state: "not-found", version: null }, models: [] };

	let app: CodexAppServer | undefined;
	try {
		app = await deps.openAppServer(binary);
		const compatibility = await app.probeCompatibility();
		if (!compatibility.toolIsolation || compatibility.isolationEvidence !== "effective-tool-surface") {
			return { status: { ...install, state: "protocol-incompatible", message: "Codex App Server tool isolation could not be verified." }, models: [] };
		}
		if (!await app.isSignedIn()) return { status: { ...install, state: "not-signed-in" }, models: [] };
		return {
			status: { ...install, state: "available", protocolVersion: compatibility.serverUserAgent },
			models: compatibility.models,
		};
	} catch (error) {
		return {
			status: { ...install, state: "protocol-incompatible", message: probeFailureMessage(error) },
			models: [],
		};
	} finally {
		await app?.close();
	}
}

/** Recheck catalog state on the server. An unavailable, unsigned-in, or
 * incompatible CLI always clears previously discovered models. */
async function inspectAndPublishCodexModels(
	inspect: (deps?: CodexRuntimeDeps) => Promise<RuntimeProbeResult> = inspectCodexRuntime,
): Promise<RuntimeProbeResult> {
	if (!codexCliEnabled()) {
		setCodexModels([]);
		return { status: { state: "disabled", version: null, minimumVersion: MINIMUM_CODEX_VERSION }, models: [] };
	}
	initAuthEnv();
	const { status, models } = await inspect();
	setCodexModels(status.state === "available" ? models : []);
	return { status, models: status.state === "available" ? models : [] };
}

export async function refreshCodexModels(inspect?: (deps?: CodexRuntimeDeps) => Promise<RuntimeProbeResult>): Promise<void> {
	await inspectAndPublishCodexModels(inspect);
}

export async function codexCliInstallationStatus(
	inspect?: (deps?: CodexRuntimeDeps) => Promise<RuntimeProbeResult>,
): Promise<CodexInstallationStatus> {
	return (await inspectAndPublishCodexModels(inspect)).status;
}

/** Same-origin browser intent, not user authentication. No CORS grants. */
export async function codexCliInstallationResponse(
	request: Request,
	inspect = codexCliInstallationStatus,
	enabled = codexCliEnabled,
): Promise<Response> {
	const origin = subscriptionRequestOrigin(request);
	const supplied = request.headers.get("origin");
	const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
	if (request.method !== "GET" || !origin
		|| request.headers.get("x-learnharness-codex-cli") !== "1"
		|| request.headers.get("sec-fetch-site") === "cross-site"
		|| (supplied !== null && supplied !== origin)) {
		return Response.json({ error: "Codex CLI checks require a same-origin LearnHarness request." }, { status: 403, headers });
	}
	if (!enabled()) return Response.json({ error: "Codex CLI is disabled." }, { status: 403, headers });
	return Response.json(await inspect(), { headers });
}

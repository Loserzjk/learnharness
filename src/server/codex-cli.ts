import { inspectCodexInstallation, readCodexVersion, type ReadCodexVersion } from "../agent/codex-cli/installation.ts";
import { getCodexBinary } from "../agent/codex-cli/binary.ts";
import { openCodexAppServer, type CodexAppModel, type CodexAppServer } from "../agent/codex-cli/app-server.ts";
import { setCodexModels } from "../agent/codex-cli/provider.ts";
import type { CodexCliRuntimeStatus, CodexInstallationStatus } from "../core/contracts/codex-cli.ts";
import { initAuthEnv } from "./keys.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";
import { codexCliEnabled } from "./codex-cli-config.ts";
import type { CodexRequestHandle, CodexRequestOutcome } from "../agent/codex-cli/connectivity.ts";
import { configureCodexRequestLifecycle } from "../agent/codex-cli/connectivity.ts";

type RuntimeProbeResult = { status: CodexInstallationStatus; models: CodexAppModel[] };
type CodexRuntimeDeps = {
	findBinary: () => string | null;
	readVersion: ReadCodexVersion;
	openAppServer: (binary: string, signal?: AbortSignal) => Promise<CodexAppServer>;
};

const defaultRuntimeDeps: CodexRuntimeDeps = {
	findBinary: getCodexBinary,
	readVersion: readCodexVersion,
	openAppServer: (binary, signal) => openCodexAppServer({ binary, signal }),
};
const MINIMUM_CODEX_VERSION = "0.171.0";
const STATUS_KEY = Symbol.for("lh.codex-cli-runtime-status");
type CodexStatusSession = {
	status: CodexCliRuntimeStatus;
	probeRequired: boolean;
	cycle: number;
	probePromise?: Promise<CodexCliRuntimeStatus>;
	probeAbort?: AbortController;
};
const statusGlobal = globalThis as typeof globalThis & { [STATUS_KEY]?: CodexStatusSession };

function initialCodexStatus(): CodexCliRuntimeStatus {
	return {
		state: "version-unchecked",
		version: null,
		minimumVersion: MINIMUM_CODEX_VERSION,
		providerConnectivity: "unverified",
		lastRequestError: null,
		checking: false,
	};
}

function statusSession(): CodexStatusSession {
	return statusGlobal[STATUS_KEY] ??= { status: initialCodexStatus(), probeRequired: true, cycle: 0 };
}

export type CodexStatusProbe = (signal?: AbortSignal) => Promise<RuntimeProbeResult>;

/** A testable session seam for the status route. Checks probe only the local
 * app-server and catalog; provider connectivity is updated by real stream
 * evidence at the shared Codex stream boundary. */
export function createCodexCliStatusSession(
	publishModels: (models: CodexAppModel[]) => void = setCodexModels,
	session: CodexStatusSession = { status: initialCodexStatus(), probeRequired: true, cycle: 0 },
) {

	const clearDisabled = (): CodexCliRuntimeStatus => {
		session.cycle++;
		session.probeRequired = true;
		session.probeAbort?.abort();
		session.probeAbort = undefined;
		session.probePromise = undefined;
		publishModels([]);
		session.status = { ...initialCodexStatus(), state: "disabled" };
		return { ...session.status };
	};

	const beginRequest = (): CodexRequestHandle => {
		const observedCycle = session.cycle;
		let observedEvidence = false;
		let finished = false;
		session.status = { ...session.status, lastRequestError: null };
		return {
			cycle: observedCycle,
			evidence: () => {
				if (finished || observedEvidence || observedCycle !== session.cycle) return;
				observedEvidence = true;
				if (session.status.state === "available") session.status = { ...session.status, providerConnectivity: "verified" };
			},
			finish: (outcome: CodexRequestOutcome, detail?: unknown) => {
				if (finished) return;
				finished = true;
				if (observedCycle !== session.cycle) return;
				if (outcome === "success") {
					session.status = { ...session.status, lastRequestError: null };
					return;
				}
				if (observedEvidence) {
					session.status = { ...session.status, providerConnectivity: session.status.state === "available" ? "verified" : "unverified", lastRequestError: null };
					return;
				}
				const error = outcome === "cancelled" ? "Request cancelled" : sanitizeCodexRequestError(detail);
				session.status = { ...session.status, lastRequestError: error };
			},
		};
	};

	const probe = (inspect: CodexStatusProbe): Promise<CodexCliRuntimeStatus> => {
		const probeCycle = ++session.cycle;
		session.probeAbort?.abort();
		const probeAbort = new AbortController();
		session.probeAbort = probeAbort;
		session.status = { ...session.status, providerConnectivity: "unverified", lastRequestError: null, checking: true };
		const pending = (async () => {
			let result: RuntimeProbeResult;
			try {
				initAuthEnv();
				result = await inspect(probeAbort.signal);
			} catch {
				result = {
					status: { state: "protocol-incompatible", version: null, minimumVersion: MINIMUM_CODEX_VERSION, message: "Codex App Server check failed. Check the CLI installation and try again." },
					models: [],
				};
			}
			if (probeCycle === session.cycle) {
				const requestError = session.status.lastRequestError;
				const connectivity = result.status.state === "available" ? session.status.providerConnectivity : "unverified";
				publishModels(result.status.state === "available" ? result.models : []);
				session.status = {
					...result.status,
					providerConnectivity: connectivity,
					lastRequestError: requestError,
					checking: false,
				};
			}
			return { ...session.status };
		})();
		session.probePromise = pending;
		const clearProbe = () => {
			if (session.probePromise === pending) session.probePromise = undefined;
			if (session.probeAbort === probeAbort) session.probeAbort = undefined;
		};
		void pending.then(clearProbe, clearProbe);
		return pending;
	};

	return {
		get: () => ({ ...session.status }),
		read: async (enabled: boolean, inspect: CodexStatusProbe = (signal) => inspectCodexRuntime(defaultRuntimeDeps, signal)): Promise<CodexCliRuntimeStatus> => {
			if (!enabled) return clearDisabled();
			if (session.probeRequired) {
				session.probeRequired = false;
				return probe(inspect);
			}
			if (session.status.checking && session.probePromise) return session.probePromise;
			return { ...session.status };
		},
		checkAgain: async (enabled: boolean, inspect: CodexStatusProbe = (signal) => inspectCodexRuntime(defaultRuntimeDeps, signal)): Promise<CodexCliRuntimeStatus> => {
			if (!enabled) return clearDisabled();
			session.probeRequired = false;
			return probe(inspect);
		},
		verificationCycle: () => session.cycle,
		beginRequest,
		markProviderVerified: (observedCycle: number) => {
			if (observedCycle !== session.cycle || session.status.state !== "available") return;
			session.status = { ...session.status, providerConnectivity: "verified" };
		},
		setLastRequestError: (error: string | null) => { session.status = { ...session.status, lastRequestError: error }; },
	};
}

/** Convert provider/CLI failures into a short settings-safe category. */
export function sanitizeCodexRequestError(error: unknown): string {
	const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
	if (/cancel|abort|closed|disconnect/i.test(message)) return "Request cancelled";
	if (/401|403|auth|credential|quota|limit|access|permission|forbidden|unauthor/i.test(message)) return "Provider request was rejected. Check the provider model access and quota.";
	if (/timeout|timed out|start|exited|connection|network|unavailable|could not write/i.test(message)) return "Provider connection failed. Check the Codex provider and try again.";
	if (/incomplete|terminal|turn .*failed|failed response/i.test(message)) return "Provider returned an incomplete response. Retry the request.";
	return "Provider request failed. Check the provider configuration and try again.";
}

const codexStatusSession = createCodexCliStatusSession(setCodexModels, statusSession());
configureCodexRequestLifecycle(codexStatusSession);

function probeFailureMessage(error: unknown): string {
	const message = error instanceof Error ? error.message.toLowerCase() : "";
	if (message.includes("timed out") || message.includes("timeout")) {
		return "Codex App Server did not respond in time. Check the CLI installation and try again.";
	}
	if (message.includes("start")) {
		return "Codex App Server could not start. Check executable discovery and the CLI installation.";
	}
	if (message.includes("mcp") || message.includes("external tools")) {
		return "Codex CLI's configured MCP servers could not be disabled for LearnHarness.";
	}
	return "Codex App Server protocol capabilities could not be verified. Check the CLI version and app-server protocol.";
}

/** One local-only check for installation, required protocol behavior, and a
 * complete model catalog. It never reads or writes LearnHarness keys. */
export async function inspectCodexRuntime(
	deps: CodexRuntimeDeps = defaultRuntimeDeps,
	signal?: AbortSignal,
): Promise<RuntimeProbeResult> {
	const binary = deps.findBinary();
	if (!binary) {
		return { status: { state: "not-found", version: null, minimumVersion: MINIMUM_CODEX_VERSION }, models: [] };
	}

	const installPromise = inspectCodexInstallation(() => binary, deps.readVersion);
	let app: CodexAppServer | undefined;
	const onAbort = () => { void app?.close(); };
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const [install, opened] = await Promise.all([installPromise, deps.openAppServer(binary, signal)]);
		app = opened;
		const compatibility = await app.probeCompatibility();
		if (!compatibility.ephemeralThread || !compatibility.dynamicTools || !compatibility.cancellation) {
			return { status: { ...install, state: "protocol-incompatible", message: "Codex App Server is missing a required LearnHarness runtime capability." }, models: [] };
		}
		return {
			status: { ...install, state: "available", protocolVersion: compatibility.serverUserAgent },
			models: compatibility.models,
		};
	} catch (error) {
		const install = await installPromise.catch(
			(): CodexInstallationStatus => ({ state: "version-unchecked", version: null, minimumVersion: MINIMUM_CODEX_VERSION }),
		);
		return {
			status: { ...install, state: "protocol-incompatible", message: probeFailureMessage(error) },
			models: [],
		};
	} finally {
		signal?.removeEventListener("abort", onAbort);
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
	try {
		initAuthEnv();
		const { status, models } = await inspect();
		setCodexModels(status.state === "available" ? models : []);
		return { status, models: status.state === "available" ? models : [] };
	} catch (error) {
		setCodexModels([]);
		throw error;
	}
}

export async function refreshCodexModels(inspect?: (deps?: CodexRuntimeDeps) => Promise<RuntimeProbeResult>): Promise<void> {
	await inspectAndPublishCodexModels(inspect);
}

export async function codexCliInstallationStatus(
	inspect?: (deps?: CodexRuntimeDeps) => Promise<RuntimeProbeResult>,
): Promise<CodexInstallationStatus> {
	return (await inspectAndPublishCodexModels(inspect)).status;
}

export async function readCodexCliStatus(
	inspect: CodexStatusProbe = (signal) => inspectCodexRuntime(defaultRuntimeDeps, signal),
	enabled = codexCliEnabled,
): Promise<CodexCliRuntimeStatus> {
	return codexStatusSession.read(enabled(), inspect);
}

export async function checkCodexCliAgain(
	inspect: CodexStatusProbe = (signal) => inspectCodexRuntime(defaultRuntimeDeps, signal),
	enabled = codexCliEnabled,
): Promise<CodexCliRuntimeStatus> {
	return codexStatusSession.checkAgain(enabled(), inspect);
}

/** A persisted enable/disable transition starts a clean session check cycle.
 * Saved model selections live in settings and are intentionally untouched. */
export function codexCliSettingsChanged(enabled: boolean): void {
	const session = statusSession();
	session.cycle++;
	session.probeRequired = true;
	session.probeAbort?.abort();
	session.probeAbort = undefined;
	session.probePromise = undefined;
	setCodexModels([]);
	session.status = { ...initialCodexStatus(), state: enabled ? "version-unchecked" : "disabled" };
}

/** Same-origin browser intent, not user authentication. GET reads the current
 * session status; POST explicitly starts a fresh, non-inference configuration check. */
export async function codexCliStatusResponse(
	request: Request,
	readStatus = readCodexCliStatus,
	checkAgain = checkCodexCliAgain,
	enabled = codexCliEnabled,
): Promise<Response> {
	const origin = subscriptionRequestOrigin(request);
	const supplied = request.headers.get("origin");
	const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
	if ((request.method !== "GET" && request.method !== "POST") || !origin
		|| request.headers.get("x-learnharness-codex-cli") !== "1"
		|| request.headers.get("sec-fetch-site") === "cross-site"
		|| (request.method === "POST" ? supplied !== origin : supplied !== null && supplied !== origin)) {
		return Response.json({ error: "Codex CLI checks require a same-origin LearnHarness request." }, { status: 403, headers });
	}
	if (request.method === "POST" && !enabled()) return Response.json({ error: "Codex CLI is disabled." }, { status: 403, headers });
	return Response.json(request.method === "GET" ? await readStatus() : await checkAgain(), { headers });
}

/** Backward-compatible name for integrations that used the original status route helper. */
export const codexCliInstallationResponse = codexCliStatusResponse;

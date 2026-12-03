import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { CodexAppModel } from "../src/agent/codex-cli/app-server.ts";
const data = mkdtempSync(join(tmpdir(), "lh-codex-settings-"));
process.env.LH_DATA_DIR = data;
const { PUT } = await import("../app/api/settings/[section]/route.ts");
const { sanitizeUserSettings } = await import("../src/core/settings.ts");
const { codexCliAvailable } = await import("../src/server/codex-cli-config.ts");
const { codexCliStatusResponse, createCodexCliStatusSession } = await import("../src/server/codex-cli.ts");
const { readCodexCliStatus } = await import("../src/server/codex-cli.ts");
const { inspectCodexRuntime } = await import("../src/server/codex-cli.ts");
const { codexCliInstallationStatus } = await import("../src/server/codex-cli.ts");
const { getCodexModels, setCodexModels } = await import("../src/agent/codex-cli/provider.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
after(() => { setCodexModels([]); rmSync(data, { recursive: true, force: true }); });
test("Codex CLI can be enabled before its runtime compatibility check", async () => {
 const response = await PUT(new Request("http://test/api/settings/codexCli", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: true }) }), { params: Promise.resolve({ section: "codexCli" }) });
 assert.equal(response.status, 200);
 assert.equal((await response.json()).settings.codexCli.enabled, true);
 assert.equal(codexCliAvailable(), false);
 assert.equal(sanitizeUserSettings({ version: 1, codexCli: { enabled: "yes" } })?.codexCli?.enabled, undefined);
});

test("disabling clears the active catalog and re-enabling arms one new automatic check without changing saved pins", async () => {
 const savedModel = { provider: "codex-cli", id: "saved-choice" };
 writeSettings({ ...(readSettings() ?? { version: 1 }), codexCli: { enabled: false }, models: { strong: { model: savedModel } } });
 const saveEnabled = async (enabled: boolean) => PUT(new Request("http://test/api/settings/codexCli", {
  method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }),
 }), { params: Promise.resolve({ section: "codexCli" }) });
 const model: CodexAppModel = { id: "fresh-model", name: "Fresh", reasoningEfforts: ["medium"], defaultReasoningEffort: "medium", inputModalities: ["text"] };
 let probes = 0;
 let inferenceCalls = 0;
 const inspect = async () => {
  probes++;
  return { status: { state: "available" as const, version: "0.172.0", minimumVersion: "0.171.0", protocolVersion: "codex/0.172.0" }, models: [model] };
 };

 assert.equal((await saveEnabled(true)).status, 200);
 assert.equal((await readCodexCliStatus(inspect)).state, "available");
 assert.equal(probes, 1);
 assert.deepEqual(getCodexModels().map((entry) => entry.id), ["fresh-model"]);

 assert.equal((await saveEnabled(false)).status, 200);
 assert.equal((await readCodexCliStatus(inspect)).state, "disabled");
 assert.deepEqual(getCodexModels(), []);
 assert.deepEqual(readSettings()?.models?.strong?.model, savedModel);

 assert.equal((await saveEnabled(true)).status, 200);
 assert.equal((await readCodexCliStatus(inspect)).state, "available");
 assert.equal(probes, 2, "re-enabling starts one new automatic check");
 assert.deepEqual(getCodexModels().map((entry) => entry.id), ["fresh-model"]);
 assert.deepEqual(readSettings()?.models?.strong?.model, savedModel);
});
test("status reads auto-check once per session; explicit checks start a clean non-inference cycle", async () => {
 let probes = 0;
 let inferenceCalls = 0;
 const model: CodexAppModel = { id: "status-model", name: "Status", reasoningEfforts: ["medium"], defaultReasoningEffort: "medium", inputModalities: ["text"] };
 const session = createCodexCliStatusSession();
 const inspect = async () => {
  probes++;
  return { status: { state: "available" as const, version: "0.172.0", minimumVersion: "0.171.0", protocolVersion: "codex/0.172.0" }, models: [model] };
 };
 const firstRead = session.read(true, inspect);
 const concurrentRead = session.read(true, inspect);
 const [first, concurrent] = await Promise.all([firstRead, concurrentRead]);
 assert.equal(first.state, "available");
 assert.equal(concurrent.state, "available");
 assert.equal(first.providerConnectivity, "unverified");
 assert.equal(first.lastRequestError, null);
 assert.equal(probes, 1);
 await session.read(true, inspect);
 assert.equal(probes, 1, "ordinary browser refreshes only read current state");

 session.setLastRequestError("Quota or access issue");
 assert.equal(session.get().lastRequestError, "Quota or access issue");
 const checked = await session.checkAgain(true, inspect);
 assert.equal(probes, 2);
 assert.equal(checked.providerConnectivity, "unverified");
 assert.equal(checked.lastRequestError, null, "a new verification cycle clears the prior request error");
 assert.equal(checked.checking, false);
 assert.equal(inferenceCalls, 0, "configuration checks never invoke generation");
});

test("status HTTP seam separates GET reads from explicit POST checks and rejects cross-site requests", async () => {
 let reads = 0;
 let checks = 0;
 const status = { state: "version-unchecked" as const, version: null, minimumVersion: "0.171.0", providerConnectivity: "unverified" as const, lastRequestError: null, checking: false };
 const response = (method: "GET" | "POST", origin = "http://test", site = "same-origin") => codexCliStatusResponse(
  new Request("http://test/api/codex-cli", { method, headers: { origin, "sec-fetch-site": site, "x-learnharness-codex-cli": "1" } }),
  async () => { reads++; return status; },
  async () => { checks++; return status; },
  () => true,
 );
 assert.equal((await response("GET")).status, 200);
 assert.equal(reads, 1);
 assert.equal(checks, 0);
 assert.equal((await response("POST")).status, 200);
 assert.equal(reads, 1);
 assert.equal(checks, 1);
 assert.equal((await response("POST", "http://attacker")).status, 403);
 assert.equal((await response("GET", "http://attacker")).status, 403);
 assert.equal(checks, 1);
});

test("Codex CLI is available when the protocol is compatible even if Codex native tools cannot be hidden", async () => {
 const result = await inspectCodexRuntime({
  findBinary: () => "codex",
  readVersion: async () => "0.172.0",
  openAppServer: async () => ({
   probeCompatibility: async () => ({ serverUserAgent: "codex/0.172.0", models: [{ id: "gpt", name: "GPT", reasoningEfforts: [], supportsImages: false }], ephemeralThread: true, dynamicTools: true, toolIsolation: false, isolationEvidence: "configuration-only", cancellation: true }),
   isSignedIn: async () => true,
   close: async () => {},
  } as never),
 });
 assert.equal(result.status.state, "available");
 assert.deepEqual(result.models.map((model) => model.id), ["gpt"]);
});

test("account/read outcomes remain informational because recognition never gates on account state", async () => {
 const accountReadOutcomes: Array<{ label: string; read: () => Promise<boolean>; rejects: boolean }> = [
  { label: "null account", read: async () => false, rejects: false },
  { label: "unsupported account/read", read: async () => { throw new Error("Method not found"); }, rejects: true },
  { label: "failed account/read", read: async () => { throw new Error("account service unavailable"); }, rejects: true },
 ];
 for (const { label, read, rejects } of accountReadOutcomes) {
  let accountReadCalls = 0;
  const model: CodexAppModel = { id: "custom-model", name: "Custom Model", reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high", inputModalities: ["text", "image"] };
  const isSignedIn = async () => { accountReadCalls++; return read(); };
  if (rejects) await assert.rejects(isSignedIn(), label);
  else assert.equal(await isSignedIn(), false, label);
  const result = await inspectCodexRuntime({
   findBinary: () => "codex",
   readVersion: async () => "0.172.0",
   openAppServer: async () => ({
    probeCompatibility: async () => ({ serverUserAgent: "codex-app-server/0.172.0", models: [model], ephemeralThread: true, dynamicTools: true, toolIsolation: false, isolationEvidence: "configuration-only", cancellation: true }),
    isSignedIn,
    close: async () => {},
   } as never),
  });
  assert.equal(result.status.state, "available", label);
  assert.deepEqual(result.models, [model], label);
  assert.equal(accountReadCalls, 1, `${label}: inspectCodexRuntime must not add an account/read gate`);
 }
});

test("a compatible app-server remains authoritative when the numeric version is old", async () => {
 const result = await inspectCodexRuntime({
  findBinary: () => "codex",
  readVersion: async () => "0.170.9",
  openAppServer: async () => ({
   probeCompatibility: async () => ({ serverUserAgent: "codex/0.172.0", models: [{ id: "gpt", name: "GPT", reasoningEfforts: ["medium"], defaultReasoningEffort: "medium", inputModalities: ["text"] }], ephemeralThread: true, dynamicTools: true, toolIsolation: true, isolationEvidence: "effective-tool-surface", cancellation: true }),
   isSignedIn: async () => true,
   close: async () => {},
  } as never),
 });
 assert.equal(result.status.state, "available");
 assert.equal(result.status.version, "0.170.9");
 assert.equal(result.status.protocolVersion, "codex/0.172.0");
 assert.deepEqual(result.models.map((model) => model.id), ["gpt"]);
});

test("a compatible app-server remains authoritative when the numeric version is unknown", async () => {
 const result = await inspectCodexRuntime({
  findBinary: () => "codex",
  readVersion: async () => "codex-cli development-build",
  openAppServer: async () => ({
   probeCompatibility: async () => ({ serverUserAgent: "codex/0.172.0", models: [{ id: "gpt", name: "GPT", reasoningEfforts: ["medium"], defaultReasoningEffort: "medium", inputModalities: ["text"] }], ephemeralThread: true, dynamicTools: true, toolIsolation: true, isolationEvidence: "effective-tool-surface", cancellation: true }),
   isSignedIn: async () => true,
   close: async () => {},
  } as never),
 });
 assert.equal(result.status.state, "available");
 assert.equal(result.status.version, null);
 assert.equal(result.status.protocolVersion, "codex/0.172.0");
});

test("the installation status check publishes models only after a successful compatibility check", async () => {
 writeSettings({ ...(readSettings() ?? { version: 1 }), codexCli: { enabled: true } });
 const model: CodexAppModel = { id: "verified-model", name: "Verified", reasoningEfforts: ["medium"], defaultReasoningEffort: "medium", inputModalities: ["text"] };
 const available = await codexCliInstallationStatus(async () => ({
  status: { state: "available", version: "0.172.0", minimumVersion: "0.171.0", protocolVersion: "codex/0.172.0" },
  models: [model],
 }));
 assert.equal(available.state, "available");
 assert.deepEqual(getCodexModels().map((entry) => entry.id), ["verified-model"]);

 const incompatible = await codexCliInstallationStatus(async () => ({
  status: { state: "protocol-incompatible", version: "0.172.0", minimumVersion: "0.171.0", message: "isolation unverified" },
  models: [model],
 }));
 assert.equal(incompatible.state, "protocol-incompatible");
 assert.deepEqual(getCodexModels(), []);
});

test("inspectCodexRuntime runs version and app-server opening concurrently and closes on abort", async () => {
 let versionStarted = false;
 let appOpenStartedWhileVersionPending = false;
 let closed = false;
 let resolveVersion!: (value: string) => void;
 const result = await inspectCodexRuntime({
  findBinary: () => "codex",
  readVersion: () => {
   versionStarted = true;
   return new Promise<string>((resolve) => { resolveVersion = resolve; });
  },
  openAppServer: async () => {
   appOpenStartedWhileVersionPending = versionStarted;
   resolveVersion("0.172.0");
   return {
    probeCompatibility: async () => ({ serverUserAgent: "codex/0.172.0", models: [{ id: "gpt", name: "GPT", reasoningEfforts: ["medium"], defaultReasoningEffort: "medium", inputModalities: ["text"] }], ephemeralThread: true, dynamicTools: true, toolIsolation: false, isolationEvidence: "configuration-only", cancellation: true }),
    isSignedIn: async () => true,
    close: async () => { closed = true; },
   } as never;
  },
 });
 assert.equal(appOpenStartedWhileVersionPending, true);
 assert.equal(result.status.state, "available");
 assert.equal(closed, true);
});

test("checkAgain aborts any superseded in-flight probe signal", async () => {
 const session = createCodexCliStatusSession();
 const signals: AbortSignal[] = [];
 let releaseFirst!: () => void;
 const model: CodexAppModel = { id: "fresh", name: "Fresh", reasoningEfforts: ["medium"], defaultReasoningEffort: "medium", inputModalities: ["text"] };
 const first = session.read(true, (signal) => new Promise((resolve) => {
  signals.push(signal!);
  releaseFirst = () => resolve({ status: { state: "available", version: "0.172.0", minimumVersion: "0.171.0", protocolVersion: "codex/0.172.0" }, models: [model] });
 }));
 assert.equal(signals[0]?.aborted, false);
 const second = session.checkAgain(true, async (signal) => {
  signals.push(signal!);
  return { status: { state: "available", version: "0.172.0", minimumVersion: "0.171.0", protocolVersion: "codex/0.172.0" }, models: [model] };
 });
 assert.equal(signals[0]?.aborted, true, "superseded probe must be aborted immediately");
 assert.equal((await second).state, "available");
 releaseFirst();
 await first;
});

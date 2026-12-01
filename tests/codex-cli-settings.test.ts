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
const { codexCliInstallationResponse } = await import("../src/server/codex-cli.ts");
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
test("Codex CLI installation check rejects cross-site requests", async () => {
 const response = await codexCliInstallationResponse(new Request("http://test/api/codex-cli", { headers: { "x-learnharness-codex-cli": "1", "sec-fetch-site": "cross-site" } }));
 assert.equal(response.status, 403);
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

test("account/read outcomes remain informational when recognizing a complete catalog", async () => {
 const accountReadOutcomes: Array<[string, () => Promise<boolean>]> = [
  ["null account", async () => false],
  ["unsupported account/read", async () => { throw new Error("Method not found"); }],
  ["failed account/read", async () => { throw new Error("account service unavailable"); }],
 ];
 for (const [label, isSignedIn] of accountReadOutcomes) {
  let accountReadCalls = 0;
  const model: CodexAppModel = { id: "custom-model", name: "Custom Model", reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high", inputModalities: ["text", "image"] };
  const result = await inspectCodexRuntime({
   findBinary: () => "codex",
   readVersion: async () => "0.172.0",
   openAppServer: async () => ({
    probeCompatibility: async () => ({ serverUserAgent: "codex-app-server/0.172.0", models: [model], ephemeralThread: true, dynamicTools: true, toolIsolation: false, isolationEvidence: "configuration-only", cancellation: true }),
    isSignedIn: async () => { accountReadCalls++; return isSignedIn(); },
    close: async () => {},
   } as never),
  });
  assert.equal(result.status.state, "available", label);
  assert.deepEqual(result.models, [model], label);
  assert.equal(accountReadCalls, 0, label);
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

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
const data = mkdtempSync(join(tmpdir(), "lh-codex-settings-"));
process.env.LH_DATA_DIR = data;
after(() => rmSync(data, { recursive: true, force: true }));
const { PUT } = await import("../app/api/settings/[section]/route.ts");
const { sanitizeUserSettings } = await import("../src/core/settings.ts");
const { codexCliAvailable } = await import("../src/server/codex-cli-config.ts");
const { codexCliInstallationResponse } = await import("../src/server/codex-cli.ts");
const { inspectCodexRuntime } = await import("../src/server/codex-cli.ts");
test("Codex CLI can be enabled in settings while unsafe learning execution remains unavailable", async () => {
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

test("Codex CLI remains unavailable when app-server tool isolation is only configuration evidence", async () => {
 const result = await inspectCodexRuntime({
  findBinary: () => "codex",
  readVersion: async () => "0.172.0",
  openAppServer: async () => ({
   probeCompatibility: async () => ({ serverUserAgent: "codex/0.172.0", models: [{ id: "gpt", name: "GPT", reasoningEfforts: [], supportsImages: false }], ephemeralThread: true, dynamicTools: true, toolIsolation: false, isolationEvidence: "configuration-only", cancellation: true }),
   isSignedIn: async () => true,
   close: async () => {},
  } as never),
 });
 assert.equal(result.status.state, "protocol-incompatible");
 assert.match(result.status.message ?? "", /tool isolation/i);
 assert.deepEqual(result.models, []);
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

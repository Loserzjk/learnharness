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

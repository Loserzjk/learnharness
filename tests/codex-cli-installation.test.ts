import assert from "node:assert/strict";
import test from "node:test";
import { inspectCodexInstallation } from "../src/agent/codex-cli/installation.ts";

const binary = "C:\\Program Files\\Codex\\codex.exe";

test("missing Codex executable reports not-found without launching it", async () => {
	assert.deepEqual(await inspectCodexInstallation(() => null, async () => assert.fail("must not launch")), {
		state: "not-found", version: null, minimumVersion: "0.171.0",
	});
});

test("supported Codex version is reported without leaking executable path", async () => {
	assert.deepEqual(await inspectCodexInstallation(() => binary, async (found) => {
		assert.equal(found, binary);
		return "codex-cli 0.171.0-alpha.13.2\n";
	}), { state: "meets-minimum", version: "0.171.0-alpha.13.2", minimumVersion: "0.171.0" });
});

test("older Codex version requests an update", async () => {
	assert.deepEqual(await inspectCodexInstallation(() => binary, async () => "codex-cli 0.170.9"), {
		state: "update-required", version: "0.170.9", minimumVersion: "0.171.0",
	});
});

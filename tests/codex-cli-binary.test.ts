import assert from "node:assert/strict";
import test from "node:test";
import { resolveCodexBinary } from "../src/agent/codex-cli/binary.ts";

const home = "C:\\Users\\learner";

function resolve(executables: string[], env: Record<string, string> = {}) {
	const found = new Set(executables);
	return resolveCodexBinary({
		env,
		platform: "win32",
		homeDir: home,
		isExecutable: (candidate) => found.has(candidate),
	});
}

test("Windows Codex discovery selects the native executable from PATH", () => {
	assert.equal(resolve(["C:\\tools\\codex.exe"], { PATH: "C:\\tools" }), "C:\\tools\\codex.exe");
});

test("Windows Codex discovery resolves the native executable behind a roaming npm shim", () => {
	const installed = "C:\\Users\\learner\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe";
	assert.equal(resolve([installed]), installed);
});

test("Windows Codex discovery prefers PATH over known fallback directories", () => {
	assert.equal(resolve([
		"C:\\tools\\codex.exe",
		"C:\\Users\\learner\\AppData\\Roaming\\npm\\codex.exe",
	], { PATH: "C:\\tools" }), "C:\\tools\\codex.exe");
});

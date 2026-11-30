import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { externalCliEnv } from "../../core/auth-env.ts";
import { getCodexBinary } from "./binary.ts";

export const CODEX_CLI_MINIMUM_VERSION = "0.171.0";
import type { CodexInstallationStatus } from "../../core/contracts/codex-cli.ts";
export type ReadCodexVersion = (binary: string) => Promise<string>;

export const readCodexVersion: ReadCodexVersion = (binary) => new Promise((resolve, reject) => {
	execFile(binary, ["--version"], {
		cwd: tmpdir(), env: externalCliEnv(), windowsHide: true,
		timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 4_096,
	}, (error, stdout) => error ? reject(error) : resolve(stdout));
});

function parseVersion(output: string): { text: string; parts: number[] } | undefined {
	const match = /^(?:codex-cli )?(\d+)\.(\d+)\.(\d+)([-+][0-9A-Za-z.-]+)?$/.exec(output.trim());
	if (!match) return undefined;
	const parts = match.slice(1, 4).map(Number);
	if (!parts.every(Number.isSafeInteger)) return undefined;
	return { text: `${parts.join(".")}${match[4] ?? ""}`, parts };
}

export async function inspectCodexInstallation(
	findBinary: () => string | null = getCodexBinary,
	readVersion: ReadCodexVersion = readCodexVersion,
): Promise<CodexInstallationStatus> {
	const base = { version: null, minimumVersion: CODEX_CLI_MINIMUM_VERSION };
	const binary = findBinary();
	if (!binary) return { ...base, state: "not-found" };
	try {
		const version = parseVersion(await readVersion(binary));
		if (!version) return { ...base, state: "version-unchecked" };
		const minimum = CODEX_CLI_MINIMUM_VERSION.split(".").map(Number);
		const differing = version.parts.findIndex((part, index) => part !== minimum[index]);
		const meetsMinimum = differing === -1 || version.parts[differing]! > minimum[differing]!;
		return { ...base, version: version.text, state: meetsMinimum ? "meets-minimum" : "update-required" };
	} catch {
		return { ...base, state: "version-unchecked" };
	}
}

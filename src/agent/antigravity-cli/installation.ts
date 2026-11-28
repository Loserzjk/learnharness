import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { externalCliEnv } from "../../core/auth-env.ts";
import { type AntigravityCliStatus } from "../../core/contracts/antigravity-cli.ts";
import { getAntigravityBinary } from "./binary.ts";

export type ReadAntigravityVersion = (binary: string) => Promise<string>;

/** No shell, auth-status command, model call, or credential-file inspection. */
export const readAntigravityVersion: ReadAntigravityVersion = (binary) => new Promise((resolve, reject) => {
	execFile(binary, ["--version"], {
		cwd: tmpdir(),
		env: externalCliEnv(),
		windowsHide: true,
		timeout: 5_000,
		killSignal: "SIGKILL",
		maxBuffer: 4_096,
	}, (error, stdout) => error ? reject(error) : resolve(stdout));
});

export async function inspectAntigravityInstallation(
	findBinary: () => string | null = getAntigravityBinary,
	readVersion: ReadAntigravityVersion = readAntigravityVersion,
): Promise<AntigravityCliStatus> {
	const binary = findBinary();
	if (!binary) return { state: "not-found", version: null };
	try {
		const output = await readVersion(binary);
		const match = /(\d+\.\d+\.\d+)/.exec(output.trim());
		if (!match) return { state: "version-unchecked", version: null };
		return { state: "available", version: match[1]! };
	} catch {
		return { state: "version-unchecked", version: null };
	}
}

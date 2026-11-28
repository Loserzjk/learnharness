import { spawn } from "node:child_process";
import { getAntigravityBinary } from "./binary.ts";
import { inspectAntigravityInstallation, readAntigravityVersion, type ReadAntigravityVersion } from "./installation.ts";
import type { RunAntigravityCli } from "./stream.ts";

export class AntigravityLaunchError extends Error {}

/** Injectable seams keep verification offline; production uses the installed agy CLI. */
export function createAntigravityLauncher({
	findBinary = getAntigravityBinary,
	readVersion = readAntigravityVersion,
	spawnProcess = spawn,
}: {
	findBinary?: () => string | null;
	readVersion?: ReadAntigravityVersion;
	spawnProcess?: typeof spawn;
} = {}): RunAntigravityCli {
	return async (args, options) => {
		if (options.signal?.aborted) throw new AntigravityLaunchError("Request was aborted");
		const binary = findBinary();
		if (!binary) return null;
		const status = await inspectAntigravityInstallation(() => binary, readVersion);
		if (status.state === "not-found") return null;
		if (options.signal?.aborted) throw new AntigravityLaunchError("Request was aborted");
		return spawnProcess(binary, args, { cwd: options.cwd, env: options.env, stdio: "pipe", windowsHide: true });
	};
}

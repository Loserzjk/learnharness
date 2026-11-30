import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

type BinaryLookup = {
	env: Record<string, string | undefined>;
	platform: NodeJS.Platform;
	arch?: string;
	homeDir: string;
	cwd?: string;
	isExecutable: (path: string) => boolean;
};

function searchSpec(env: BinaryLookup["env"], platform: NodeJS.Platform, homeDir: string) {
	if (platform === "win32") {
		const paths = path.win32;
		const appData = env.APPDATA ?? paths.join(homeDir, "AppData", "Roaming");
		return { paths, name: "codex.exe", knownDirs: [paths.join(homeDir, ".local", "bin"), paths.join(homeDir, ".codex", "bin"), paths.join(appData, "npm")] };
	}
	const paths = path.posix;
	return { paths, name: "codex", knownDirs: [paths.join(homeDir, ".local", "bin"), paths.join(homeDir, ".codex", "bin"), "/opt/homebrew/bin", "/usr/local/bin"] };
}

function candidatesForDirectory(dir: string, platform: NodeJS.Platform, arch: string | undefined): string[] {
	const paths = platform === "win32" ? path.win32 : path.posix;
	const direct = paths.join(dir, platform === "win32" ? "codex.exe" : "codex");
	if (platform !== "win32") return [direct];

	const target = arch === "arm64"
		? { packageName: "codex-win32-arm64", triple: "aarch64-pc-windows-msvc" }
		: { packageName: "codex-win32-x64", triple: "x86_64-pc-windows-msvc" };
	const vendor = (...prefix: string[]) => paths.join(
		...prefix,
		"node_modules", "@openai", "codex", "node_modules", "@openai", target.packageName,
		"vendor", target.triple, "bin", "codex.exe",
	);
	return [
		direct,
		// npm's Windows command shim is a .cmd wrapper. Resolve its packaged
		// native executable instead so callers can use a pipe and kill it directly.
		vendor(dir),
		// A project-local npm .bin directory points one level above @openai/codex.
		paths.resolve(dir, "..", "@openai", "codex", "node_modules", "@openai", target.packageName, "vendor", target.triple, "bin", "codex.exe"),
	];
}

export function resolveCodexBinary({ env, platform, arch, homeDir, cwd = process.cwd(), isExecutable }: BinaryLookup): string | null {
	const { paths, name, knownDirs } = searchSpec(env, platform, homeDir);
	for (const dir of [...(env.PATH ?? "").split(paths.delimiter).filter(Boolean), ...knownDirs]) {
		for (const candidate of candidatesForDirectory(paths.resolve(cwd, dir), platform, arch)) {
			if (isExecutable(candidate)) return candidate;
		}
	}
	return null;
}

function isExecutableFile(filePath: string): boolean {
	try {
		fs.accessSync(filePath, fs.constants.X_OK);
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

export function getCodexBinary(): string | null {
	return resolveCodexBinary({ env: process.env, platform: process.platform, arch: process.arch, homeDir: os.homedir(), isExecutable: isExecutableFile });
}

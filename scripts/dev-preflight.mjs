/**
 * Fast development preflight: detects and repairs missing/corrupted root or
 * plugin dependencies (e.g. after branch merges or workspace syncs) and clears
 * stale Next dev caches when dependencies or config change.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

function readJson(filename) {
	try {
		return JSON.parse(fs.readFileSync(filename, "utf8"));
	} catch {
		return null;
	}
}

function hashFiles(filenames) {
	const hash = createHash("sha256");
	for (const filename of filenames) {
		hash.update(path.basename(filename)).update("\0");
		if (fs.existsSync(filename)) hash.update(fs.readFileSync(filename));
		hash.update("\0");
	}
	return hash.digest("hex");
}

function runNpmCommand(args, cwd) {
	const npmExec = process.env.npm_execpath;
	const result = npmExec
		? spawnSync(process.execPath, [npmExec, ...args], { cwd, stdio: "inherit" })
		: process.platform === "win32"
			? spawnSync("cmd.exe", ["/d", "/s", "/c", "npm", ...args], { cwd, stdio: "inherit" })
			: spawnSync("npm", args, { cwd, stdio: "inherit" });
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(`${path.basename(cwd)}: npm ${args.join(" ")} failed (${result.signal ?? result.status})`);
	}
}

/**
 * Return reasons why `node_modules` at `directory` is missing, out of sync with
 * `package-lock.json`, or missing installed package directories on disk.
 */
export function inspectDependencyTree(directory) {
	const lockPath = path.join(directory, "package-lock.json");
	const lock = readJson(lockPath);
	if (!lock || typeof lock.packages !== "object" || lock.packages === null) {
		return { ok: true, missing: [], mismatched: [], missingInstalledLock: false };
	}
	const installedLockPath = path.join(directory, "node_modules", ".package-lock.json");
	const installed = readJson(installedLockPath);
	const installedPackages = installed && typeof installed.packages === "object" && installed.packages !== null
		? installed.packages
		: null;
	const missingInstalledLock = installedPackages === null;

	const missing = [];
	const mismatched = [];

	for (const [pkgPath, meta] of Object.entries(lock.packages)) {
		if (!pkgPath || pkgPath === "" || !meta || typeof meta !== "object") continue;
		const installedMeta = installedPackages?.[pkgPath];
		if (installedMeta && installedMeta.version !== meta.version) {
			mismatched.push(pkgPath);
			continue;
		}
		if (!meta.optional && !meta.inBundle && !meta.devOptional && !meta.link) {
			const pkgJsonPath = path.join(directory, pkgPath, "package.json");
			if (!fs.existsSync(pkgJsonPath)) {
				missing.push(pkgPath);
			} else {
				if (missingInstalledLock && typeof meta.version === "string") {
					const pkgJson = readJson(pkgJsonPath);
					if (typeof pkgJson?.version === "string" && pkgJson.version !== meta.version) {
						mismatched.push(pkgPath);
					}
				}
				const isTopLevelPkg = pkgPath.startsWith("node_modules/") && !pkgPath.slice("node_modules/".length).includes("/node_modules/");
				if (isTopLevelPkg && meta.bin) {
					const binNames = typeof meta.bin === "string"
						? [pkgPath.slice("node_modules/".length).split("/").pop()]
						: typeof meta.bin === "object" && meta.bin !== null
							? Object.keys(meta.bin)
							: [];
					for (const binName of binNames) {
						if (!binName) continue;
						const binPath = path.join(directory, "node_modules", ".bin", binName);
						const cmdPath = path.join(directory, "node_modules", ".bin", `${binName}.cmd`);
						if (!fs.existsSync(binPath) && !(process.platform === "win32" && fs.existsSync(cmdPath))) {
							missing.push(`node_modules/.bin/${binName}`);
						}
					}
				}
			}
		}
	}

	if (installedPackages) {
		for (const [pkgPath, meta] of Object.entries(installedPackages)) {
			if (!pkgPath || pkgPath === "" || !meta || typeof meta !== "object" || meta.link) continue;
			if (!fs.existsSync(path.join(directory, pkgPath, "package.json")) && !missing.includes(pkgPath)) {
				missing.push(pkgPath);
			}
		}
	}

	return {
		ok: missing.length === 0 && mismatched.length === 0,
		missing,
		mismatched,
		missingInstalledLock,
	};
}

export function repairDependencyTree(directory, report, { run = runNpmCommand } = {}) {
	if (report.ok) return false;
	const detail = [
		...(report.missing.length ? [`missing: ${report.missing.slice(0, 5).join(", ")}${report.missing.length > 5 ? ` (+${report.missing.length - 5} more)` : ""}`] : []),
		...(report.mismatched.length ? [`version mismatch: ${report.mismatched.slice(0, 5).join(", ")}`] : []),
	].join("; ");
	console.log(`[dev-preflight] repairing dependencies in ${path.basename(directory)} (${detail})`);

	if (report.mismatched.length > 0) {
		run(["ci", "--no-audit", "--no-fund", "--prefer-offline", "--loglevel=error"], directory);
		return true;
	}

	// Partial package loss (e.g. missing scoped folders after workspace sync):
	// restore with `npm install` first so healthy packages don't all wipe/reinstall.
	run(["install", "--no-audit", "--no-fund", "--prefer-offline", "--loglevel=error"], directory);
	const afterInstall = inspectDependencyTree(directory);
	if (!afterInstall.ok) {
		console.log(`[dev-preflight] falling back to clean npm ci in ${path.basename(directory)}`);
		run(["ci", "--no-audit", "--no-fund", "--prefer-offline", "--loglevel=error"], directory);
	}
	return true;
}

export function inspectAndRepairPlugins(root, { run = runNpmCommand } = {}) {
	const pluginsRoot = path.join(root, "plugins");
	if (!fs.existsSync(pluginsRoot)) return false;
	let repairedAny = false;
	const entries = fs.readdirSync(pluginsRoot, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.sort((a, b) => a.name.localeCompare(b.name, "en"));

	for (const entry of entries) {
		const pluginDir = path.join(pluginsRoot, entry.name);
		const pkg = readJson(path.join(pluginDir, "package.json"));
		if (!pkg) continue;

		if (typeof pkg.scripts?.sdk === "string") {
			const sdkIndex = path.join(pluginDir, ".sdk", "index.d.ts");
			const sdkPkg = path.join(pluginDir, ".sdk", "package.json");
			if (!fs.existsSync(sdkIndex) || !fs.existsSync(sdkPkg)) {
				console.log(`[dev-preflight] generating .sdk for plugin ${entry.name}`);
				run(["run", "sdk"], pluginDir);
				repairedAny = true;
			}
		}

		const report = inspectDependencyTree(pluginDir);
		const missingSdkLink = pkg.devDependencies?.["learnharness-plugin-api"] === "file:.sdk"
			&& !fs.existsSync(path.join(pluginDir, "node_modules", "learnharness-plugin-api", "index.d.ts"));
		if (!report.ok || missingSdkLink) {
			if (typeof pkg.scripts?.sdk === "string") {
				run(["run", "sdk"], pluginDir);
			}
			repairDependencyTree(pluginDir, report.ok ? { ok: false, missing: ["node_modules/learnharness-plugin-api"], mismatched: [], missingInstalledLock: false } : report, { run });
			repairedAny = true;
		}
	}
	return repairedAny;
}

function isNextDevLocked(nextDevDir) {
	const lockFile = path.join(nextDevDir, "lock");
	if (!fs.existsSync(lockFile)) return false;
	// On Windows, a running next dev process keeps `.next/dev/lock` open.
	// Attempting to open/truncate or rename it fails when actively held.
	try {
		const fd = fs.openSync(lockFile, "r+");
		fs.closeSync(fd);
		return false;
	} catch (error) {
		return error?.code === "EBUSY" || error?.code === "EPERM" || error?.code === "EACCES";
	}
}

export function syncNextDevCache(root, { repairedDeps = false } = {}) {
	const nextDir = path.join(root, ".next");
	const nextDevDir = path.join(nextDir, "dev");
	const stampPath = path.join(nextDir, ".lh-dev-stamp.json");
	const hash = hashFiles([
		path.join(root, "package-lock.json"),
		path.join(root, "next.config.ts"),
		path.join(root, "tsconfig.json"),
	]);

	const saved = readJson(stampPath);
	const needsReset = repairedDeps || (fs.existsSync(nextDevDir) && saved?.hash !== hash);

	if (needsReset && fs.existsSync(nextDevDir)) {
		if (isNextDevLocked(nextDevDir)) {
			console.log("[dev-preflight] .next/dev is currently in use; skipping cache reset");
			return false;
		}
		console.log("[dev-preflight] clearing stale .next/dev cache");
		fs.rmSync(nextDevDir, { recursive: true, force: true });
	}

	fs.mkdirSync(nextDir, { recursive: true });
	fs.writeFileSync(stampPath, JSON.stringify({ hash }) + "\n");
	return needsReset;
}

export function runDevPreflight(root = path.resolve(import.meta.dirname, ".."), { run = runNpmCommand } = {}) {
	const rootReport = inspectDependencyTree(root);
	const repairedRoot = repairDependencyTree(root, rootReport, { run });
	const repairedPlugins = inspectAndRepairPlugins(root, { run });
	const clearedCache = syncNextDevCache(root, { repairedDeps: repairedRoot || repairedPlugins });
	return { repairedRoot, repairedPlugins, clearedCache };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		runDevPreflight(path.resolve(import.meta.dirname, ".."));
	} catch (error) {
		console.error("[dev-preflight]", error);
		process.exitCode = 1;
	}
}

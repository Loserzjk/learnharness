import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
	inspectAndRepairPlugins,
	inspectDependencyTree,
	repairDependencyTree,
	runDevPreflight,
	syncNextDevCache,
} from "../scripts/dev-preflight.mjs";

function makeTempProject() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "lh-preflight-test-"));
}

function writeJson(file: string, data: unknown) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function seedLockAndNodeModules(root: string, packages: Record<string, string> = { "node_modules/@alloc/quick-lru": "5.2.0" }) {
	const lockPackages: Record<string, Record<string, unknown>> = { "": { name: "fixture", version: "1.0.0" } };
	const instPackages: Record<string, Record<string, unknown>> = {};
	for (const [pkgPath, version] of Object.entries(packages)) {
		lockPackages[pkgPath] = { version };
		instPackages[pkgPath] = { version };
		writeJson(path.join(root, pkgPath, "package.json"), { name: pkgPath, version });
	}
	writeJson(path.join(root, "package.json"), { name: "fixture", version: "1.0.0" });
	writeJson(path.join(root, "package-lock.json"), { lockfileVersion: 3, packages: lockPackages });
	writeJson(path.join(root, "node_modules", ".package-lock.json"), { lockfileVersion: 3, packages: instPackages });
}

test("inspectDependencyTree detects healthy, missing package, missing lock, and version mismatch", () => {
	const root = makeTempProject();
	try {
		seedLockAndNodeModules(root);
		assert.deepEqual(inspectDependencyTree(root), {
			ok: true,
			missing: [],
			mismatched: [],
			missingInstalledLock: false,
		});

		fs.rmSync(path.join(root, "node_modules", "@alloc"), { recursive: true, force: true });
		const missingReport = inspectDependencyTree(root);
		assert.equal(missingReport.ok, false);
		assert.deepEqual(missingReport.missing, ["node_modules/@alloc/quick-lru"]);

		writeJson(path.join(root, "node_modules", "@alloc", "quick-lru", "package.json"), { name: "@alloc/quick-lru", version: "5.2.0" });
		writeJson(path.join(root, "node_modules", ".package-lock.json"), {
			lockfileVersion: 3,
			packages: { "node_modules/@alloc/quick-lru": { version: "5.1.0" } },
		});
		const mismatchReport = inspectDependencyTree(root);
		assert.equal(mismatchReport.ok, false);
		assert.deepEqual(mismatchReport.mismatched, ["node_modules/@alloc/quick-lru"]);

		fs.rmSync(path.join(root, "node_modules", ".package-lock.json"));
		const noLockHealthyReport = inspectDependencyTree(root);
		assert.equal(noLockHealthyReport.ok, true);
		assert.deepEqual(noLockHealthyReport.missing, []);
		assert.deepEqual(noLockHealthyReport.mismatched, []);

		fs.rmSync(path.join(root, "node_modules", "@alloc"), { recursive: true, force: true });
		const noLockMissingReport = inspectDependencyTree(root);
		assert.equal(noLockMissingReport.ok, false);
		assert.equal(noLockMissingReport.missingInstalledLock, true);
		assert.deepEqual(noLockMissingReport.missing, ["node_modules/@alloc/quick-lru"]);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("repairDependencyTree repairs missing packages via npm install and falls back to npm ci when still incomplete", () => {
	const root = makeTempProject();
	try {
		seedLockAndNodeModules(root);
		fs.rmSync(path.join(root, "node_modules", "@alloc"), { recursive: true, force: true });
		const report = inspectDependencyTree(root);
		const calls: string[][] = [];
		const repaired = repairDependencyTree(root, report, {
			run: (args: string[]) => {
				calls.push(args);
				if (args[0] === "ci") {
					writeJson(path.join(root, "node_modules", "@alloc", "quick-lru", "package.json"), { name: "@alloc/quick-lru", version: "5.2.0" });
				}
			},
		});
		assert.equal(repaired, true);
		assert.equal(calls[0]?.[0], "install");
		assert.ok(calls[0]?.includes("--loglevel=error"));
		assert.equal(calls[1]?.[0], "ci");
		assert.ok(calls[1]?.includes("--loglevel=error"));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("inspectAndRepairPlugins repairs missing .sdk and plugin dependencies", () => {
	const root = makeTempProject();
	try {
		const pluginDir = path.join(root, "plugins", "coding-questions");
		seedLockAndNodeModules(pluginDir, { "node_modules/esbuild": "0.28.2" });
		writeJson(path.join(pluginDir, "package.json"), {
			name: "plugin",
			version: "0.1.0",
			scripts: { sdk: "echo sdk" },
			devDependencies: { "learnharness-plugin-api": "file:.sdk" },
		});
		writeJson(path.join(pluginDir, "node_modules", "learnharness-plugin-api", "index.d.ts"), {});

		const calls: Array<{ args: string[]; cwd: string }> = [];
		const repaired = inspectAndRepairPlugins(root, {
			run: (args: string[], cwd: string) => {
				calls.push({ args, cwd: path.basename(cwd) });
				if (args[0] === "run" && args[1] === "sdk") {
					fs.mkdirSync(path.join(cwd, ".sdk"), { recursive: true });
					fs.writeFileSync(path.join(cwd, ".sdk", "index.d.ts"), "export {};");
					fs.writeFileSync(path.join(cwd, ".sdk", "package.json"), "{}");
				}
			},
		});
		assert.equal(repaired, true);
		assert.deepEqual(calls, [{ args: ["run", "sdk"], cwd: "coding-questions" }]);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("syncNextDevCache preserves warm cache and clears stale cache on config change or repair", () => {
	const root = makeTempProject();
	try {
		seedLockAndNodeModules(root);
		fs.writeFileSync(path.join(root, "next.config.ts"), "export default {};");
		fs.writeFileSync(path.join(root, "tsconfig.json"), "{}");
		fs.mkdirSync(path.join(root, ".next", "dev"), { recursive: true });
		fs.writeFileSync(path.join(root, ".next", "dev", "marker"), "warm");

		// First stamp creation clears pre-existing unstamped cache once.
		assert.equal(syncNextDevCache(root, { repairedDeps: false }), true);
		assert.equal(fs.existsSync(path.join(root, ".next", "dev", "marker")), false);

		fs.mkdirSync(path.join(root, ".next", "dev"), { recursive: true });
		fs.writeFileSync(path.join(root, ".next", "dev", "marker"), "warm");
		assert.equal(syncNextDevCache(root, { repairedDeps: false }), false);
		assert.equal(fs.existsSync(path.join(root, ".next", "dev", "marker")), true);

		assert.equal(syncNextDevCache(root, { repairedDeps: true }), true);
		assert.equal(fs.existsSync(path.join(root, ".next", "dev", "marker")), false);

		fs.mkdirSync(path.join(root, ".next", "dev"), { recursive: true });
		fs.writeFileSync(path.join(root, ".next", "dev", "marker"), "warm");
		fs.writeFileSync(path.join(root, "next.config.ts"), "export default { reactStrictMode: true };");
		assert.equal(syncNextDevCache(root, { repairedDeps: false }), true);
		assert.equal(fs.existsSync(path.join(root, ".next", "dev", "marker")), false);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("runDevPreflight is a fast no-op when root, plugins, and dev cache are healthy", () => {
	const root = makeTempProject();
	try {
		seedLockAndNodeModules(root);
		fs.writeFileSync(path.join(root, "next.config.ts"), "export default {};");
		fs.writeFileSync(path.join(root, "tsconfig.json"), "{}");
		syncNextDevCache(root, { repairedDeps: false });
		let npmRuns = 0;
		const outcome = runDevPreflight(root, { run: () => { npmRuns++; } });
		assert.deepEqual(outcome, { repairedRoot: false, repairedPlugins: false, clearedCache: false });
		assert.equal(npmRuns, 0);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("inspectDependencyTree detects missing .bin shims for top-level packages with bin entries", () => {
	const root = makeTempProject();
	try {
		seedLockAndNodeModules(root, { "node_modules/next": "16.4.6" });
		const lockPath = path.join(root, "package-lock.json");
		const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
		lock.packages["node_modules/next"].bin = { next: "dist/bin/next" };
		fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2));

		const missingBinReport = inspectDependencyTree(root);
		assert.equal(missingBinReport.ok, false);
		assert.ok(missingBinReport.missing.includes("node_modules/.bin/next"));

		const binDir = path.join(root, "node_modules", ".bin");
		fs.mkdirSync(binDir, { recursive: true });
		fs.writeFileSync(path.join(binDir, process.platform === "win32" ? "next.cmd" : "next"), "");
		const healthyBinReport = inspectDependencyTree(root);
		assert.equal(healthyBinReport.ok, true);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("repairDependencyTree uses incremental npm install instead of full npm ci when .package-lock.json is missing without version mismatches", () => {
	const root = makeTempProject();
	try {
		seedLockAndNodeModules(root, { "node_modules/next": "16.4.6" });
		fs.rmSync(path.join(root, "node_modules", ".package-lock.json"));
		fs.rmSync(path.join(root, "node_modules", "next"), { recursive: true, force: true });
		const report = inspectDependencyTree(root);
		assert.equal(report.missingInstalledLock, true);

		const calls: string[][] = [];
		repairDependencyTree(root, report, {
			run: (args: string[]) => {
				calls.push(args);
				if (args[0] === "install") {
					writeJson(path.join(root, "node_modules", "next", "package.json"), { name: "next", version: "16.4.6" });
				}
			},
		});
		assert.equal(calls.length, 1);
		assert.equal(calls[0]?.[0], "install");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

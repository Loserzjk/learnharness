import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, describe, it } from "node:test";
import type { MineruBridgeExecutor } from "../src/agent/subagents/mineru.ts";

// Isolate PATHS.mineruCache, settings, chats, and home/credential roots before importing runtime modules.
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lh-open-folder-")));
const home = path.join(root, "home");
const auth = path.join(root, "private", "custom-keys.json");
const dataDir = path.join(root, "data");
const previous = Object.fromEntries(["HOME", "USERPROFILE", "LH_AUTH_FILE", "LH_DATA_DIR"].map((k) => [k, process.env[k]]));
Object.assign(process.env, { HOME: home, USERPROFILE: home, LH_AUTH_FILE: auth, LH_DATA_DIR: dataDir });

await fs.mkdir(path.join(home, "allowed"), { recursive: true });
await fs.mkdir(path.join(home, "forbidden"), { recursive: true });
await fs.mkdir(path.join(root, "private"), { recursive: true });
await fs.writeFile(auth, "{}");

const { prepareMineruDocument, resolveMineruArchiveArtifacts } = await import("../src/agent/subagents/mineru.ts");
const { mineruRunnerOverride, folderOpenerOverride, settingsStore, stores } = await import("../src/server/index.ts");
const openFolderRoute = await import("../app/api/mineru/open-folder/route.ts");

const prevRunner = mineruRunnerOverride.current;
const prevOpener = folderOpenerOverride.current;

afterEach(async () => {
	mineruRunnerOverride.current = prevRunner;
	folderOpenerOverride.current = prevOpener;
	settingsStore.writeSettings({
		version: 1,
		agent: {
			fileAccess: {
				restricted: false,
				folders: [],
			},
		},
	});
});

after(async () => {
	mineruRunnerOverride.current = prevRunner;
	folderOpenerOverride.current = prevOpener;
	for (const [k, v] of Object.entries(previous)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	await fs.rm(root, { recursive: true, force: true });
});

function stubExecutor(title: string): MineruBridgeExecutor {
	return async (req) => {
		await fs.writeFile(
			path.join(req.stagingDir, "markdown.md"),
			`--- Page 1 ---\n\n# ${title}\n\nAbstract text.\n`,
			"utf8",
		);
		await fs.writeFile(
			path.join(req.stagingDir, "pages.json"),
			JSON.stringify({
				pageCount: 1,
				pages: [{ page: 1, markdown: `# ${title}\n\nAbstract text.`, textLength: 20, imageCount: 0, mathDensity: 0, images: [] }],
			}),
			"utf8",
		);
		return {
			ok: true,
			backend: "local",
			tier: req.tier,
			pageCount: 1,
			imageFiles: [],
		};
	};
}

describe("POST /api/mineru/open-folder", () => {
	it("opens a parse archive folder by cacheKey on loopback and rejects arbitrary path fields or invalid keys", async () => {
		const pdfPath = path.join(home, "allowed", "1706.03762.pdf");
		await fs.writeFile(pdfPath, "%PDF-1.4\n%test\n");
		const prepared = await prepareMineruDocument(
			pdfPath,
			{ enabled: true, tier: "standard" },
			{ executor: stubExecutor("Attention Is All You Need") },
		);
		assert.ok(prepared.ok);
		const archive = await resolveMineruArchiveArtifacts(prepared.cacheKey);
		assert.ok(archive);

		const opened: string[] = [];
		folderOpenerOverride.current = async (dirPath) => {
			opened.push(dirPath);
		};

		// Valid loopback request with { cacheKey }
		const okRes = await openFolderRoute.POST(
			new Request("http://localhost:3000/api/mineru/open-folder", {
				method: "POST",
				headers: { "content-type": "application/json", host: "localhost:3000" },
				body: JSON.stringify({ cacheKey: prepared.cacheKey }),
			}),
		);
		assert.equal(okRes.status, 200);
		const okJson = (await okRes.json()) as { ok: boolean; dirPath?: string };
		assert.equal(okJson.ok, true);
		assert.equal(okJson.dirPath, archive.cacheDir);
		assert.deepEqual(opened, [archive.cacheDir]);

		// Reject arbitrary path fields (even alongside cacheKey)
		for (const badBody of [
			{ dirPath: home },
			{ path: home },
			{ cacheKey: prepared.cacheKey, dirPath: home },
			{ cacheKey: prepared.cacheKey, chatId: "chat_1" },
			{},
		]) {
			const badRes = await openFolderRoute.POST(
				new Request("http://localhost:3000/api/mineru/open-folder", {
					method: "POST",
					headers: { "content-type": "application/json", host: "localhost:3000" },
					body: JSON.stringify(badBody),
				}),
			);
			assert.equal(badRes.status, 400);
			assert.deepEqual(opened, [archive.cacheDir]);
		}

		// Reject invalid or unknown cacheKey
		const invalidKeyRes = await openFolderRoute.POST(
			new Request("http://localhost:3000/api/mineru/open-folder", {
				method: "POST",
				headers: { "content-type": "application/json", host: "localhost:3000" },
				body: JSON.stringify({ cacheKey: "../etc" }),
			}),
		);
		assert.equal(invalidKeyRes.status, 400);

		const missingKeyRes = await openFolderRoute.POST(
			new Request("http://localhost:3000/api/mineru/open-folder", {
				method: "POST",
				headers: { "content-type": "application/json", host: "localhost:3000" },
				body: JSON.stringify({ cacheKey: `${"f".repeat(64)}_standard` }),
			}),
		);
		assert.equal(missingKeyRes.status, 404);
		assert.deepEqual(opened, [archive.cacheDir]);
	});

	it("opens a paper session folder by chatId for both built-in archives and external MinerU dirs/md", async () => {
		const pdfPath = path.join(home, "allowed", "chat-paper.pdf");
		await fs.writeFile(pdfPath, "%PDF-1.4\n%chat\n");
		const prepared = await prepareMineruDocument(
			pdfPath,
			{ enabled: true, tier: "standard" },
			{ executor: stubExecutor("Chat Bound Paper") },
		);
		assert.ok(prepared.ok);
		const archive = await resolveMineruArchiveArtifacts(prepared.cacheKey);
		assert.ok(archive);

		const archiveChat = stores.chatStore.createChat("Archive Paper", "paper", {
			source: { kind: "mineru-cache", cacheKey: prepared.cacheKey },
			status: "ready",
			artifacts: {
				markdownPath: archive.markdownPath,
				pagesJsonPath: archive.pagesJsonPath,
				cacheKey: prepared.cacheKey,
			},
		});

		const extDir = path.join(home, "allowed", "external-mineru");
		await fs.mkdir(extDir, { recursive: true });
		const extMd = path.join(extDir, "full.md");
		await fs.writeFile(extMd, "# External Paper\n\nBody.\n", "utf8");
		const extChat = stores.chatStore.createChat("External Paper", "paper", {
			source: { kind: "mineru-md", sourcePath: extMd },
			status: "ready",
			artifacts: { markdownPath: extMd },
		});

		const teachChat = stores.chatStore.createChat("Regular Teach");

		const opened: string[] = [];
		folderOpenerOverride.current = async (dirPath) => {
			opened.push(dirPath);
		};

		const archiveRes = await openFolderRoute.POST(
			new Request("http://127.0.0.1:3000/api/mineru/open-folder", {
				method: "POST",
				headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
				body: JSON.stringify({ chatId: archiveChat.id }),
			}),
		);
		assert.equal(archiveRes.status, 200);
		assert.deepEqual(await archiveRes.json(), { ok: true, dirPath: archive.cacheDir });

		const extRes = await openFolderRoute.POST(
			new Request("http://[::1]:3000/api/mineru/open-folder", {
				method: "POST",
				headers: { "content-type": "application/json", host: "[::1]:3000" },
				body: JSON.stringify({ chatId: extChat.id }),
			}),
		);
		assert.equal(extRes.status, 200);
		assert.deepEqual(await extRes.json(), { ok: true, dirPath: extDir });
		assert.deepEqual(opened, [archive.cacheDir, extDir]);

		for (const badChatId of [teachChat.id, "chat_missing_999"]) {
			const res = await openFolderRoute.POST(
				new Request("http://localhost:3000/api/mineru/open-folder", {
					method: "POST",
					headers: { "content-type": "application/json", host: "localhost:3000" },
					body: JSON.stringify({ chatId: badChatId }),
				}),
			);
			assert.equal(res.status, 404);
		}
		assert.deepEqual(opened, [archive.cacheDir, extDir]);
	});

	it("enforces loopback/desktop auth, file access policy, and returns fallbackCopy on non-local or OS failure", async () => {
		const pdfPath = path.join(home, "allowed", "policy-paper.pdf");
		await fs.writeFile(pdfPath, "%PDF-1.4\n%policy\n");
		const prepared = await prepareMineruDocument(
			pdfPath,
			{ enabled: true, tier: "standard" },
			{ executor: stubExecutor("Policy Paper") },
		);
		assert.ok(prepared.ok);
		const archive = await resolveMineruArchiveArtifacts(prepared.cacheKey);
		assert.ok(archive);

		const forbiddenDir = path.join(home, "forbidden", "ext-paper");
		await fs.mkdir(forbiddenDir, { recursive: true });
		const forbiddenMd = path.join(forbiddenDir, "full.md");
		await fs.writeFile(forbiddenMd, "# Forbidden\n", "utf8");
		const forbiddenChat = stores.chatStore.createChat("Forbidden Paper", "paper", {
			source: { kind: "mineru-md", sourcePath: forbiddenMd },
			status: "ready",
			artifacts: { markdownPath: forbiddenMd },
		});

		const opened: string[] = [];
		folderOpenerOverride.current = async (dirPath) => {
			opened.push(dirPath);
		};

		// 1. Non-loopback host returns 403 + fallbackCopy: true + dirPath, without spawning OS opener
		const remoteHostRes = await openFolderRoute.POST(
			new Request("http://192.168.1.50:3000/api/mineru/open-folder", {
				method: "POST",
				headers: { "content-type": "application/json", host: "192.168.1.50:3000" },
				body: JSON.stringify({ cacheKey: prepared.cacheKey }),
			}),
		);
		assert.equal(remoteHostRes.status, 403);
		const remoteHostJson = (await remoteHostRes.json()) as {
			ok: boolean;
			fallbackCopy?: boolean;
			dirPath?: string;
			error?: string;
		};
		assert.equal(remoteHostJson.ok, false);
		assert.equal(remoteHostJson.fallbackCopy, true);
		assert.equal(remoteHostJson.dirPath, archive.cacheDir);
		assert.ok(remoteHostJson.error);
		assert.equal(opened.length, 0);

		// 2. Forwarded non-loopback IP also triggers fallbackCopy without spawning
		const forwardedRes = await openFolderRoute.POST(
			new Request("http://localhost:3000/api/mineru/open-folder", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					host: "localhost:3000",
					"x-forwarded-for": "203.0.113.9",
				},
				body: JSON.stringify({ cacheKey: prepared.cacheKey }),
			}),
		);
		assert.equal(forwardedRes.status, 403);
		const forwardedJson = (await forwardedRes.json()) as { ok: boolean; fallbackCopy?: boolean; dirPath?: string };
		assert.equal(forwardedJson.ok, false);
		assert.equal(forwardedJson.fallbackCopy, true);
		assert.equal(forwardedJson.dirPath, archive.cacheDir);
		assert.equal(opened.length, 0);

		// 3. Authenticated desktop request succeeds
		const prevDesktopServer = process.env.LH_DESKTOP_SERVER;
		const prevDesktopSecret = process.env.LH_DESKTOP_API_SECRET;
		const secret = "s".repeat(64);
		process.env.LH_DESKTOP_SERVER = "1";
		process.env.LH_DESKTOP_API_SECRET = secret;
		try {
			const desktopRes = await openFolderRoute.POST(
				new Request("http://127.0.0.1:4123/api/mineru/open-folder", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						host: "127.0.0.1:4123",
						"x-learnharness-desktop": secret,
					},
					body: JSON.stringify({ cacheKey: prepared.cacheKey }),
				}),
			);
			assert.equal(desktopRes.status, 200);
			assert.deepEqual(opened, [archive.cacheDir]);
		} finally {
			if (prevDesktopServer === undefined) delete process.env.LH_DESKTOP_SERVER;
			else process.env.LH_DESKTOP_SERVER = prevDesktopServer;
			if (prevDesktopSecret === undefined) delete process.env.LH_DESKTOP_API_SECRET;
			else process.env.LH_DESKTOP_API_SECRET = prevDesktopSecret;
		}

		// 4. Restricted file access policy blocks disallowed external dir (no fallbackCopy)
		settingsStore.writeSettings({
			version: 1,
			agent: {
				fileAccess: {
					restricted: true,
					folders: [path.join(home, "allowed")],
				},
			},
		});
		const policyBlockedRes = await openFolderRoute.POST(
			new Request("http://localhost:3000/api/mineru/open-folder", {
				method: "POST",
				headers: { "content-type": "application/json", host: "localhost:3000" },
				body: JSON.stringify({ chatId: forbiddenChat.id }),
			}),
		);
		assert.equal(policyBlockedRes.status, 403);
		const policyBlockedJson = (await policyBlockedRes.json()) as { ok: boolean; fallbackCopy?: boolean };
		assert.equal(policyBlockedJson.ok, false);
		assert.equal(policyBlockedJson.fallbackCopy, undefined);

		// Authorized archive under restricted mode still succeeds
		const policyAllowedRes = await openFolderRoute.POST(
			new Request("http://localhost:3000/api/mineru/open-folder", {
				method: "POST",
				headers: { "content-type": "application/json", host: "localhost:3000" },
				body: JSON.stringify({ cacheKey: prepared.cacheKey }),
			}),
		);
		assert.equal(policyAllowedRes.status, 200);

		// 5. OS launcher failure returns fallbackCopy: true + dirPath
		folderOpenerOverride.current = async () => {
			throw new Error("spawn explorer.exe ENOENT");
		};
		const failRes = await openFolderRoute.POST(
			new Request("http://localhost:3000/api/mineru/open-folder", {
				method: "POST",
				headers: { "content-type": "application/json", host: "localhost:3000" },
				body: JSON.stringify({ cacheKey: prepared.cacheKey }),
			}),
		);
		assert.equal(failRes.status, 500);
		const failJson = (await failRes.json()) as {
			ok: boolean;
			fallbackCopy?: boolean;
			dirPath?: string;
			error?: string;
		};
		assert.equal(failJson.ok, false);
		assert.equal(failJson.fallbackCopy, true);
		assert.equal(failJson.dirPath, archive.cacheDir);
		assert.match(failJson.error ?? "", /ENOENT/);
	});
});

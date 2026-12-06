import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-obsidian-sync-test-"));
const TMP_DATA = path.join(TMP_ROOT, "data");
const TMP_AUTH = path.join(TMP_ROOT, "auth.json");
const TMP_VAULT = path.join(TMP_ROOT, "vault");
fs.mkdirSync(TMP_DATA, { recursive: true });
fs.mkdirSync(TMP_VAULT, { recursive: true });
fs.writeFileSync(TMP_AUTH, "{}", "utf-8");

process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = TMP_AUTH;

import {
	CURRENT_SETTINGS_VERSION,
	FACTORY_SETTINGS,
	resolveSettings,
	sanitizeUserSettings,
} from "../src/core/index.ts";

after(() => {
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function assertZeroDanglingLinks(rootDir: string) {
	const mdFiles: string[] = [];
	const walk = (dir: string) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile() && entry.name.endsWith(".md")) mdFiles.push(full);
		}
	};
	walk(rootDir);

	const fileContents = new Map<string, string>();
	for (const abs of mdFiles) {
		const relNoExt = path.relative(rootDir, abs).split(path.sep).join("/").replace(/\.md$/i, "");
		fileContents.set(relNoExt, fs.readFileSync(abs, "utf-8"));
	}

	for (const [relNoExt, content] of fileContents.entries()) {
		// Match Obsidian wikilinks [[target]] or [[target|alias]] or [[target\|alias]]
		const linkRe = /\[\[([^\]|\\]+)(?:\\?\|[^\]]*)?\]\]/g;
		for (const match of content.matchAll(linkRe)) {
			const rawTarget = match[1]!.trim();
			const hashIdx = rawTarget.indexOf("#");
			const targetNote = hashIdx === -1 ? rawTarget : rawTarget.slice(0, hashIdx);
			const targetAnchor = hashIdx === -1 ? "" : rawTarget.slice(hashIdx + 1);

			// Resource embeds / attachments (e.g. 资源/foo.png) and JSON Canvas boards (*.canvas)
			if (targetNote.startsWith("资源/") || targetNote.toLowerCase().endsWith(".canvas")) {
				const resAbs = path.join(rootDir, ...targetNote.split("/"));
				assert.ok(fs.existsSync(resAbs), `Dangling resource/canvas link [[${rawTarget}]] in ${relNoExt}`);
				continue;
			}

			const resolvedNote = targetNote === "" ? relNoExt : targetNote;
			const targetContent = fileContents.get(resolvedNote);
			assert.ok(targetContent !== undefined, `Dangling note link [[${rawTarget}]] in ${relNoExt}`);

			if (targetAnchor.startsWith("^")) {
				assert.ok(
					targetContent.includes(targetAnchor),
					`Dangling block anchor [[${rawTarget}]] in ${relNoExt}`,
				);
			}
		}
	}
}

describe("Obsidian settings schema & sanitizer (Ticket 02)", () => {
	it("resolves old settings records without obsidian section to factory defaults", () => {
		const sanitized = sanitizeUserSettings({ version: 1, general: { autoUpdate: false } });
		assert.ok(sanitized);
		assert.equal(sanitized.obsidian, undefined);
		const effective = resolveSettings(sanitized);
		assert.equal(effective.obsidian.vaultPath, "");
		assert.equal(effective.obsidian.rootFolder, "LearnHarness");
	});

	it("preserves valid obsidian settings and drops invalid fields without throwing", () => {
		const sanitized = sanitizeUserSettings({
			version: CURRENT_SETTINGS_VERSION,
			obsidian: {
				vaultPath: "  /tmp/MyVault  ",
				rootFolder: "StudyNotes",
			},
			futureField: { keep: true },
		});
		assert.ok(sanitized);
		assert.deepEqual(sanitized.obsidian, {
			vaultPath: "/tmp/MyVault",
			rootFolder: "StudyNotes",
		});
		assert.deepEqual(sanitized.futureField, { keep: true });

		const bad = sanitizeUserSettings({
			version: 1,
			obsidian: {
				vaultPath: 123,
				rootFolder: "../escape",
			},
		});
		assert.ok(bad);
		assert.deepEqual(bad.obsidian, {});
		assert.equal(FACTORY_SETTINGS.obsidian.rootFolder, "LearnHarness");
	});
});

describe("Obsidian settings route & path security validation (Ticket 02)", () => {
	it("saves obsidian settings via PUT /api/settings/obsidian and rejects invalid rootFolder", async () => {
		const { PUT } = await import("../app/api/settings/[section]/route.ts");
		const { GET } = await import("../app/api/settings/route.ts");

		const badRes = await PUT(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: TMP_VAULT, rootFolder: "../outside" }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);
		assert.equal(badRes.status, 400);

		const okRes = await PUT(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: TMP_VAULT, rootFolder: "LearnHarness" }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);
		assert.equal(okRes.status, 200);

		const getRes = await GET();
		assert.equal(getRes.status, 200);
		const json = (await getRes.json()) as { settings: { obsidian?: { vaultPath?: string; rootFolder?: string } } };
		assert.equal(json.settings.obsidian?.vaultPath, TMP_VAULT);
		assert.equal(json.settings.obsidian?.rootFolder, "LearnHarness");
	});

	it("validates vault path existence, writability, and rejects sensitive/credential paths", async () => {
		const { POST } = await import("../app/api/obsidian/validate/route.ts");

		const validRes = await POST(
			new Request("http://localhost:3000/api/obsidian/validate", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: TMP_VAULT, rootFolder: "LearnHarness" }),
			}),
		);
		assert.equal(validRes.status, 200);
		const validJson = (await validRes.json()) as { ok: boolean; targetDir: string };
		assert.equal(validJson.ok, true);
		assert.equal(validJson.targetDir, path.join(TMP_VAULT, "LearnHarness"));

		const missingRes = await POST(
			new Request("http://localhost:3000/api/obsidian/validate", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: path.join(TMP_ROOT, "does-not-exist"), rootFolder: "LearnHarness" }),
			}),
		);
		assert.equal(missingRes.status, 400);

		const sshRes = await POST(
			new Request("http://localhost:3000/api/obsidian/validate", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: path.join(os.homedir(), ".ssh"), rootFolder: "LearnHarness" }),
			}),
		);
		assert.equal(sshRes.status, 403);

		const authRes = await POST(
			new Request("http://localhost:3000/api/obsidian/validate", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: TMP_AUTH, rootFolder: "LearnHarness" }),
			}),
		);
		assert.equal(authRes.status, 403);
	});
});

describe("Obsidian open folder & obsidian:// URI route (Ticket 02)", () => {
	it("enforces loopback/desktop auth and invokes folderOpenerOverride for folder and obsidian:// URI", async () => {
		const { PUT } = await import("../app/api/settings/[section]/route.ts");
		const { POST } = await import("../app/api/obsidian/open/route.ts");
		const { folderOpenerOverride } = await import("../src/server/index.ts");

		await PUT(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: TMP_VAULT, rootFolder: "LearnHarness" }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);

		const opened: string[] = [];
		const prevOpener = folderOpenerOverride.current;
		folderOpenerOverride.current = async (target) => {
			opened.push(target);
		};

		try {
			// Non-loopback host should be rejected with 403
			const remoteRes = await POST(
				new Request("http://evil.example.com/api/obsidian/open", {
					method: "POST",
					headers: { "content-type": "application/json", host: "evil.example.com" },
					body: JSON.stringify({ action: "folder" }),
				}),
			);
			assert.equal(remoteRes.status, 403);

			// Forwarded non-loopback IP should be rejected with 403
			const fwdRes = await POST(
				new Request("http://127.0.0.1:3000/api/obsidian/open", {
					method: "POST",
					headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.5" },
					body: JSON.stringify({ action: "folder" }),
				}),
			);
			assert.equal(fwdRes.status, 403);

			// Valid loopback folder open
			const folderRes = await POST(
				new Request("http://127.0.0.1:3000/api/obsidian/open", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ action: "folder" }),
				}),
			);
			assert.equal(folderRes.status, 200);
			assert.equal(opened.length, 1);
			assert.equal(opened[0], path.join(TMP_VAULT, "LearnHarness"));

			// Valid loopback obsidian:// URI open
			const uriRes = await POST(
				new Request("http://127.0.0.1:3000/api/obsidian/open", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ action: "obsidian", relativePath: "未分类/测试会话.md" }),
				}),
			);
			assert.equal(uriRes.status, 200);
			assert.equal(opened.length, 2);
			assert.ok(opened[1]!.startsWith("obsidian://open?"));
			assert.ok(opened[1]!.includes(`vault=${encodeURIComponent(path.basename(TMP_VAULT))}`));
			assert.ok(opened[1]!.includes(encodeURIComponent("LearnHarness/未分类/测试会话.md")));

			// Omitted relativePath with action=obsidian defaults to root overview note 00-总览索引.md
			const defaultUriRes = await POST(
				new Request("http://127.0.0.1:3000/api/obsidian/open", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ action: "obsidian" }),
				}),
			);
			assert.equal(defaultUriRes.status, 200);
			assert.equal(opened.length, 3);
			assert.ok(opened[2]!.startsWith("obsidian://open?"));
			assert.ok(opened[2]!.includes(encodeURIComponent("LearnHarness/00-总览索引.md")));
		} finally {
			folderOpenerOverride.current = prevOpener;
		}
	});
});

describe("Obsidian baseline incremental sync, YAML merge, annotations & conflict protection (Ticket 02)", () => {
	it("mirrors nested folders (skipping empty), writes manifest, skips unchanged, merges YAML/notes, and protects managed-region conflicts", async () => {
		const { PUT } = await import("../app/api/settings/[section]/route.ts");
		const { POST: syncPost } = await import("../app/api/obsidian/sync/route.ts");
		const { stores } = await import("../src/server/index.ts");

		// Clean vault & configure
		const syncVault = path.join(TMP_ROOT, "sync-vault");
		fs.mkdirSync(syncVault, { recursive: true });
		await PUT(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: syncVault, rootFolder: "LearnHarness" }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);

		const teachMsg = {
			id: "m1",
			role: "assistant" as const,
			api: "openai-responses" as const,
			provider: "openai",
			model: "gpt-4o",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop" as const,
			timestamp: Date.now(),
			content: [{ type: "text" as const, text: "特征值是线性变换的不变缩放因子。" }],
		};

		const teachChat = stores.chatStore.createChat("特征值与特征向量");
		stores.chatStore.saveMessages(teachChat.id, [teachMsg]);

		const practiceChat = stores.chatStore.createChat("矩阵乘法练习", "practice");
		stores.chatStore.saveMessages(practiceChat.id, [
			{
				...teachMsg,
				id: "pm1",
				content: [{ type: "text" as const, text: "请计算两阶矩阵乘积。" }],
			},
		]);

		// Create nested folders + an empty folder
		stores.sourceOrganizationStore.write({
			version: 1,
			folders: [
				{ id: "f-math", name: "数学", parentId: null, createdAt: "2026-12-06T00:00:00Z" },
				{ id: "f-linalg", name: "线性代数", parentId: "f-math", createdAt: "2026-12-06T00:00:00Z" },
				{ id: "f-empty", name: "空文件夹", parentId: null, createdAt: "2026-12-06T00:00:00Z" },
			],
			placements: {
				[teachChat.id]: { folderId: "f-linalg" },
			},
		});

		// 1. First sync
		const res1 = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(res1.status, 200);
		const report1 = (await res1.json()) as {
			ok: boolean;
			created: Array<{ lhId: string; relativePath: string }>;
			updated: Array<{ lhId: string; relativePath: string }>;
			skipped: Array<{ lhId: string; relativePath: string }>;
			conflicts: Array<{ lhId: string; relativePath: string }>;
		};
		assert.equal(report1.ok, true);
		assert.equal(report1.created.filter((i) => i.lhId.startsWith("chat:")).length, 2);
		assert.ok(report1.created.some((i) => i.lhId === "index:root"));
		assert.equal(report1.updated.length, 0);
		assert.equal(report1.skipped.length, 0);
		assert.equal(report1.conflicts.length, 0);

		const targetRoot = path.join(syncVault, "LearnHarness");
		const teachFile = path.join(targetRoot, "数学", "线性代数", "特征值与特征向量.md");
		const practiceFile = path.join(targetRoot, "未分类", "矩阵乘法练习.md");
		assert.equal(fs.existsSync(teachFile), true);
		assert.equal(fs.existsSync(practiceFile), true);
		assert.equal(fs.existsSync(path.join(targetRoot, "空文件夹")), false, "empty folder must not be created");
		assert.equal(fs.existsSync(path.join(TMP_DATA, "obsidian-sync-manifest.json")), true);

		const initialTeachContent = fs.readFileSync(teachFile, "utf-8");
		assert.ok(initialTeachContent.includes(`lh_id: "chat:${teachChat.id}"`));
		assert.ok(initialTeachContent.includes("lh_source: LearnHarness"));
		assert.ok(initialTeachContent.includes("<!-- lh:managed:start -->"));
		assert.ok(initialTeachContent.includes("<!-- lh:managed:end -->"));
		assert.ok(initialTeachContent.includes("## 我的笔记"));

		// 2. Repeat sync with no changes -> skipped, zero disk write
		const statBefore = fs.statSync(teachFile);
		const res2 = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(res2.status, 200);
		const report2 = (await res2.json()) as typeof report1;
		assert.equal(report2.created.length, 0);
		assert.equal(report2.updated.length, 0);
		assert.equal(report2.skipped.filter((i) => i.lhId.startsWith("chat:")).length, 2);
		assert.equal(fs.statSync(teachFile).mtimeMs, statBefore.mtimeMs);

		// 3. Add custom YAML properties, extra tags/aliases, and personal notes; then update chat in LearnHarness
		const annotated = initialTeachContent
			.replace(
				`lh_id: "chat:${teachChat.id}"`,
				`lh_id: "chat:${teachChat.id}"\nreview_status: mastered\naliases:\n  - Eigenvalue Note\ntags:\n  - custom/important`,
			)
			.replace("## 我的笔记", "## 我的笔记\n\n这是我在 Obsidian 写的个人批注！");
		fs.writeFileSync(teachFile, annotated, "utf-8");

		stores.chatStore.saveMessages(teachChat.id, [
			teachMsg,
			{
				...teachMsg,
				id: "m2",
				content: [{ type: "text" as const, text: "新增一轮几何意义讲解。" }],
			},
		]);

		const res3 = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(res3.status, 200);
		const report3 = (await res3.json()) as typeof report1;
		assert.equal(report3.updated.filter((i) => i.lhId.startsWith("chat:")).length, 1);
		assert.equal(report3.skipped.filter((i) => i.lhId.startsWith("chat:")).length, 1);

		const afterUpdate = fs.readFileSync(teachFile, "utf-8");
		assert.ok(afterUpdate.includes("新增一轮几何意义讲解。"));
		assert.ok(afterUpdate.includes("review_status: mastered"));
		assert.ok(afterUpdate.includes("Eigenvalue Note"));
		assert.ok(afterUpdate.includes("custom/important"));
		assert.ok(afterUpdate.includes("这是我在 Obsidian 写的个人批注！"));

		// 4. Edit inside managed region on disk -> conflict!
		const conflicted = afterUpdate.replace("新增一轮几何意义讲解。", "用户在托管区内手改的内容");
		fs.writeFileSync(teachFile, conflicted, "utf-8");

		const res4 = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(res4.status, 200);
		const report4 = (await res4.json()) as typeof report1;
		assert.equal(report4.conflicts.length, 1);
		assert.equal(report4.conflicts[0]!.lhId, `chat:${teachChat.id}`);
		assert.ok(fs.readFileSync(teachFile, "utf-8").includes("用户在托管区内手改的内容"), "conflict must not overwrite");

		// 5. Force refresh managed region -> updates managed region, preserves YAML & 我的笔记
		const res5 = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all", forceRefreshIds: [`chat:${teachChat.id}`] }),
			}),
		);
		assert.equal(res5.status, 200);
		const report5 = (await res5.json()) as typeof report1;
		assert.equal(report5.conflicts.length, 0);
		assert.equal(report5.updated.length, 1);

		const afterForce = fs.readFileSync(teachFile, "utf-8");
		assert.ok(!afterForce.includes("用户在托管区内手改的内容"));
		assert.ok(afterForce.includes("新增一轮几何意义讲解。"));
		assert.ok(afterForce.includes("review_status: mastered"));
		assert.ok(afterForce.includes("这是我在 Obsidian 写的个人批注！"));
	});

	it("materializes rich learning records, weak-point tags, sideChats, base-inlined SVGs, and offline HTML demos into 资源/ (Ticket 04)", async () => {
		const { PUT: putSettings } = await import("../app/api/settings/[section]/route.ts");
		const { POST: syncPost } = await import("../app/api/obsidian/sync/route.ts");
		const { stores } = await import("../src/server/stores.ts");

		await putSettings(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: TMP_VAULT, rootFolder: "LearnHarness" }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);

		const { createHash } = await import("node:crypto");
		const fakePngBytes = Buffer.from("e2e-png-payload");
		const fakePngB64 = fakePngBytes.toString("base64");
		const snapId = createHash("sha256").update(fakePngBytes).digest("hex");
		const richChat = stores.chatStore.createChat("富媒体离线复习");
		stores.chatStore.saveTree(richChat.id, {
			version: 1,
			nodes: [{ id: "optics-1", title: "双缝干涉" }],
			edges: [],
		});
		stores.chatStore.saveImageSnapshot(richChat.id, snapId, {
			mimeType: "image/png",
			data: fakePngB64,
			width: 120,
			height: 90,
		});
		stores.chatStore.updateSideChats(richChat.id, () => [
			{
				id: "sc-e2e",
				open: false,
				createdAt: "2026-12-06T00:01:00.000Z",
				anchor: {
					messageId: "m-teach-1",
					partId: "m-teach-1-t0",
					blockIndex: 0,
					blockText: "光程差公式为 \\(\\Delta = d \\sin\\theta\\)。",
				},
				messages: [
					{ id: "u-e2e", role: "user", text: "小角近似什么时候成立？", at: "2026-12-06T00:01:00.000Z" },
					{ id: "a-e2e", role: "assistant", text: "当 \\(\\theta \\ll 1\\) 弧度时成立。", at: "2026-12-06T00:01:05.000Z" },
				],
			},
		]);
		stores.chatStore.saveMessages(richChat.id, [
				{
					id: "m-teach-1",
					role: "assistant",
					api: "openai-responses",
					provider: "openai",
					model: "gpt-4o",
					usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop",
					timestamp: 1000,
					content: [
						{ type: "text", text: "光程差公式为 \\(\\Delta = d \\sin\\theta\\)。" },
						{
							type: "toolCall",
							id: "call_q_e2e",
							name: "quiz",
							arguments: {
								type: "check",
								nodeId: "optics-1",
								question: "明条纹条件是什么？",
								options: [
									{ value: "a", label: "\\(\\Delta = k\\lambda\\)" },
									{ value: "b", label: "\\(\\Delta = (k+1/2)\\lambda\\)" },
								],
								correctAnswer: "a",
								explanation: "整数倍波长相长干涉。",
							},
						},
					],
				},
				{
					id: "m-quiz-res",
					role: "toolResult",
					toolCallId: "call_q_e2e",
					toolName: "quiz",
					isError: false,
					timestamp: 1001,
					content: [{ type: "text", text: "Incorrect" }],
					details: { questionText: "明条纹条件是什么？", correct: false, answers: ["b"] },
				},
				{
					id: "m-vis-res",
					role: "toolResult",
					toolCallId: "call_v_e2e",
					toolName: "visual",
					isError: false,
					timestamp: 1002,
					content: [{ type: "text", text: "visual" }],
					details: {
						svg: '<svg xmlns="http://www.w3.org/2000/svg"><image href="learner-image" width="120" height="90"/></svg>',
						image: { path: "/tmp/exp.png", snapshotId: snapId },
					},
				},
				{
					id: "m-demo-res",
					role: "toolResult",
					toolCallId: "call_d_e2e",
					toolName: "demo",
					isError: false,
					timestamp: 1003,
					content: [{ type: "text", text: "demo" }],
					details: {
						title: "双缝干涉模拟器",
						html: "<!doctype html><html><head></head><body><div id='sim'></div></body></html>",
						tested: true,
						kits: ["katex", "lh-visual-kit"],
						notes: "离线可交互",
					},
				},
			]);

		const res = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(res.status, 200);

		const targetDir = path.join(TMP_VAULT, "LearnHarness");
		const notePath = path.join(targetDir, "未分类", "富媒体离线复习.md");
		assert.ok(fs.existsSync(notePath));
		const noteContent = fs.readFileSync(notePath, "utf-8");

		assert.ok(noteContent.includes("lh/薄弱点"));
		assert.ok(noteContent.includes("lh/主题/未分类"));
		assert.ok(noteContent.includes("## 薄弱点汇总"));
		assert.ok(noteContent.includes("[[#^weak-1|"));
		assert.ok(noteContent.includes("> [!note]- 侧边追问：小角近似什么时候成立？"));
		assert.ok(noteContent.includes("> [!tip]- 参考答案、解析与历史作答"));
		assert.ok(noteContent.includes("^msg-m-teach-1"));
		assert.ok(noteContent.includes("$\\Delta = d \\sin\\theta$"));

		const assetsDir = path.join(targetDir, "资源");
		assert.ok(fs.existsSync(assetsDir));
		const assetFiles = fs.readdirSync(assetsDir);
		const svgFile = assetFiles.find((f) => f.endsWith(".svg"));
		const htmlFile = assetFiles.find((f) => f.endsWith(".html"));
		assert.ok(svgFile, "SVG asset must be materialized in 资源/");
		assert.ok(htmlFile, "HTML demo asset must be materialized in 资源/");

		const svgText = fs.readFileSync(path.join(assetsDir, svgFile!), "utf-8");
		assert.ok(svgText.includes(`data:image/png;base64,${fakePngB64}`), "SVG must inline base image");

		const htmlText = fs.readFileSync(path.join(assetsDir, htmlFile!), "utf-8");
		assert.ok(htmlText.includes('data-lh-kit="katex"'));
		assert.ok(htmlText.includes('data-lh-kit="lh-visual-kit"'));
		assert.ok(!/<script[^>]+src=["']https?:\/\//i.test(htmlText), "offline HTML must have zero external CDN scripts");
		assert.ok(!/<link[^>]+href=["']https?:\/\//i.test(htmlText), "offline HTML must have zero external CDN links");
	});
});

describe("Obsidian autoSync settings (Ticket 03)", () => {
	it("defaults autoSync to false, sanitizes invalid values, and persists via PUT /api/settings/obsidian", async () => {
		const resolved = resolveSettings(sanitizeUserSettings({ version: 1 }));
		assert.equal((resolved.obsidian as { autoSync?: boolean }).autoSync, false);

		const sanitized = sanitizeUserSettings({
			version: CURRENT_SETTINGS_VERSION,
			obsidian: { vaultPath: TMP_VAULT, rootFolder: "LearnHarness", autoSync: true },
		});
		assert.equal((sanitized?.obsidian as { autoSync?: boolean })?.autoSync, true);

		const bad = sanitizeUserSettings({
			version: CURRENT_SETTINGS_VERSION,
			obsidian: { vaultPath: TMP_VAULT, autoSync: "yes" as unknown as boolean },
		});
		assert.equal((bad?.obsidian as { autoSync?: boolean })?.autoSync, undefined);

		const { PUT } = await import("../app/api/settings/[section]/route.ts");
		const { GET } = await import("../app/api/settings/route.ts");
		const badRes = await PUT(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: TMP_VAULT, autoSync: "yes" }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);
		assert.equal(badRes.status, 400);

		const okRes = await PUT(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: TMP_VAULT, rootFolder: "LearnHarness", autoSync: true }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);
		assert.equal(okRes.status, 200);

		const getRes = await GET();
		const json = (await getRes.json()) as { settings: { obsidian?: { autoSync?: boolean } } };
		assert.equal(json.settings.obsidian?.autoSync, true);
	});
});

describe("Obsidian includePaperPdf settings (Ticket 05)", () => {
	it("defaults includePaperPdf to false, sanitizes invalid values, and persists via PUT /api/settings/obsidian", async () => {
		const resolved = resolveSettings(sanitizeUserSettings({ version: 1 }));
		assert.equal(resolved.obsidian.includePaperPdf, false);

		const sanitized = sanitizeUserSettings({
			version: CURRENT_SETTINGS_VERSION,
			obsidian: { vaultPath: TMP_VAULT, rootFolder: "LearnHarness", includePaperPdf: true },
		});
		assert.equal(sanitized?.obsidian?.includePaperPdf, true);

		const bad = sanitizeUserSettings({
			version: CURRENT_SETTINGS_VERSION,
			obsidian: { vaultPath: TMP_VAULT, includePaperPdf: "yes" as unknown as boolean },
		});
		assert.equal(bad?.obsidian?.includePaperPdf, undefined);

		const { PUT } = await import("../app/api/settings/[section]/route.ts");
		const { GET } = await import("../app/api/settings/route.ts");
		const badRes = await PUT(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: TMP_VAULT, includePaperPdf: "true" }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);
		assert.equal(badRes.status, 400);

		const okRes = await PUT(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: TMP_VAULT, rootFolder: "LearnHarness", includePaperPdf: true }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);
		assert.equal(okRes.status, 200);

		const getRes = await GET();
		const json = (await getRes.json()) as { settings: { obsidian?: { includePaperPdf?: boolean } } };
		assert.equal(json.settings.obsidian?.includePaperPdf, true);

		// Reset back to false
		await PUT(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: TMP_VAULT, rootFolder: "LearnHarness", includePaperPdf: false }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);
	});
});

describe("Obsidian dual-side move tracking, unmanaged preservation & collision avoidance (Ticket 03)", () => {
	it("migrates folders/chats on LearnHarness changes, preserves unmanaged files, cleans empty dirs, respects Obsidian-side moves, and avoids collisions", async () => {
		const { stores } = await import("../src/server/stores.ts");
		const { PUT: putSettings } = await import("../app/api/settings/[section]/route.ts");
		const { POST: syncPost } = await import("../app/api/obsidian/sync/route.ts");

		// Reset vault target dir for clean test
		const vaultDir = path.join(TMP_ROOT, "vault-moves");
		fs.mkdirSync(vaultDir, { recursive: true });
		await putSettings(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: vaultDir, rootFolder: "LearnHarness", autoSync: false }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);

		const c1 = stores.chatStore.createChat("定积分");
		const c2 = stores.chatStore.createChat("矩阵论");
		const c3 = stores.chatStore.createChat("临时笔记");
		const msg = {
			id: "m1",
			role: "assistant" as const,
			content: [{ type: "text" as const, text: "初始内容。" }],
			api: "openai-responses" as const,
			provider: "openai" as const,
			model: "gpt-test",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop" as const,
			timestamp: Date.now(),
		};
		stores.chatStore.saveMessages(c1.id, [msg]);
		stores.chatStore.saveMessages(c2.id, [msg]);
		stores.chatStore.saveMessages(c3.id, [msg]);

		stores.sourceOrganizationStore.write({
			version: 1,
			folders: [
				{ id: "f-math", name: "数学", parentId: null, createdAt: "2026-12-06T00:00:00Z" },
				{ id: "f-calc", name: "微积分", parentId: "f-math", createdAt: "2026-12-06T00:00:00Z" },
				{ id: "f-temp", name: "临时目录", parentId: null, createdAt: "2026-12-06T00:00:00Z" },
				{ id: "f-alg", name: "代数", parentId: null, createdAt: "2026-12-06T00:00:00Z" },
			],
			placements: {
				[c1.id]: { folderId: "f-calc" },
				[c2.id]: { folderId: "f-math" },
				[c3.id]: { folderId: "f-temp" },
			},
		});

		// 1. Initial sync
		const res1 = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(res1.status, 200);

		const targetRoot = path.join(vaultDir, "LearnHarness");
		assert.ok(fs.existsSync(path.join(targetRoot, "数学", "微积分", "定积分.md")));
		assert.ok(fs.existsSync(path.join(targetRoot, "数学", "矩阵论.md")));
		assert.ok(fs.existsSync(path.join(targetRoot, "临时目录", "临时笔记.md")));

		// Put unmanaged file in 数学/微积分
		const unmanagedFile = path.join(targetRoot, "数学", "微积分", "我的草稿.txt");
		fs.writeFileSync(unmanagedFile, "keep me", "utf-8");

		// 2. LearnHarness side changes: nest 数学 under 理科, rename 微积分 -> 高等微积分, move c2 & c3 to 代数
		stores.sourceOrganizationStore.write({
			version: 1,
			folders: [
				{ id: "f-sci", name: "理科", parentId: null, createdAt: "2026-12-06T00:00:00Z" },
				{ id: "f-math", name: "数学", parentId: "f-sci", createdAt: "2026-12-06T00:00:00Z" },
				{ id: "f-calc", name: "高等微积分", parentId: "f-math", createdAt: "2026-12-06T00:00:00Z" },
				{ id: "f-temp", name: "临时目录", parentId: null, createdAt: "2026-12-06T00:00:00Z" },
				{ id: "f-alg", name: "代数", parentId: null, createdAt: "2026-12-06T00:00:00Z" },
			],
			placements: {
				[c1.id]: { folderId: "f-calc" },
				[c2.id]: { folderId: "f-alg" },
				[c3.id]: { folderId: "f-alg" },
			},
		});

		const res2 = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(res2.status, 200);

		// Migrated to new paths
		assert.ok(fs.existsSync(path.join(targetRoot, "理科", "数学", "高等微积分", "定积分.md")));
		assert.ok(fs.existsSync(path.join(targetRoot, "代数", "矩阵论.md")));
		assert.ok(fs.existsSync(path.join(targetRoot, "代数", "临时笔记.md")));

		// Old managed files removed from old paths
		assert.ok(!fs.existsSync(path.join(targetRoot, "数学", "微积分", "定积分.md")));
		assert.ok(!fs.existsSync(path.join(targetRoot, "数学", "矩阵论.md")));
		assert.ok(!fs.existsSync(path.join(targetRoot, "临时目录", "临时笔记.md")));

		// Unmanaged file preserved, and non-empty dir kept; truly empty 临时目录 cleaned up
		assert.equal(fs.readFileSync(unmanagedFile, "utf-8"), "keep me");
		assert.ok(!fs.existsSync(path.join(targetRoot, "临时目录")), "truly empty old dir should be removed");

		// 3. Obsidian-side manual move/rename when LearnHarness side is unchanged
		const customDir = path.join(targetRoot, "我的整理");
		fs.mkdirSync(customDir, { recursive: true });
		const obsidianMovedPath = path.join(customDir, "线性代数-矩阵论.md");
		fs.renameSync(path.join(targetRoot, "代数", "矩阵论.md"), obsidianMovedPath);

		// Update c2 in LearnHarness
		stores.chatStore.saveMessages(c2.id, [
			msg,
			{ ...msg, id: "m2", content: [{ type: "text" as const, text: "原地更新的新讲解。" }] },
		]);

		const res3 = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(res3.status, 200);

		assert.ok(fs.existsSync(obsidianMovedPath), "Obsidian-moved file must stay at user path");
		assert.ok(!fs.existsSync(path.join(targetRoot, "代数", "矩阵论.md")), "must not move back or duplicate");
		assert.ok(fs.readFileSync(obsidianMovedPath, "utf-8").includes("原地更新的新讲解。"));

		// 4. Same-directory filename collision on scoped sync
		const occupier = path.join(targetRoot, "代数", "碰撞测试.md");
		fs.writeFileSync(occupier, "# Other user note\n", "utf-8");
		const c4 = stores.chatStore.createChat("碰撞测试");
		stores.chatStore.saveMessages(c4.id, [msg]);
		const orgNow = stores.sourceOrganizationStore.read();
		stores.sourceOrganizationStore.write({
			...orgNow,
			placements: { ...orgNow.placements, [c4.id]: { folderId: "f-alg" } },
		});

		const res4 = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "chat", targetId: c4.id }),
			}),
		);
		assert.equal(res4.status, 200);
		assert.equal(fs.readFileSync(occupier, "utf-8"), "# Other user note\n", "must not overwrite existing note");
		const expectedSafeName = `碰撞测试-${c4.id.slice(0, 6)}.md`;
		assert.ok(fs.existsSync(path.join(targetRoot, "代数", expectedSafeName)), "should use deterministic suffix");
	});
});

describe("Obsidian non-destructive archival, scoped sync & autoSync trigger (Ticket 03)", () => {
	it("never deletes Vault files when a chat is deleted, marks archival metadata & reports it", async () => {
		const { stores } = await import("../src/server/stores.ts");
		const { PUT: putSettings } = await import("../app/api/settings/[section]/route.ts");
		const { POST: syncPost } = await import("../app/api/obsidian/sync/route.ts");

		const vaultDir = path.join(TMP_ROOT, "vault-archive");
		fs.mkdirSync(vaultDir, { recursive: true });
		await putSettings(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: vaultDir, rootFolder: "LearnHarness", autoSync: false }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);

		const chat = stores.chatStore.createChat("待归档会话");
		stores.chatStore.saveMessages(chat.id, [
			{
				id: "m1",
				role: "assistant",
				content: [{ type: "text", text: "重要学习记录。" }],
				api: "openai-responses",
				provider: "openai",
				model: "gpt-test",
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
				timestamp: Date.now(),
			},
		]);

		await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "chat", targetId: chat.id }),
			}),
		);

		const notePath = path.join(vaultDir, "LearnHarness", "未分类", "待归档会话.md");
		assert.ok(fs.existsSync(notePath));
		fs.writeFileSync(notePath, fs.readFileSync(notePath, "utf-8").replace("## 我的笔记", "## 我的笔记\n\n永久保留的复习心得"), "utf-8");

		// Delete chat in LearnHarness
		stores.chatStore.deleteChat(chat.id);

		const res = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(res.status, 200);
		const report = (await res.json()) as { archived: Array<{ lhId: string; relativePath: string }> };
		assert.ok(report.archived.some((a) => a.lhId === `chat:${chat.id}`), "deleted chat should be reported in archived");
		assert.ok(fs.existsSync(notePath), "Vault file must NEVER be physically deleted");
		const after = fs.readFileSync(notePath, "utf-8");
		assert.ok(after.includes("lh_archived: true"));
		assert.ok(after.includes("lh/已归档"));
		assert.ok(after.includes("永久保留的复习心得"));
	});

	it("supports recursive folder-scoped sync and single-chat sync without touching unrelated folders", async () => {
		const { stores } = await import("../src/server/stores.ts");
		const { PUT: putSettings } = await import("../app/api/settings/[section]/route.ts");
		const { POST: syncPost } = await import("../app/api/obsidian/sync/route.ts");

		const vaultDir = path.join(TMP_ROOT, "vault-scoped");
		fs.mkdirSync(vaultDir, { recursive: true });
		await putSettings(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: vaultDir, rootFolder: "LearnHarness", autoSync: false }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);

		const cParent = stores.chatStore.createChat("父目录会话");
		const cChild = stores.chatStore.createChat("子目录会话");
		const cOther = stores.chatStore.createChat("无关目录会话");
		const msg = {
			id: "m1",
			role: "assistant" as const,
			content: [{ type: "text" as const, text: "内容。" }],
			api: "openai-responses" as const,
			provider: "openai" as const,
			model: "gpt-test",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop" as const,
			timestamp: Date.now(),
		};
		stores.chatStore.saveMessages(cParent.id, [msg]);
		stores.chatStore.saveMessages(cChild.id, [msg]);
		stores.chatStore.saveMessages(cOther.id, [msg]);

		stores.sourceOrganizationStore.write({
			version: 1,
			folders: [
				{ id: "f-root", name: "物理", parentId: null, createdAt: "2026-12-06T00:00:00Z" },
				{ id: "f-sub", name: "量子力学", parentId: "f-root", createdAt: "2026-12-06T00:00:00Z" },
				{ id: "f-other", name: "化学", parentId: null, createdAt: "2026-12-06T00:00:00Z" },
			],
			placements: {
				[cParent.id]: { folderId: "f-root" },
				[cChild.id]: { folderId: "f-sub" },
				[cOther.id]: { folderId: "f-other" },
			},
		});

		const folderRes = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "folder", targetId: "f-root" }),
			}),
		);
		assert.equal(folderRes.status, 200);
		const folderReport = (await folderRes.json()) as { created: Array<{ lhId: string }> };
		assert.equal(folderReport.created.filter((i) => i.lhId.startsWith("chat:")).length, 2);
		assert.ok(fs.existsSync(path.join(vaultDir, "LearnHarness", "物理", "父目录会话.md")));
		assert.ok(fs.existsSync(path.join(vaultDir, "LearnHarness", "物理", "量子力学", "子目录会话.md")));
		assert.ok(!fs.existsSync(path.join(vaultDir, "LearnHarness", "化学", "无关目录会话.md")));

		// Single-chat sync for cOther
		const chatRes = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "chat", targetId: cOther.id }),
			}),
		);
		assert.equal(chatRes.status, 200);
		assert.ok(fs.existsSync(path.join(vaultDir, "LearnHarness", "化学", "无关目录会话.md")));
	});

	it("autoSync off never writes on triggerAutoObsidianSync; autoSync on performs non-blocking single-flight sync", async () => {
		const { stores } = await import("../src/server/stores.ts");
		const { PUT: putSettings } = await import("../app/api/settings/[section]/route.ts");
		const { triggerAutoObsidianSync } = await import("../src/server/obsidian-sync.ts");

		const vaultDir = path.join(TMP_ROOT, "vault-autosync");
		fs.mkdirSync(vaultDir, { recursive: true });
		await putSettings(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: vaultDir, rootFolder: "LearnHarness", autoSync: false }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);

		const chat = stores.chatStore.createChat("自动同步测试");
		stores.chatStore.saveMessages(chat.id, [
			{
				id: "m1",
				role: "assistant",
				content: [{ type: "text", text: "第一轮内容。" }],
				api: "openai-responses",
				provider: "openai",
				model: "gpt-test",
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
				timestamp: Date.now(),
			},
		]);

		const offRun = triggerAutoObsidianSync(chat.id);
		assert.equal(offRun, null, "autoSync=false must not schedule any sync");
		const notePath = path.join(vaultDir, "LearnHarness", "未分类", "自动同步测试.md");
		assert.ok(!fs.existsSync(notePath), "autoSync=false must never write to disk");

		// Enable autoSync and trigger concurrent calls (single-flight coalescing)
		await putSettings(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: vaultDir, rootFolder: "LearnHarness", autoSync: true }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);

		const p1 = triggerAutoObsidianSync(chat.id);
		const p2 = triggerAutoObsidianSync(chat.id);
		assert.ok(p1 !== null, "first trigger starts async sync");
		assert.equal(p2, null, "concurrent trigger coalesces into in-flight single-flight");
		await p1;

		assert.ok(fs.existsSync(notePath), "autoSync=true writes single-chat note");
		assert.ok(fs.readFileSync(notePath, "utf-8").includes("第一轮内容。"));
	});
});

describe("Obsidian Paper Deep-Reading split export, bilingual ^pN, PDF toggle & folder migration (Ticket 05)", () => {
	it("exports sectioned paper subfolder, skips empty sections, keeps archived/appendix, embeds ^pN & sideChats, deduplicates figures, honors includePaperPdf off/on, and migrates whole subfolder", async () => {
		const { stores } = await import("../src/server/stores.ts");
		const { PUT: putSettings } = await import("../app/api/settings/[section]/route.ts");
		const { POST: syncPost } = await import("../app/api/obsidian/sync/route.ts");

		const vaultDir = path.join(TMP_ROOT, "vault-paper-e2e");
		fs.mkdirSync(vaultDir, { recursive: true });
		await putSettings(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: vaultDir, rootFolder: "LearnHarness", autoSync: false, includePaperPdf: false }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);

		// Create a realistic MinerU parse archive in TMP_ROOT
		const paperArchiveDir = path.join(TMP_ROOT, "mineru-paper-1");
		const imagesDir = path.join(paperArchiveDir, "images");
		fs.mkdirSync(imagesDir, { recursive: true });

		const fig1Bytes = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
			"base64",
		);
		const logoBytes = Buffer.from("fake-decorative-logo-png");
		fs.writeFileSync(path.join(imagesDir, "fig1.png"), fig1Bytes);
		// Duplicate byte content under another filename to verify hash deduplication
		fs.writeFileSync(path.join(imagesDir, "fig1_dup.png"), fig1Bytes);
		fs.writeFileSync(path.join(imagesDir, "logo.png"), logoBytes);

		const pdfPath = path.join(paperArchiveDir, "original.pdf");
		const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n", "utf-8");
		fs.writeFileSync(pdfPath, pdfBytes);

		const mdPath = path.join(paperArchiveDir, "markdown.md");
		fs.writeFileSync(
			mdPath,
			[
				"# Attention Paper",
				"",
				"Self-attention replaces recurrence with constant path length.",
				"",
				"![Fig. 1](images/fig1.png)",
				"",
				"Fig. 1: Transformer architecture overview.",
				"",
				"![](images/fig1_dup.png)",
				"",
				"![](images/logo.png)",
			].join("\n"),
			"utf-8",
		);
		const pagesJsonPath = path.join(paperArchiveDir, "pages.json");
		fs.writeFileSync(
			pagesJsonPath,
			JSON.stringify({
				pages: [
					{
						page: 1,
						markdown: "# Attention Paper\n\nSelf-attention replaces recurrence with constant path length.\n\n![Fig. 1](images/fig1.png)\n\nFig. 1: Transformer architecture overview.",
						textLength: 100,
						imageCount: 1,
						mathDensity: 0,
						images: ["images/fig1.png"],
					},
					{
						page: 2,
						markdown: "![](images/fig1_dup.png)\n\n![](images/logo.png)",
						textLength: 10,
						imageCount: 2,
						mathDensity: 0,
						images: ["images/fig1_dup.png", "images/logo.png"],
					},
				],
			}),
			"utf-8",
		);

		const now = "2026-12-06T00:00:00.000Z";
		const assistantBase = {
			role: "assistant" as const,
			api: "openai-responses" as const,
			provider: "openai",
			model: "gpt-4o",
			usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop" as const,
			timestamp: 1000,
		};

		const paperChat = stores.chatStore.createChat("Transformer 精读", "paper", {
			source: { kind: "mineru-dir", sourcePath: paperArchiveDir, label: "attention.pdf" },
			status: "ready",
			sectionMode: "threads",
			activeSectionId: "sec-intro",
			artifacts: {
				markdownPath: mdPath,
				pagesJsonPath,
				imagesDir,
				pdfPath,
				pageCount: 2,
				title: "Attention Paper",
			},
			figureIndex: {
				version: 1,
				updatedAt: now,
				pages: {},
				entries: {
					"images/fig1.png": {
						id: "fig_1",
						page: 1,
						path: "images/fig1.png",
						category: "figure",
						label: "Fig. 1",
						primaryKey: "fig:1",
						keys: ["fig:1"],
						summary: "Transformer architecture",
						status: "verified",
						source: "manual",
					},
					"images/logo.png": {
						id: "fig_logo",
						page: 2,
						path: "images/logo.png",
						category: "decorative",
						keys: [],
						summary: "journal badge",
						status: "verified",
						source: "manual",
					},
				},
			},
			outline: {
				version: 1,
				sections: [
					{ id: "sec-intro", title: "1 Introduction", depth: 1, pageStart: 1, pageEnd: 1, source: "body" },
					{ id: "sec-empty", title: "2 Background", depth: 1, pageStart: 1, pageEnd: 2, source: "body" },
					{ id: "app-proof", title: "A Appendix Proof", depth: 1, pageStart: 2, pageEnd: 2, source: "appendix" },
				],
			},
			translations: {
				p2: "自注意力机制用常数路径长度取代了循环结构。",
			},
			sections: {
				overview: {
					sectionId: "overview",
					updatedAt: now,
					messages: [
						{ ...assistantBase, id: "m-ov", content: [{ type: "text", text: "全篇导览参见 [¶2] 与 [Fig. 1]。" }] },
					],
				},
				"sec-intro": {
					sectionId: "sec-intro",
					updatedAt: now,
					messages: [
						{
							...assistantBase,
							id: "m-intro",
							content: [
								{ type: "text", text: "引言强调并行性 [¶2]，架构如图所示 [Fig. 1]。" },
								{
									type: "toolCall",
									id: "q_paper_1",
									name: "quiz",
									arguments: {
										type: "check",
										sectionId: "sec-intro",
										question: "为什么放弃 RNN？",
										correctAnswer: "序列依赖阻碍并行化。",
									},
								},
							],
						},
						{
							id: "r_paper_1",
							role: "toolResult",
							toolCallId: "q_paper_1",
							toolName: "quiz",
							isError: false,
							timestamp: 1001,
							content: [{ type: "text", text: "Dont know" }],
							details: { questionText: "为什么放弃 RNN？", dontKnow: true },
						},
					],
				},
				"sec-empty": {
					sectionId: "sec-empty",
					updatedAt: now,
					messages: [],
				},
				"app-proof": {
					sectionId: "app-proof",
					updatedAt: now,
					messages: [
						{ ...assistantBase, id: "m-app", content: [{ type: "text", text: "附录补充推导。" }] },
					],
				},
				"sec-archived": {
					sectionId: "sec-archived",
					title: "Old Section",
					archived: true,
					updatedAt: now,
					messages: [
						{ ...assistantBase, id: "m-arch", content: [{ type: "text", text: "已归档分节讲解内容。" }] },
					],
				},
				synthesis: {
					sectionId: "synthesis",
					updatedAt: now,
					messages: [
						{ ...assistantBase, id: "m-syn", content: [{ type: "text", text: "全篇核心在于全局注意力交互。" }] },
					],
				},
			},
		});

		stores.chatStore.updateSideChats(paperChat.id, () => [
			{
				id: "sc-paper-p2",
				open: false,
				createdAt: now,
				anchor: {
					messageId: "paper_p2",
					partId: "paper_p2-t0",
					blockIndex: 0,
					blockText: "Self-attention replaces recurrence with constant path length.",
					sourceType: "paper",
					paragraphId: "p2",
					paragraphIndex: 2,
					page: 1,
				},
				messages: [
					{ id: "pu1", role: "user", text: "什么是 constant path length？", at: now },
					{ id: "pa1", role: "assistant", text: "任意两 token 之间交互步数为 $O(1)$。", at: now },
				],
			},
			{
				id: "sc-sec-intro",
				sectionId: "sec-intro",
				open: false,
				createdAt: now,
				anchor: {
					messageId: "m-intro",
					partId: "m-intro-t0",
					blockIndex: 0,
					blockText: "引言强调并行性 [¶2]",
				},
				messages: [
					{ id: "su1", role: "user", text: "这里并行指训练还是推理？", at: now },
					{ id: "sa1", role: "assistant", text: "训练阶段可对整个序列并行计算注意力。", at: now },
				],
			},
		]);

		stores.sourceOrganizationStore.write({
			version: 1,
			folders: [
				{ id: "f-ai", name: "人工智能", parentId: null, createdAt: now },
				{ id: "f-nlp", name: "NLP", parentId: "f-ai", createdAt: now },
				{ id: "f-done", name: "已精读", parentId: null, createdAt: now },
			],
			placements: {
				[paperChat.id]: { folderId: "f-nlp" },
			},
		});

		// 1. First sync (includePaperPdf = false)
		const res1 = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "chat", targetId: paperChat.id }),
			}),
		);
		assert.equal(res1.status, 200);

		const targetRoot = path.join(vaultDir, "LearnHarness");
		const paperDir = path.join(targetRoot, "人工智能", "NLP", "Transformer 精读");
		const overviewPath = path.join(paperDir, "00-论文总览.md");
		const introPath = path.join(paperDir, "01-1 Introduction.md");
		const appendixPath = path.join(paperDir, "02-A Appendix Proof.md");
		const archivedSecPath = path.join(paperDir, "03-已归档-Old Section.md");
		const bilingualPath = path.join(paperDir, "原文与双语对照.md");

		assert.ok(fs.existsSync(overviewPath));
		assert.ok(fs.existsSync(introPath));
		assert.ok(fs.existsSync(appendixPath));
		assert.ok(fs.existsSync(archivedSecPath));
		assert.ok(fs.existsSync(bilingualPath));
		// Empty section must be skipped
		const paperDirFiles = fs.readdirSync(paperDir);
		assert.ok(!paperDirFiles.some((f) => f.includes("Background")), "empty section must not generate file");

		const overviewText = fs.readFileSync(overviewPath, "utf-8");
		assert.ok(overviewText.includes("lh/论文精读"));
		assert.ok(overviewText.includes("lh/薄弱点"));
		assert.ok(overviewText.includes("[[人工智能/NLP/Transformer 精读/01-1 Introduction|1 Introduction]]"));
		assert.ok(overviewText.includes("2 Background（未展开）"));
		assert.ok(overviewText.includes("[[人工智能/NLP/Transformer 精读/02-A Appendix Proof|A Appendix Proof]]"));
		assert.ok(overviewText.includes("[[人工智能/NLP/Transformer 精读/03-已归档-Old Section|Old Section]]"));
		assert.ok(overviewText.includes("## 全篇鸟瞰"));
		assert.ok(overviewText.includes("## 收尾复盘"));
		assert.ok(overviewText.includes("[[人工智能/NLP/Transformer 精读/01-1 Introduction#^weak-1|"));
		assert.ok(!overviewText.includes("归档原件 PDF"), "PDF link must NOT appear when includePaperPdf is false");
		assert.ok(!/\[\[资源\/[^|\]]+\.pdf/i.test(overviewText), "PDF resource link must NOT appear when includePaperPdf is false");

		const introText = fs.readFileSync(introPath, "utf-8");
		assert.ok(introText.includes("[[人工智能/NLP/Transformer 精读/原文与双语对照#^p2|¶2]]"));
		assert.ok(introText.includes("[[资源/paper-fig-"));
		assert.ok(introText.includes("> [!note]- 侧边追问：这里并行指训练还是推理？"));
		assert.ok(!introText.includes("什么是 constant path length"));

		const bilingualText = fs.readFileSync(bilingualPath, "utf-8");
		assert.ok(bilingualText.includes("^p2"));
		assert.ok(bilingualText.includes("自注意力机制用常数路径长度取代了循环结构。"));
		assert.ok(bilingualText.includes("> [!note]- 侧边追问：什么是 constant path length？"));
		assert.ok(!bilingualText.includes("logo.png"));

		const assetsDir = path.join(targetRoot, "资源");
		const assetFiles1 = fs.readdirSync(assetsDir);
		const figFiles = assetFiles1.filter((f) => f.startsWith("paper-fig-"));
		assert.equal(figFiles.length, 1, "duplicate fig1.png & fig1_dup.png must deduplicate to 1 file and decorative logo must be excluded");
		assert.equal(assetFiles1.filter((f) => f.endsWith(".pdf")).length, 0, "PDF must NOT be copied when includePaperPdf=false");

		// 2. Enable includePaperPdf and re-sync -> PDF copied and linked in 00-论文总览.md
		await putSettings(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: vaultDir, rootFolder: "LearnHarness", autoSync: false, includePaperPdf: true }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);

		// Also add personal note in introPath & an unmanaged user file in paperDir
		fs.writeFileSync(
			introPath,
			fs.readFileSync(introPath, "utf-8").replace("## 我的笔记", "## 我的笔记\n\n我对引言部分的个人批注"),
			"utf-8",
		);
		const userDraft = path.join(paperDir, "我的阅读想法.txt");
		fs.writeFileSync(userDraft, "custom user file inside paper subfolder", "utf-8");

		const res2 = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "chat", targetId: paperChat.id }),
			}),
		);
		assert.equal(res2.status, 200);

		const pdfAssets = fs.readdirSync(assetsDir).filter((f) => f.endsWith(".pdf"));
		assert.equal(pdfAssets.length, 1, "PDF should be copied when includePaperPdf=true");
		assert.ok(fs.readFileSync(overviewPath, "utf-8").includes(`[[资源/${pdfAssets[0]}|`));

		// 3. Move paper to another LearnHarness folder ("已精读") -> whole paper subfolder migrates, preserving personal notes & unmanaged file
		const curOrg = stores.sourceOrganizationStore.read();
		stores.sourceOrganizationStore.write({
			...curOrg,
			placements: { [paperChat.id]: { folderId: "f-done" } },
		});

		const res3 = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(res3.status, 200);
		const report3 = (await res3.json()) as { archived: Array<{ lhId: string }> };
		assert.equal(report3.archived.length, 0, "active sectioned paper sub-notes must NOT be falsely marked archived");

		const movedPaperDir = path.join(targetRoot, "已精读", "Transformer 精读");
		assert.ok(fs.existsSync(path.join(movedPaperDir, "00-论文总览.md")));
		assert.ok(fs.existsSync(path.join(movedPaperDir, "01-1 Introduction.md")));
		assert.ok(fs.existsSync(path.join(movedPaperDir, "02-A Appendix Proof.md")));
		assert.ok(fs.existsSync(path.join(movedPaperDir, "03-已归档-Old Section.md")));
		assert.ok(fs.existsSync(path.join(movedPaperDir, "原文与双语对照.md")));

		assert.ok(!fs.existsSync(overviewPath), "old managed overview file removed after migration");
		assert.ok(!fs.existsSync(introPath), "old managed section file removed after migration");
		assert.equal(fs.readFileSync(userDraft, "utf-8"), "custom user file inside paper subfolder", "unmanaged user file must stay untouched");

		const movedIntro = fs.readFileSync(path.join(movedPaperDir, "01-1 Introduction.md"), "utf-8");
		assert.ok(movedIntro.includes("我对引言部分的个人批注"), "user personal notes preserved across migration");
		assert.ok(movedIntro.includes("[[已精读/Transformer 精读/原文与双语对照#^p2|¶2]]"), "wikilinks updated to migrated folder");

		// 4. Legacy single-stream paper compatibility in same archive
		await putSettings(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: vaultDir, rootFolder: "LearnHarness", autoSync: false, includePaperPdf: false }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);

		const legacyPaper = stores.chatStore.createChat("旧版单流论文精读", "paper", {
			source: { kind: "mineru-dir", sourcePath: paperArchiveDir, label: "attention.pdf" },
			status: "ready",
			artifacts: {
				markdownPath: mdPath,
				pagesJsonPath,
				imagesDir,
				pdfPath,
				pageCount: 2,
				title: "Attention Paper",
			},
			translations: { p2: "旧版单流翻译。" },
		});
		stores.chatStore.saveMessages(legacyPaper.id, [
			{
				...assistantBase,
				id: "m-legacy-paper",
				content: [{ type: "text", text: "单流精读讨论了 [¶2] 与 [Fig. 1]。" }],
			},
		]);

		const res4 = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "chat", targetId: legacyPaper.id }),
			}),
		);
		assert.equal(res4.status, 200);

		const legacyNotePath = path.join(targetRoot, "未分类", "旧版单流论文精读.md");
		assert.ok(fs.existsSync(legacyNotePath), "legacy single-stream paper exports as single note");
		const legacyText = fs.readFileSync(legacyNotePath, "utf-8");
		assert.ok(legacyText.includes("[[#^p2|¶2]]"));
		assert.ok(legacyText.includes("[[资源/paper-fig-"));
		assert.ok(legacyText.includes("## 原文与双语对照"));
		assert.ok(legacyText.includes("旧版单流翻译。"));

		// 5. Deleting sectioned paper chat triggers non-destructive archival across all paper sub-notes
		stores.chatStore.deleteChat(paperChat.id);
		const res5 = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(res5.status, 200);
		const report5 = (await res5.json()) as { archived: Array<{ lhId: string; relativePath: string }> };
		assert.ok(report5.archived.some((a) => a.lhId === `chat:${paperChat.id}`));
		assert.ok(report5.archived.some((a) => a.lhId === `chat:${paperChat.id}:sec:sec-intro`));
		assert.ok(report5.archived.some((a) => a.lhId === `chat:${paperChat.id}:bilingual`));
		assert.ok(fs.existsSync(path.join(movedPaperDir, "00-论文总览.md")));
		assert.ok(fs.readFileSync(path.join(movedPaperDir, "01-1 Introduction.md"), "utf-8").includes("lh_archived: true"));
	});
});

describe("Obsidian Baseline Atomic Notes, Theme Indexes, Scoped Sync & Native Graph (Ticket 06)", () => {

	it("exports zero-LLM baseline atomic notes (teach, sectioned paper, NotesSource), bidirectional multi-premise chains, practice examples, weak-point index table, conflict protection & archival", async () => {
		const { stores } = await import("../src/server/stores.ts");
		const { PUT: putSettings } = await import("../app/api/settings/[section]/route.ts");
		const { POST: syncPost } = await import("../app/api/obsidian/sync/route.ts");
		const { parseObsidianMarkdown } = await import("../src/core/obsidian-sync.ts");

		// Isolate data dir cleanly? Actually we share TMP_DATA across suites, so create a clean Vault & clean graph/chats?
		// Better: delete prior chats & reset graph ledgers cleanly for deterministic full-vault assertion!
		for (const c of stores.chatStore.listChats()) {
			stores.chatStore.deleteChat(c.id);
		}
		stores.graphStore.rewriteLedgers({ nodes: [], chains: [], coverage: [], checkpoints: [] });
		stores.graphStore.deleteSources(new Set(stores.graphStore.readSources().map((s) => s.id)));
		stores.sourceOrganizationStore.write({ version: 1, folders: [], placements: {} });

		const vaultDir = path.join(TMP_ROOT, "vault-ticket06-e2e");
		fs.mkdirSync(vaultDir, { recursive: true });
		await putSettings(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: vaultDir, rootFolder: "LearnHarness", autoSync: false }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);

		const now = "2026-12-06T00:00:00.000Z";
		const assistantBase = {
			role: "assistant" as const,
			api: "openai-responses" as const,
			provider: "openai",
			model: "gpt-4o",
			usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop" as const,
			timestamp: 1000,
		};

		// 1. Teach chat with quiz weak point
		const teachChat = stores.chatStore.createChat("注意力缩放推导");
		stores.chatStore.saveMessages(teachChat.id, [
			{
				...assistantBase,
				id: "m_t1",
				content: [
					{ type: "text", text: "向量点积的方差随维度 $d_k$ 线性增长。" },
				],
			},
			{
				...assistantBase,
				id: "m_t2",
				content: [
					{ type: "text", text: "因此将点积除以 $\\sqrt{d_k}$ 可使方差维持在 $1$。" },
					{
						type: "toolCall",
						id: "q_t2",
						name: "quiz",
						arguments: {
							type: "check",
							nodeId: "scale",
							question: "为什么要除以 $\\sqrt{d_k}$？",
							options: [
								{ value: "a", label: "保持点积方差为 1" },
								{ value: "b", label: "减小矩阵乘法计算量" },
							],
							correctAnswer: "a",
						},
					},
				],
			},
			{
				id: "r_t2",
				role: "toolResult",
				toolCallId: "q_t2",
				toolName: "quiz",
				isError: false,
				timestamp: 1001,
				content: [{ type: "text", text: "Incorrect" }],
				details: { questionText: "为什么要除以 $\\sqrt{d_k}$？", correct: false, answers: ["b"] },
			},
		]);

		// 2. Sectioned paper chat sharing proposition + adding conclusion
		const paperChat = stores.chatStore.createChat("Attention Is All You Need", "paper", {
			source: { kind: "mineru-cache", cacheKey: "k_t06", label: "attention.pdf" },
			status: "ready",
			sectionMode: "threads",
			activeSectionId: "sec-attn",
			outline: {
				version: 1,
				sections: [
					{ id: "sec-attn", title: "3.2 Attention", depth: 1, pageStart: 3, pageEnd: 4, source: "body" },
				],
			},
			sections: {
				overview: {
					sectionId: "overview",
					updatedAt: now,
					messages: [
						{ ...assistantBase, id: "m_pov", content: [{ type: "text", text: "Transformer 完全采用自注意力机制实现并行序列建模。" }] },
					],
				},
				"sec-attn": {
					sectionId: "sec-attn",
					updatedAt: now,
					messages: [
						{
							...assistantBase,
							id: "m_pattn",
							content: [
								{ type: "text", text: "Scaled Dot-Product Attention 通过 $1/\\sqrt{d_k}$ 抑制 softmax 饱和。" },
								{
									type: "toolCall",
									id: "q_pattn",
									name: "quiz",
									arguments: {
										type: "check",
										sectionId: "sec-attn",
										question: "大维度未缩放点积会导致 softmax 发生什么？",
										correctAnswer: "梯度极小（饱和）。",
									},
								},
							],
						},
						{
							id: "r_pattn",
							role: "toolResult",
							toolCallId: "q_pattn",
							toolName: "quiz",
							isError: false,
							timestamp: 1002,
							content: [{ type: "text", text: "Dont know" }],
							details: { questionText: "大维度未缩放点积会导致 softmax 发生什么？", dontKnow: true },
						},
					],
				},
			},
		});

		// 3. Practice chat targeting n_scale with surrendered problem
		const practiceChat = stores.chatStore.createChat("Transformer 专项刷题", "practice");
		stores.chatStore.saveMessages(practiceChat.id, [
			{
				...assistantBase,
				id: "m_pr1",
				content: [
					{
						type: "toolCall",
						id: "call_prob_t06",
						name: "problem",
						arguments: {
							statement: "设 $q,k \\sim \\mathcal{N}(0, I_{d_k})$ 独立，求 $q^\\top k / \\sqrt{d_k}$ 的方差。",
							mode: "composition",
							target: ["n_scale"],
							modelSolution: "$\\operatorname{Var}(q^\\top k) = d_k$，除以 $\\sqrt{d_k}$ 后方差为 $1$。",
						},
					},
				],
			},
			{
				id: "r_pr1",
				role: "toolResult",
				toolCallId: "call_prob_t06",
				toolName: "problem",
				isError: false,
				timestamp: 1003,
				content: [{ type: "text", text: "Posed" }],
			},
			{
				...assistantBase,
				id: "m_pr2",
				content: [
					{
						type: "toolCall",
						id: "call_conc_t06",
						name: "conclude",
						arguments: {
							outcome: "surrendered",
							verdict: "未能将独立分量方差相加。",
							rung: "R3",
							missClass: "structural",
							retest: true,
						},
					},
				],
			},
			{
				id: "r_pr2",
				role: "toolResult",
				toolCallId: "call_conc_t06",
				toolName: "conclude",
				isError: false,
				timestamp: 1004,
				content: [{ type: "text", text: "Concluded" }],
			},
		]);

		// 4. External NotesSource (file must NEVER be copied to Vault)
		const externalNotesFile = path.join(TMP_ROOT, "external-probability-notes.md");
		fs.writeFileSync(externalNotesFile, "# Probability Notes\nSoftmax saturation.", "utf-8");
		stores.graphStore.upsertSource({
			id: "src_ext_prob",
			filePath: externalNotesFile,
			importedAt: now,
		});

		// 5. Folders: 数学/线性代数 (teach + practice), 人工智能/论文精读 (paper), 外部资料 (notes source), 空文件夹 (empty)
		stores.sourceOrganizationStore.write({
			version: 1,
			folders: [
				{ id: "f-math", name: "数学", parentId: null, createdAt: now },
				{ id: "f-linalg", name: "线性代数", parentId: "f-math", createdAt: now },
				{ id: "f-ai", name: "人工智能", parentId: null, createdAt: now },
				{ id: "f-papers", name: "论文精读", parentId: "f-ai", createdAt: now },
				{ id: "f-ext", name: "外部资料", parentId: null, createdAt: now },
				{ id: "f-empty", name: "纯空专题", parentId: null, createdAt: now },
			],
			placements: {
				[teachChat.id]: { folderId: "f-linalg" },
				[practiceChat.id]: { folderId: "f-linalg" },
				[paperChat.id]: { folderId: "f-papers" },
				src_ext_prob: { folderId: "f-ext" },
			},
		});

		// 6. Seed knowledge graph nodes & multi-premise + single-premise chains
		stores.graphStore.appendNode({
			id: "n_var",
			name: "点积方差随维度增长",
			statement: "The variance of dot product $q \\cdot k$ grows linearly with $d_k$.",
			aliases: ["点积方差为 d_k"],
			createdAt: now,
			provenance: [{ chatId: teachChat.id, messageId: "m_t1" }],
		});
		stores.graphStore.appendNode({
			id: "n_softmax",
			name: "大输入导致 Softmax 饱和",
			statement: "Large magnitude logits push softmax into regions of vanishing gradients.",
			aliases: [],
			createdAt: now,
			provenance: [{ chatId: "src_ext_prob", messageId: "" }],
		});
		stores.graphStore.appendNode({
			id: "n_scale",
			name: "缩放点积注意力",
			statement: "Scaling dot products by $1/\\sqrt{d_k}$ keeps variance at $1$ and prevents saturation.",
			aliases: ["Scaled Dot-Product Attention"],
			createdAt: now,
			provenance: [{ chatId: teachChat.id, messageId: "m_t2" }],
		});
		// Link-append from sectioned paper to n_scale
		stores.graphStore.appendNode({
			id: "n_scale",
			name: "缩放点积注意力",
			statement: "Dividing by $\\sqrt{d_k}$ suppresses softmax saturation.",
			aliases: ["除以根号 d_k 稳定梯度"],
			createdAt: now,
			provenance: [{ chatId: paperChat.id, messageId: "m_pattn", sectionId: "sec-attn" }],
		});
		stores.graphStore.appendNode({
			id: "n_transformer",
			name: "纯注意力序列建模",
			statement: "Transformer models global dependencies in $O(1)$ path length without recurrence.",
			aliases: [],
			createdAt: now,
			provenance: [{ chatId: paperChat.id, messageId: "m_pov", sectionId: "overview" }],
		});

		// Multi-premise: n_var + n_softmax => n_scale
		stores.graphStore.appendChain({
			id: "arg_multi",
			premises: ["n_var", "n_softmax"],
			conclusion: "n_scale",
			createdAt: now,
			provenance: [{ chatId: paperChat.id, messageId: "" }],
		});
		// Single-premise: n_scale -> n_transformer
		stores.graphStore.appendChain({
			id: "arg_single",
			premises: ["n_scale"],
			conclusion: "n_transformer",
			createdAt: now,
			provenance: [{ chatId: paperChat.id, messageId: "" }],
		});

		// Run offline full sync (zero model keys in TMP_AUTH)
		const res1 = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(res1.status, 200);

		const targetRoot = path.join(vaultDir, "LearnHarness");
		const atomicDir = path.join(targetRoot, "原子笔记");
		assert.ok(fs.existsSync(atomicDir));

		// Check all 4 propositions exported (including NotesSource-only n_softmax)
		const scalePath = path.join(atomicDir, "缩放点积注意力.md");
		const softmaxPath = path.join(atomicDir, "大输入导致 Softmax 饱和.md");
		const varPath = path.join(atomicDir, "点积方差随维度增长.md");
		const transPath = path.join(atomicDir, "纯注意力序列建模.md");
		assert.ok(fs.existsSync(scalePath));
		assert.ok(fs.existsSync(softmaxPath));
		assert.ok(fs.existsSync(varPath));
		assert.ok(fs.existsSync(transPath));

		// Empty folder NOT created; external raw file NOT copied into Vault
		assert.ok(!fs.existsSync(path.join(targetRoot, "纯空专题")));
		assert.ok(!fs.existsSync(path.join(targetRoot, "资源", "external-probability-notes.md")));
		assert.ok(!fs.existsSync(path.join(targetRoot, "外部资料", "external-probability-notes.md")));

		// Verify atomic note YAML & body
		const scaleRaw = fs.readFileSync(scalePath, "utf-8");
		const scaleParsed = parseObsidianMarkdown(scaleRaw);
		assert.equal(scaleParsed.frontmatter.lh_id, "node:n_scale");
		assert.equal(scaleParsed.frontmatter.lh_type, "atomic");
		assert.equal(scaleParsed.frontmatter.deepen_status, "basic");
		assert.deepEqual(scaleParsed.frontmatter.folders, ["数学/线性代数", "人工智能/论文精读"]);
		assert.ok((scaleParsed.frontmatter.aliases as string[]).includes("Scaled Dot-Product Attention"));
		assert.ok((scaleParsed.frontmatter.tags as string[]).includes("lh/原子笔记"));
		assert.ok((scaleParsed.frontmatter.tags as string[]).includes("lh/主题/数学/线性代数"));
		assert.ok((scaleParsed.frontmatter.tags as string[]).includes("lh/主题/人工智能/论文精读"));
		assert.ok((scaleParsed.frontmatter.tags as string[]).includes("lh/薄弱点"));

		// Bidirectional single & multi-premise chains + block-anchored backlinks + practice link
		assert.ok(scaleRaw.includes("[[原子笔记/点积方差随维度增长|点积方差随维度增长]]"));
		assert.ok(scaleRaw.includes("[[原子笔记/大输入导致 Softmax 饱和|大输入导致 Softmax 饱和]]"));
		assert.ok(scaleRaw.includes("[[原子笔记/纯注意力序列建模|纯注意力序列建模]]"));
		assert.ok(scaleRaw.includes("[[数学/线性代数/注意力缩放推导#^msg-m-t2|"));
		assert.ok(scaleRaw.includes("[[人工智能/论文精读/Attention Is All You Need/01-3.2 Attention#^msg-m-pattn|"));
		assert.ok(scaleRaw.includes("[[数学/线性代数/Transformer 专项刷题#^prob-call-prob-t06|"));
		assert.ok(scaleRaw.includes("[[数学/线性代数/Transformer 专项刷题#^weak-1|"));

		// Verify NotesSource-only atomic note & overview section backlink
		const softmaxRaw = fs.readFileSync(softmaxPath, "utf-8");
		assert.ok(softmaxRaw.includes("external-probability-notes.md"));
		assert.ok(softmaxRaw.includes("[[原子笔记/缩放点积注意力|缩放点积注意力]]"));
		const transRaw = fs.readFileSync(transPath, "utf-8");
		assert.ok(transRaw.includes("[[人工智能/论文精读/Attention Is All You Need/00-论文总览#^msg-m-pov|"));

		// Verify top of learning records & 00-论文总览.md list associated atomic notes
		const teachText = fs.readFileSync(path.join(targetRoot, "数学", "线性代数", "注意力缩放推导.md"), "utf-8");
		assert.ok(teachText.includes("## 关联原子笔记"));
		assert.ok(teachText.includes("[[原子笔记/缩放点积注意力|缩放点积注意力]]"));
		const practiceText = fs.readFileSync(path.join(targetRoot, "数学", "线性代数", "Transformer 专项刷题.md"), "utf-8");
		assert.ok(practiceText.includes("## 关联原子笔记"));
		assert.ok(practiceText.includes("[[原子笔记/缩放点积注意力|缩放点积注意力]]"));
		const paperOverviewText = fs.readFileSync(path.join(targetRoot, "人工智能", "论文精读", "Attention Is All You Need", "00-论文总览.md"), "utf-8");
		assert.ok(paperOverviewText.includes("## 关联原子笔记"));
		assert.ok(paperOverviewText.includes("[[原子笔记/缩放点积注意力|缩放点积注意力]]"));
		assert.ok(paperOverviewText.includes("[[原子笔记/纯注意力序列建模|纯注意力序列建模]]"));

		// Verify hierarchical indexes (00-总览索引.md & _索引.md)
		const rootIndexPath = path.join(targetRoot, "00-总览索引.md");
		assert.ok(fs.existsSync(rootIndexPath));
		const rootIndexText = fs.readFileSync(rootIndexPath, "utf-8");
		assert.ok(rootIndexText.includes("## 全库薄弱点汇总"));
		assert.ok(rootIndexText.includes("[[数学/_索引|数学]]"));
		assert.ok(rootIndexText.includes("[[人工智能/_索引|人工智能]]"));
		assert.ok(rootIndexText.includes("[[外部资料/_索引|外部资料]]"));
		assert.ok(rootIndexText.includes("[[数学/线性代数/Transformer 专项刷题#^weak-1\\|跳转]]"));
		assert.ok(rootIndexText.includes("[[人工智能/论文精读/Attention Is All You Need/01-3.2 Attention#^weak-1\\|跳转]]"));

		assert.ok(fs.existsSync(path.join(targetRoot, "数学", "_索引.md")));
		assert.ok(fs.existsSync(path.join(targetRoot, "数学", "线性代数", "_索引.md")));
		assert.ok(fs.existsSync(path.join(targetRoot, "人工智能", "_索引.md")));
		assert.ok(fs.existsSync(path.join(targetRoot, "人工智能", "论文精读", "_索引.md")));
		assert.ok(fs.existsSync(path.join(targetRoot, "外部资料", "_索引.md")));

		assertZeroDanglingLinks(targetRoot);

		// Conflict protection & user notes preservation on atomic note
		const annotatedScale = scaleRaw
			.replace("deepen_status: basic", "deepen_status: basic\nmy_flag: important")
			.replace("## 我的笔记", "## 我的笔记\n\n原子笔记个人记忆口诀。")
			.replace("Dividing by $\\sqrt{d_k}$", "用户在原子笔记托管区手改");
		fs.writeFileSync(scalePath, annotatedScale, "utf-8");

		const resConflict = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		const reportConflict = (await resConflict.json()) as {
			conflicts: Array<{ lhId: string }>;
		};
		assert.ok(reportConflict.conflicts.some((c) => c.lhId === "node:n_scale"));
		assert.ok(fs.readFileSync(scalePath, "utf-8").includes("用户在原子笔记托管区手改"));

		// Force refresh atomic note -> preserves custom YAML & 我的笔记
		const resForce = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all", forceRefreshIds: ["node:n_scale"] }),
			}),
		);
		assert.equal(resForce.status, 200);
		const afterForce = fs.readFileSync(scalePath, "utf-8");
		assert.ok(!afterForce.includes("用户在原子笔记托管区手改"));
		assert.ok(afterForce.includes("my_flag: important"));
		assert.ok(afterForce.includes("原子笔记个人记忆口诀。"));

		// Folder rename/move in LearnHarness: rename 线性代数 -> 应用数学 and nest under 理学
		fs.writeFileSync(
			path.join(targetRoot, "数学", "线性代数", "_索引.md"),
			fs.readFileSync(path.join(targetRoot, "数学", "线性代数", "_索引.md"), "utf-8")
				.replace("## 我的笔记", "## 我的笔记\n\n目录级复习随笔"),
			"utf-8",
		);
		const curOrg = stores.sourceOrganizationStore.read();
		stores.sourceOrganizationStore.write({
			...curOrg,
			folders: [
				{ id: "f-sci", name: "理学", parentId: null, createdAt: now },
				{ id: "f-math", name: "数学", parentId: "f-sci", createdAt: now },
				{ id: "f-linalg", name: "应用数学", parentId: "f-math", createdAt: now },
				{ id: "f-ai", name: "人工智能", parentId: null, createdAt: now },
				{ id: "f-papers", name: "论文精读", parentId: "f-ai", createdAt: now },
				{ id: "f-ext", name: "外部资料", parentId: null, createdAt: now },
			],
		});

		const resMoved = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(resMoved.status, 200);

		const newIdxPath = path.join(targetRoot, "理学", "数学", "应用数学", "_索引.md");
		assert.ok(fs.existsSync(newIdxPath), "moved folder _索引.md must migrate");
		assert.ok(fs.readFileSync(newIdxPath, "utf-8").includes("目录级复习随笔"), "_索引.md user notes must survive folder rename/move");
		assert.ok(!fs.existsSync(path.join(targetRoot, "数学")), "old empty folder tree must clean up");
		const updatedScaleMeta = parseObsidianMarkdown(fs.readFileSync(scalePath, "utf-8"));
		assert.deepEqual(updatedScaleMeta.frontmatter.folders, ["理学/数学/应用数学", "人工智能/论文精读"]);
		assert.ok((updatedScaleMeta.frontmatter.tags as string[]).includes("lh/主题/理学/数学/应用数学"));
		assert.ok(!(updatedScaleMeta.frontmatter.tags as string[]).includes("lh/主题/数学/线性代数"));
		assertZeroDanglingLinks(targetRoot);

		// Delete a proposition in LearnHarness -> atomic note NEVER physically deleted, marked archived
		const { deleteGraphNode } = await import("../src/server/graph.ts");
		deleteGraphNode("n_var");
		const resArchived = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		const reportArchived = (await resArchived.json()) as { archived: Array<{ lhId: string }> };
		assert.ok(reportArchived.archived.some((a) => a.lhId === "node:n_var"));
		assert.ok(fs.existsSync(varPath), "deleted proposition atomic note must never be physically deleted");
		assert.ok(fs.readFileSync(varPath, "utf-8").includes("lh_archived: true"));
	});

	it("supports scoped sync (single chat / single folder) syncing shared atomic notes & affected index chain without rescanning unrelated sessions or leaving dangling links", async () => {
		const { stores } = await import("../src/server/stores.ts");
		const { PUT: putSettings } = await import("../app/api/settings/[section]/route.ts");
		const { POST: syncPost } = await import("../app/api/obsidian/sync/route.ts");

		for (const c of stores.chatStore.listChats()) {
			stores.chatStore.deleteChat(c.id);
		}
		stores.graphStore.rewriteLedgers({ nodes: [], chains: [], coverage: [], checkpoints: [] });
		stores.graphStore.deleteSources(new Set(stores.graphStore.readSources().map((s) => s.id)));
		stores.sourceOrganizationStore.write({ version: 1, folders: [], placements: {} });

		const vaultDir = path.join(TMP_ROOT, "vault-ticket06-scoped");
		fs.mkdirSync(vaultDir, { recursive: true });
		await putSettings(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: vaultDir, rootFolder: "LearnHarness", autoSync: false }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);

		const now = "2026-12-06T00:00:00.000Z";
		const msgBase = {
			role: "assistant" as const,
			api: "openai-responses" as const,
			provider: "openai",
			model: "gpt-4o",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop" as const,
			timestamp: 1000,
		};

		const chatA = stores.chatStore.createChat("量子态叠加");
		stores.chatStore.saveMessages(chatA.id, [{ ...msgBase, id: "m_a", content: [{ type: "text", text: "量子态处于叠加态。" }] }]);
		const chatB = stores.chatStore.createChat("线性空间基");
		stores.chatStore.saveMessages(chatB.id, [{ ...msgBase, id: "m_b", content: [{ type: "text", text: "希尔伯特空间正交基展开。" }] }]);

		stores.sourceOrganizationStore.write({
			version: 1,
			folders: [
				{ id: "f-phys", name: "物理", parentId: null, createdAt: now },
				{ id: "f-qm", name: "量子力学", parentId: "f-phys", createdAt: now },
				{ id: "f-math2", name: "数学2", parentId: null, createdAt: now },
			],
			placements: {
				[chatA.id]: { folderId: "f-qm" },
				[chatB.id]: { folderId: "f-math2" },
			},
		});

		// Shared proposition across chatA (物理/量子力学) and chatB (数学2), plus chatB-only proposition chaining into shared
		stores.graphStore.appendNode({
			id: "n_shared",
			name: "叠加原理",
			statement: "Linear combinations of valid states are valid states.",
			aliases: [],
			createdAt: now,
			provenance: [{ chatId: chatA.id, messageId: "m_a" }],
		});
		stores.graphStore.appendNode({
			id: "n_shared",
			name: "叠加原理",
			statement: "Vector space linear combinations.",
			aliases: ["线性叠加"],
			createdAt: now,
			provenance: [{ chatId: chatB.id, messageId: "m_b" }],
		});
		stores.graphStore.appendNode({
			id: "n_basis_only",
			name: "正交基完备性",
			statement: "Any state expands uniquely in an orthonormal basis.",
			aliases: [],
			createdAt: now,
			provenance: [{ chatId: chatB.id, messageId: "m_b" }],
		});
		stores.graphStore.appendChain({
			id: "arg_b_to_shared",
			premises: ["n_basis_only"],
			conclusion: "n_shared",
			createdAt: now,
			provenance: [{ chatId: chatB.id, messageId: "m_b" }],
		});

		// Spy on chatStore.getChat to verify unrelated chatB is NOT scanned during chatA sync
		const originalGetChat = stores.chatStore.getChat.bind(stores.chatStore);
		const readChatIds: string[] = [];
		stores.chatStore.getChat = (id: string) => {
			readChatIds.push(id);
			return originalGetChat(id);
		};

		try {
			const resScoped = await syncPost(
				new Request("http://localhost:3000/api/obsidian/sync", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ scope: "chat", targetId: chatA.id }),
				}),
			);
			assert.equal(resScoped.status, 200);
		} finally {
			stores.chatStore.getChat = originalGetChat;
		}

		assert.ok(!readChatIds.includes(chatB.id), "scoped sync must NOT load/rescan unrelated chatB");

		const targetRoot = path.join(vaultDir, "LearnHarness");
		assert.ok(fs.existsSync(path.join(targetRoot, "物理", "量子力学", "量子态叠加.md")));
		assert.ok(fs.existsSync(path.join(targetRoot, "物理", "量子力学", "_索引.md")));
		assert.ok(fs.existsSync(path.join(targetRoot, "物理", "_索引.md")));
		assert.ok(fs.existsSync(path.join(targetRoot, "00-总览索引.md")));
		assert.ok(fs.existsSync(path.join(targetRoot, "原子笔记", "叠加原理.md")), "shared atomic note must be synced");
		assert.ok(!fs.existsSync(path.join(targetRoot, "数学2")), "unrelated folder must NOT be created");
		assert.ok(!fs.existsSync(path.join(targetRoot, "原子笔记", "正交基完备性.md")), "unrelated atomic note not synced");

		// Zero dangling links in partial Vault (e.g. unsynced chatB & unsynced n_basis_only must NOT be dangling [[...]])
		assertZeroDanglingLinks(targetRoot);

		// Now sync chatB -> upgrades links on shared 叠加原理.md & 00-总览索引.md cleanly
		const resB = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "chat", targetId: chatB.id }),
			}),
		);
		assert.equal(resB.status, 200);
		assert.ok(fs.existsSync(path.join(targetRoot, "数学2", "线性空间基.md")));
		assert.ok(fs.existsSync(path.join(targetRoot, "数学2", "_索引.md")));
		assert.ok(fs.existsSync(path.join(targetRoot, "原子笔记", "正交基完备性.md")));
		const sharedAfterB = fs.readFileSync(path.join(targetRoot, "原子笔记", "叠加原理.md"), "utf-8");
		assert.ok(sharedAfterB.includes("[[数学2/线性空间基#^msg-m-b|"));
		assert.ok(sharedAfterB.includes("[[原子笔记/正交基完备性|正交基完备性]]"));
		assertZeroDanglingLinks(targetRoot);

		// Folder-scoped recursive sync on 物理 (f-phys) updates child 量子力学 + parent 物理 + 00-总览索引 without reading 数学2
		const chatA2 = stores.chatStore.createChat("量子纠缠推导");
		stores.chatStore.saveMessages(chatA2.id, [{ ...msgBase, id: "m_a2", content: [{ type: "text", text: "纠缠态不可分解为直积。" }] }]);
		const curOrgScoped = stores.sourceOrganizationStore.read();
		stores.sourceOrganizationStore.write({
			...curOrgScoped,
			placements: {
				...curOrgScoped.placements,
				[chatA2.id]: { folderId: "f-qm" },
			},
		});
		stores.graphStore.appendNode({
			id: "n_entangle",
			name: "量子纠缠",
			statement: "Composite states that cannot be factored into product states.",
			aliases: [],
			createdAt: now,
			provenance: [{ chatId: chatA2.id, messageId: "m_a2" }],
		});
		stores.graphStore.appendChain({
			id: "arg_super_to_entangle",
			premises: ["n_shared"],
			conclusion: "n_entangle",
			createdAt: now,
			provenance: [{ chatId: chatA2.id, messageId: "m_a2" }],
		});

		const readIdsFolderSync: string[] = [];
		const origGetChat2 = stores.chatStore.getChat.bind(stores.chatStore);
		stores.chatStore.getChat = (id: string) => {
			readIdsFolderSync.push(id);
			return origGetChat2(id);
		};
		try {
			const resFolder = await syncPost(
				new Request("http://localhost:3000/api/obsidian/sync", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ scope: "folder", targetId: "f-phys" }),
				}),
			);
			assert.equal(resFolder.status, 200);
		} finally {
			stores.chatStore.getChat = origGetChat2;
		}
		assert.ok(!readIdsFolderSync.includes(chatB.id), "folder-scoped sync must NOT rescan unrelated chatB");
		assert.ok(fs.existsSync(path.join(targetRoot, "物理", "量子力学", "量子纠缠推导.md")));
		assert.ok(fs.existsSync(path.join(targetRoot, "原子笔记", "量子纠缠.md")));
		assert.ok(fs.readFileSync(path.join(targetRoot, "物理", "_索引.md"), "utf-8").includes("[[原子笔记/量子纠缠|量子纠缠]]"));
		assert.ok(fs.readFileSync(path.join(targetRoot, "原子笔记", "叠加原理.md"), "utf-8").includes("[[原子笔记/量子纠缠|量子纠缠]]"));
		assertZeroDanglingLinks(targetRoot);

		// Obsidian-side move/rename of an atomic note -> in-place update & updated wikilinks everywhere
		const oldBasisAbs = path.join(targetRoot, "原子笔记", "正交基完备性.md");
		const movedBasisAbs = path.join(targetRoot, "我的精选概念", "正交基手记.md");
		fs.mkdirSync(path.dirname(movedBasisAbs), { recursive: true });
		fs.renameSync(oldBasisAbs, movedBasisAbs);

		// Mutate an adjacent node slightly so sync refreshes references
		stores.graphStore.appendNode({
			id: "n_basis_only",
			name: "正交基完备性",
			statement: "Any Hilbert space vector expands uniquely in an orthonormal basis.",
			aliases: ["基展开"],
			createdAt: now,
			provenance: [{ chatId: chatB.id, messageId: "m_b" }],
		});

		const resObsMove = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(resObsMove.status, 200);
		assert.ok(!fs.existsSync(oldBasisAbs), "Obsidian-moved atomic note must NOT be recreated at default path");
		assert.ok(fs.existsSync(movedBasisAbs), "atomic note must stay at user's moved location");
		assert.ok(fs.readFileSync(movedBasisAbs, "utf-8").includes("Hilbert space vector expands uniquely"));
		assert.ok(fs.readFileSync(path.join(targetRoot, "原子笔记", "叠加原理.md"), "utf-8").includes("[[我的精选概念/正交基手记|正交基完备性]]"));
		assertZeroDanglingLinks(targetRoot);
	});
});


describe("Obsidian Three-Tier .canvas Graph Boards, Layout Projection & Migration (Ticket 07)", () => {
	function verifyCanvasFileOnDisk(
		canvasAbsPath: string,
		vaultRootDir: string,
		expectedPrefix: string,
	): {
		nodes: Array<{ id: string; type: string; x: number; y: number; width: number; height: number; file?: string; text?: string; label?: string; color?: string }>;
		edges: Array<{ id: string; fromNode: string; toNode: string; fromSide?: string; toSide?: string }>;
	} {
		assert.ok(fs.existsSync(canvasAbsPath), `missing canvas file: ${canvasAbsPath}`);
		const parsed = JSON.parse(fs.readFileSync(canvasAbsPath, "utf-8")) as {
			nodes: Array<{ id: string; type: string; x: number; y: number; width: number; height: number; file?: string; text?: string; label?: string; color?: string }>;
			edges: Array<{ id: string; fromNode: string; toNode: string; fromSide?: string; toSide?: string }>;
		};
		assert.ok(Array.isArray(parsed.nodes));
		assert.ok(Array.isArray(parsed.edges));

		const idSet = new Set<string>();
		let sawNonGroup = false;
		const groups: typeof parsed.nodes = [];
		const leafNodes: typeof parsed.nodes = [];

		for (const node of parsed.nodes) {
			assert.ok(typeof node.id === "string" && node.id.length > 0);
			assert.ok(!idSet.has(node.id), `duplicate node id ${node.id} in ${canvasAbsPath}`);
			idSet.add(node.id);
			assert.ok(Number.isInteger(node.x) && Number.isInteger(node.y));
			assert.ok(Number.isInteger(node.width) && node.width > 0);
			assert.ok(Number.isInteger(node.height) && node.height > 0);

			if (node.type === "group") {
				assert.equal(sawNonGroup, false, `group ${node.id} must precede non-group nodes in ${canvasAbsPath}`);
				groups.push(node);
			} else {
				sawNonGroup = true;
				leafNodes.push(node);
				if (node.type === "file") {
					assert.ok(typeof node.file === "string" && node.file.endsWith(".md"));
					if (expectedPrefix) {
						assert.ok(node.file.startsWith(`${expectedPrefix}/`), `file node must be Vault-relative (${expectedPrefix}/...): ${node.file}`);
					}
					const diskFile = path.join(vaultRootDir, ...node.file.split("/"));
					assert.ok(fs.existsSync(diskFile), `canvas file node points to missing disk note: ${diskFile}`);
				}
			}
		}

		const overlap = (a: (typeof parsed.nodes)[number], b: (typeof parsed.nodes)[number]) =>
			!(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y);

		for (let i = 0; i < leafNodes.length; i++) {
			for (let j = i + 1; j < leafNodes.length; j++) {
				assert.equal(overlap(leafNodes[i]!, leafNodes[j]!), false, `overlapping nodes in ${canvasAbsPath}`);
			}
		}
		for (let i = 0; i < groups.length; i++) {
			for (let j = i + 1; j < groups.length; j++) {
				assert.equal(overlap(groups[i]!, groups[j]!), false, `overlapping groups in ${canvasAbsPath}`);
			}
		}

		for (const edge of parsed.edges) {
			assert.ok(idSet.has(edge.fromNode), `missing fromNode ${edge.fromNode} in ${canvasAbsPath}`);
			assert.ok(idSet.has(edge.toNode), `missing toNode ${edge.toNode} in ${canvasAbsPath}`);
		}
		return parsed;
	}

	it("generates three-tier .canvas boards, preserves positions & depth layout, handles single/multi-premise topology, scoped sync, folder migration, and Obsidian-side atomic note moves", async () => {
		const { stores } = await import("../src/server/stores.ts");
		const { PUT: putSettings } = await import("../app/api/settings/[section]/route.ts");
		const { POST: syncPost } = await import("../app/api/obsidian/sync/route.ts");

		// Reset state cleanly
		for (const c of stores.chatStore.listChats()) {
			stores.chatStore.deleteChat(c.id);
		}
		stores.graphStore.rewriteLedgers({ nodes: [], chains: [], coverage: [], checkpoints: [] });
		stores.graphStore.deleteSources(new Set(stores.graphStore.readSources().map((s) => s.id)));
		stores.sourceOrganizationStore.write({ version: 1, folders: [], placements: {} });
		stores.graphStore.writePositions({});

		const vaultDir = path.join(TMP_ROOT, "vault-ticket07-e2e");
		fs.mkdirSync(vaultDir, { recursive: true });
		await putSettings(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: vaultDir, rootFolder: "LearnHarness", autoSync: false }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);

		const now = "2026-12-06T00:00:00.000Z";
		const msgBase = {
			role: "assistant" as const,
			api: "openai-responses" as const,
			provider: "openai",
			model: "gpt-4o",
			usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop" as const,
			timestamp: 1000,
		};

		// 1. Teach session with PlanTree + quiz
		const teachChat = stores.chatStore.createChat("注意力缩放推导");
		stores.chatStore.saveTree(teachChat.id, {
			version: 1,
			nodes: [
				{ id: "stage-var", title: "点积方差直觉", summary: "随机向量内积的尺度规律" },
				{ id: "stage-scale", title: "缩放稳定梯度", summary: "除以根号 d_k 防止饱和" },
			],
			edges: [{ from: "stage-var", to: "stage-scale" }],
		});
		stores.chatStore.saveMessages(teachChat.id, [
			{
				...msgBase,
				id: "m_t1",
				content: [
					{ type: "text", text: "点积方差随维度 $d_k$ 线性增长。" },
					{
						type: "toolCall",
						id: "q_t1",
						name: "quiz",
						arguments: {
							type: "check",
							nodeId: "stage-var",
							question: "独立单位方差向量的点积方差是多少？",
							correctAnswer: "d_k",
						},
					},
				],
			},
			{
				id: "r_t1",
				role: "toolResult",
				toolCallId: "q_t1",
				toolName: "quiz",
				isError: false,
				timestamp: 1001,
				content: [{ type: "text", text: "Correct" }],
				details: { questionText: "独立单位方差向量的点积方差是多少？", correct: true, answers: ["d_k"] },
			},
			{
				...msgBase,
				id: "m_t2",
				content: [
					{ type: "text", text: "因此除以 $\\sqrt{d_k}$ 保持方差为 1。" },
					{
						type: "toolCall",
						id: "q_t2",
						name: "quiz",
						arguments: {
							type: "check",
							nodeId: "stage-scale",
							question: "为什么要除以 $\\sqrt{d_k}$？",
							correctAnswer: "维持方差为 1",
						},
					},
				],
			},
			{
				id: "r_t2",
				role: "toolResult",
				toolCallId: "q_t2",
				toolName: "quiz",
				isError: false,
				timestamp: 1002,
				content: [{ type: "text", text: "Dont know" }],
				details: { questionText: "为什么要除以 $\\sqrt{d_k}$？", dontKnow: true },
			},
		]);

		// 2. Sectioned paper session with reading route + section propositions
		const paperChat = stores.chatStore.createChat("Attention Is All You Need", "paper", {
			source: { kind: "mineru-cache", cacheKey: "k_t07", label: "attention.pdf" },
			status: "ready",
			sectionMode: "threads",
			activeSectionId: "sec-attn",
			outline: {
				version: 1,
				sections: [
					{ id: "sec-intro", title: "1 Introduction", depth: 1, pageStart: 1, pageEnd: 2, source: "body" },
					{ id: "sec-attn", title: "3.2 Attention", depth: 1, pageStart: 3, pageEnd: 4, source: "body" },
				],
			},
			sections: {
				overview: {
					sectionId: "overview",
					updatedAt: now,
					messages: [{ ...msgBase, id: "m_pov", content: [{ type: "text", text: "全篇核心提出 Transformer 架构。" }] }],
				},
				"sec-intro": {
					sectionId: "sec-intro",
					updatedAt: now,
					messages: [],
				},
				"sec-attn": {
					sectionId: "sec-attn",
					updatedAt: now,
					messages: [{ ...msgBase, id: "m_pattn", content: [{ type: "text", text: "缩放点积注意力抑制 Softmax 饱和。" }] }],
				},
			},
		});

		// 3. Practice-only folder (must NOT get _知识图谱.canvas because it has 0 knowledge nodes)
		const practiceOnlyChat = stores.chatStore.createChat("纯刷题热身", "practice");
		stores.chatStore.saveMessages(practiceOnlyChat.id, [
			{ ...msgBase, id: "m_po", content: [{ type: "text", text: "练习一下。" }] },
		]);

		stores.sourceOrganizationStore.write({
			version: 1,
			folders: [
				{ id: "f-math", name: "数学", parentId: null, createdAt: now },
				{ id: "f-linalg", name: "线性代数", parentId: "f-math", createdAt: now },
				{ id: "f-ai", name: "人工智能", parentId: null, createdAt: now },
				{ id: "f-papers", name: "论文精读", parentId: "f-ai", createdAt: now },
				{ id: "f-prac", name: "纯练习区", parentId: null, createdAt: now },
			],
			placements: {
				[teachChat.id]: { folderId: "f-linalg" },
				[paperChat.id]: { folderId: "f-papers" },
				[practiceOnlyChat.id]: { folderId: "f-prac" },
			},
		});

		stores.graphStore.appendNode({
			id: "n_var",
			name: "点积方差随维度增长",
			statement: "Variance of dot product grows linearly with $d_k$.",
			aliases: [],
			createdAt: now,
			provenance: [{ chatId: teachChat.id, messageId: "m_t1" }],
		});
		stores.graphStore.appendNode({
			id: "n_sat",
			name: "大输入导致 Softmax 饱和",
			statement: "Large logits cause vanishing gradients in softmax.",
			aliases: [],
			createdAt: now,
			provenance: [{ chatId: teachChat.id, messageId: "m_t1" }],
		});
		stores.graphStore.appendNode({
			id: "n_scale",
			name: "缩放点积注意力",
			statement: "Dividing dot products by $\\sqrt{d_k}$ keeps variance at $1$.",
			aliases: [],
			createdAt: now,
			provenance: [
				{ chatId: teachChat.id, messageId: "m_t2" },
				{ chatId: paperChat.id, messageId: "m_pattn", sectionId: "sec-attn" },
			],
		});
		stores.graphStore.appendNode({
			id: "n_trans",
			name: "纯注意力序列建模",
			statement: "Transformer models global dependencies in $O(1)$ path length.",
			aliases: [],
			createdAt: now,
			provenance: [{ chatId: paperChat.id, messageId: "m_pov", sectionId: "overview" }],
		});

		stores.graphStore.appendChain({
			id: "arg_multi",
			premises: ["n_var", "n_sat"],
			conclusion: "n_scale",
			createdAt: now,
			provenance: [{ chatId: teachChat.id, messageId: "" }],
		});
		stores.graphStore.appendChain({
			id: "arg_single",
			premises: ["n_scale"],
			conclusion: "n_trans",
			createdAt: now,
			provenance: [{ chatId: paperChat.id, messageId: "" }],
		});

		// Persist LearnHarness resting positions so root & folder boards project them
		stores.graphStore.writePositions({
			n_var: { x: -120, y: -40 },
			n_sat: { x: -116, y: 40 },
			arg_multi: { x: -50, y: 0 },
			n_scale: { x: 20, y: 0 },
			n_trans: { x: 140, y: 0 },
		});

		// 1. Scoped sync for teachChat first -> creates only teachChat folder/session/root canvases, no unrelated AI/papers folder
		const resScoped = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "chat", targetId: teachChat.id }),
			}),
		);
		assert.equal(resScoped.status, 200);

		const targetRoot = path.join(vaultDir, "LearnHarness");
		assert.ok(fs.existsSync(path.join(targetRoot, "00-全库知识图谱.canvas")));
		assert.ok(fs.existsSync(path.join(targetRoot, "数学", "_知识图谱.canvas")));
		assert.ok(fs.existsSync(path.join(targetRoot, "数学", "线性代数", "_知识图谱.canvas")));
		assert.ok(fs.existsSync(path.join(targetRoot, "数学", "线性代数", "注意力缩放推导-知识图谱.canvas")));
		assert.ok(!fs.existsSync(path.join(targetRoot, "人工智能")), "scoped chat sync must not create unrelated AI folder");

		// Root canvas during partial sync must NOT emit unsynced n_trans
		const partialRootCanvas = verifyCanvasFileOnDisk(
			path.join(targetRoot, "00-全库知识图谱.canvas"),
			vaultDir,
			"LearnHarness",
		);
		assert.equal(partialRootCanvas.nodes.filter((n) => n.type === "file").length, 3);

		// 2. Full sync -> creates all three tiers across teach, paper, folders, and root
		const resFull = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(resFull.status, 200);

		const rootCanvasPath = path.join(targetRoot, "00-全库知识图谱.canvas");
		const mathCanvasPath = path.join(targetRoot, "数学", "_知识图谱.canvas");
		const linalgCanvasPath = path.join(targetRoot, "数学", "线性代数", "_知识图谱.canvas");
		const aiCanvasPath = path.join(targetRoot, "人工智能", "_知识图谱.canvas");
		const papersCanvasPath = path.join(targetRoot, "人工智能", "论文精读", "_知识图谱.canvas");
		const teachCanvasPath = path.join(targetRoot, "数学", "线性代数", "注意力缩放推导-知识图谱.canvas");
		const paperCanvasPath = path.join(targetRoot, "人工智能", "论文精读", "Attention Is All You Need", "00-论文知识图谱.canvas");

		const rootCanvas = verifyCanvasFileOnDisk(rootCanvasPath, vaultDir, "LearnHarness");
		verifyCanvasFileOnDisk(mathCanvasPath, vaultDir, "LearnHarness");
		verifyCanvasFileOnDisk(linalgCanvasPath, vaultDir, "LearnHarness");
		verifyCanvasFileOnDisk(aiCanvasPath, vaultDir, "LearnHarness");
		verifyCanvasFileOnDisk(papersCanvasPath, vaultDir, "LearnHarness");
		const teachCanvas = verifyCanvasFileOnDisk(teachCanvasPath, vaultDir, "LearnHarness");
		const paperCanvas = verifyCanvasFileOnDisk(paperCanvasPath, vaultDir, "LearnHarness");

		// Node-less practice-only folder must NOT have _知识图谱.canvas or canvas link in _索引.md
		assert.ok(!fs.existsSync(path.join(targetRoot, "纯练习区", "_知识图谱.canvas")));
		assert.ok(!fs.readFileSync(path.join(targetRoot, "纯练习区", "_索引.md"), "utf-8").includes("_知识图谱.canvas"));

		// Verify Root canvas topology, groups & projected positions (n_var left of n_trans)
		assert.equal(rootCanvas.nodes.filter((n) => n.type === "file").length, 4);
		assert.equal(rootCanvas.nodes.filter((n) => n.type === "text" && n.text === "⟹").length, 1);
		assert.ok(rootCanvas.nodes.filter((n) => n.type === "group").length >= 2);
		const rootVar = rootCanvas.nodes.find((n) => n.file?.endsWith("点积方差随维度增长.md"))!;
		const rootTrans = rootCanvas.nodes.find((n) => n.file?.endsWith("纯注意力序列建模.md"))!;
		assert.ok(rootVar.x < rootTrans.x, "projected LearnHarness positions keep n_var left of n_trans");

		// Verify Teach & Paper Tier-3 canvases
		assert.ok(teachCanvas.nodes.some((n) => n.type === "text" && n.text?.includes("点积方差直觉")));
		assert.ok(teachCanvas.nodes.some((n) => n.type === "file" && n.file?.endsWith("缩放点积注意力.md")));
		assert.ok(paperCanvas.nodes.some((n) => n.type === "text" && n.text?.includes("3.2 Attention")));
		assert.ok(paperCanvas.nodes.some((n) => n.type === "group" && n.label?.includes("3.2 Attention")));
		assert.ok(paperCanvas.nodes.some((n) => n.type === "file" && n.file?.endsWith("纯注意力序列建模.md")));

		// Verify Markdown wikilinks point to .canvas boards with zero dangling links
		assert.ok(fs.readFileSync(path.join(targetRoot, "00-总览索引.md"), "utf-8").includes("[[00-全库知识图谱.canvas|"));
		assert.ok(fs.readFileSync(path.join(targetRoot, "数学", "线性代数", "_索引.md"), "utf-8").includes("[[数学/线性代数/_知识图谱.canvas|"));
		assert.ok(fs.readFileSync(path.join(targetRoot, "数学", "线性代数", "注意力缩放推导.md"), "utf-8").includes("[[数学/线性代数/注意力缩放推导-知识图谱.canvas|"));
		assert.ok(fs.readFileSync(path.join(targetRoot, "人工智能", "论文精读", "Attention Is All You Need", "00-论文总览.md"), "utf-8").includes("[[人工智能/论文精读/Attention Is All You Need/00-论文知识图谱.canvas|"));

		// 3. Re-sync unchanged -> canvases are skipped cleanly
		const resRepeat = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		const reportRepeat = (await resRepeat.json()) as {
			created: Array<{ lhId: string }>;
			updated: Array<{ lhId: string }>;
			conflicts: Array<{ lhId: string }>;
		};
		assert.equal(reportRepeat.created.length, 0);
		assert.equal(reportRepeat.updated.length, 0);
		assert.equal(reportRepeat.conflicts.length, 0);

		// 4. Clean recompute if someone tampers with managed .canvas (ADR 0010 #5: no conflict block)
		fs.writeFileSync(rootCanvasPath, '{"nodes":[],"edges":[]}', "utf-8");
		const resRecompute = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		const reportRecompute = (await resRecompute.json()) as {
			updated: Array<{ lhId: string }>;
			conflicts: Array<{ lhId: string }>;
		};
		assert.equal(reportRecompute.conflicts.length, 0);
		assert.ok(reportRecompute.updated.some((u) => u.lhId === "canvas:root"));
		assert.equal(verifyCanvasFileOnDisk(rootCanvasPath, vaultDir, "LearnHarness").nodes.filter((n) => n.type === "file").length, 4);

		// 5. LearnHarness folder rename/reparent + Obsidian-side atomic note move -> migrates canvases & updates all file node paths
		const movedAtomicSrc = path.join(targetRoot, "原子笔记", "缩放点积注意力.md");
		const movedAtomicDst = path.join(targetRoot, "核心概念", "缩放点积注意力手记.md");
		fs.mkdirSync(path.dirname(movedAtomicDst), { recursive: true });
		fs.renameSync(movedAtomicSrc, movedAtomicDst);

		const curOrg = stores.sourceOrganizationStore.read();
		stores.sourceOrganizationStore.write({
			...curOrg,
			folders: [
				{ id: "f-sci", name: "理学", parentId: null, createdAt: now },
				{ id: "f-math", name: "数学", parentId: "f-sci", createdAt: now },
				{ id: "f-linalg", name: "应用数学", parentId: "f-math", createdAt: now },
				{ id: "f-ai", name: "人工智能", parentId: null, createdAt: now },
				{ id: "f-papers", name: "经典论文", parentId: "f-ai", createdAt: now },
				{ id: "f-prac", name: "纯练习区", parentId: null, createdAt: now },
			],
		});

		const resMoved = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(resMoved.status, 200);

		// Old migrated canvas files & empty dirs removed
		assert.ok(!fs.existsSync(mathCanvasPath));
		assert.ok(!fs.existsSync(linalgCanvasPath));
		assert.ok(!fs.existsSync(teachCanvasPath));
		assert.ok(!fs.existsSync(papersCanvasPath));
		assert.ok(!fs.existsSync(paperCanvasPath));
		assert.ok(!fs.existsSync(path.join(targetRoot, "数学")), "old empty 数学 tree cleaned up");

		// New migrated canvases exist and point to Obsidian-moved atomic note path!
		const newLinalgCanvas = verifyCanvasFileOnDisk(
			path.join(targetRoot, "理学", "数学", "应用数学", "_知识图谱.canvas"),
			vaultDir,
			"LearnHarness",
		);
		const newTeachCanvas = verifyCanvasFileOnDisk(
			path.join(targetRoot, "理学", "数学", "应用数学", "注意力缩放推导-知识图谱.canvas"),
			vaultDir,
			"LearnHarness",
		);
		const newPaperCanvas = verifyCanvasFileOnDisk(
			path.join(targetRoot, "人工智能", "经典论文", "Attention Is All You Need", "00-论文知识图谱.canvas"),
			vaultDir,
			"LearnHarness",
		);
		const updatedRoot = verifyCanvasFileOnDisk(rootCanvasPath, vaultDir, "LearnHarness");

		const expectedMovedVaultFile = "LearnHarness/核心概念/缩放点积注意力手记.md";
		assert.ok(updatedRoot.nodes.some((n) => n.type === "file" && n.file === expectedMovedVaultFile));
		assert.ok(newLinalgCanvas.nodes.some((n) => n.type === "file" && n.file === expectedMovedVaultFile));
		assert.ok(newTeachCanvas.nodes.some((n) => n.type === "file" && n.file === expectedMovedVaultFile));
		assert.ok(newPaperCanvas.nodes.some((n) => n.type === "file" && n.file === expectedMovedVaultFile));

		// Also verify every wikilink in the whole Vault (including .canvas entries) resolves cleanly
		assertZeroDanglingLinks(targetRoot);
	});

	it("cleans stale folder _知识图谱.canvas when last knowledge chat moves out, supports rootFolder='' and legacy single-stream paper canvas", async () => {
		const { stores } = await import("../src/server/stores.ts");
		const { PUT: putSettings } = await import("../app/api/settings/[section]/route.ts");
		const { POST: syncPost } = await import("../app/api/obsidian/sync/route.ts");

		for (const c of stores.chatStore.listChats()) {
			stores.chatStore.deleteChat(c.id);
		}
		stores.graphStore.rewriteLedgers({ nodes: [], chains: [], coverage: [], checkpoints: [] });
		stores.graphStore.deleteSources(new Set(stores.graphStore.readSources().map((s) => s.id)));
		stores.sourceOrganizationStore.write({ version: 1, folders: [], placements: {} });
		stores.graphStore.writePositions({});

		const vaultDir = path.join(TMP_ROOT, "vault-ticket07-root-empty");
		fs.mkdirSync(vaultDir, { recursive: true });
		await putSettings(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: vaultDir, rootFolder: "", autoSync: false }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);

		const now = "2026-12-06T00:00:00.000Z";
		const msgBase = {
			role: "assistant" as const,
			api: "openai-responses" as const,
			provider: "openai",
			model: "gpt-4o",
			usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop" as const,
			timestamp: 1000,
		};

		const legacyPaper = stores.chatStore.createChat("经典卷积网络", "paper", {
			source: { kind: "mineru-cache", cacheKey: "k_leg_07", label: "lenet.pdf" },
			status: "ready",
		});
		stores.chatStore.saveMessages(legacyPaper.id, [
			{ ...msgBase, id: "m_leg", content: [{ type: "text", text: "局部感受野与权重共享减少参数。" }] },
		]);

		const prac = stores.chatStore.createChat("卷积练习", "practice");
		stores.chatStore.saveMessages(prac.id, [{ ...msgBase, id: "m_pr", content: [{ type: "text", text: "计算输出尺寸。" }] }]);

		stores.sourceOrganizationStore.write({
			version: 1,
			folders: [
				{ id: "f-cv", name: "计算机视觉", parentId: null, createdAt: now },
				{ id: "f-dest", name: "已归档专题", parentId: null, createdAt: now },
			],
			placements: {
				[legacyPaper.id]: { folderId: "f-cv" },
				[prac.id]: { folderId: "f-cv" },
			},
		});

		stores.graphStore.appendNode({
			id: "n_conv",
			name: "卷积权重共享",
			statement: "Convolutional kernels share weights across spatial positions.",
			aliases: [],
			createdAt: now,
			provenance: [{ chatId: legacyPaper.id, messageId: "m_leg" }],
		});

		const res1 = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(res1.status, 200);

		const cvCanvas = path.join(vaultDir, "计算机视觉", "_知识图谱.canvas");
		const legCanvas = path.join(vaultDir, "计算机视觉", "经典卷积网络-知识图谱.canvas");
		const parsedLeg = verifyCanvasFileOnDisk(legCanvas, vaultDir, "");
		assert.ok(parsedLeg.nodes.some((n) => n.type === "file" && n.file === "原子笔记/卷积权重共享.md"));
		verifyCanvasFileOnDisk(cvCanvas, vaultDir, "");
		assert.ok(fs.readFileSync(path.join(vaultDir, "计算机视觉", "经典卷积网络.md"), "utf-8").includes("[[计算机视觉/经典卷积网络-知识图谱.canvas|"));
		assertZeroDanglingLinks(vaultDir);

		// Move legacyPaper from f-cv to f-dest while prac remains in f-cv -> f-cv loses all knowledge nodes
		const curOrg = stores.sourceOrganizationStore.read();
		stores.sourceOrganizationStore.write({
			...curOrg,
			placements: {
				...curOrg.placements,
				[legacyPaper.id]: { folderId: "f-dest" },
			},
		});

		const res2 = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "chat", targetId: legacyPaper.id }),
			}),
		);
		assert.equal(res2.status, 200);

		assert.ok(!fs.existsSync(cvCanvas), "stale folder _知识图谱.canvas must be removed when folder no longer has knowledge nodes");
		assert.ok(!fs.existsSync(legCanvas), "old session canvas must migrate");
		assert.ok(!fs.readFileSync(path.join(vaultDir, "计算机视觉", "_索引.md"), "utf-8").includes("_知识图谱.canvas"));
		verifyCanvasFileOnDisk(path.join(vaultDir, "已归档专题", "_知识图谱.canvas"), vaultDir, "");
		verifyCanvasFileOnDisk(path.join(vaultDir, "已归档专题", "经典卷积网络-知识图谱.canvas"), vaultDir, "");
		assertZeroDanglingLinks(vaultDir);
	});
});

describe("Review fixes — manifest schema refusal & partial sync index fallback", () => {
	it("refuses newer obsidian-manifest schema versions (version > 1) without overwriting", async () => {
		const { createObsidianManifestStore } = await import("../src/store/obsidian-manifest.ts");
		const manifestFile = path.join(TMP_ROOT, "future-manifest.json");
		const futurePayload = JSON.stringify({ version: 2, entries: { "chat:1": {} }, weakPoints: [] }, null, 2);
		fs.writeFileSync(manifestFile, futurePayload, "utf-8");

		const manifestStore = createObsidianManifestStore(manifestFile);
		assert.throws(() => manifestStore.read(), /newer|version 2/i);
		assert.throws(
			() =>
				manifestStore.write({
					version: 2,
					entries: {},
				}),
			/newer|version 2/i,
		);
		assert.equal(fs.readFileSync(manifestFile, "utf-8"), futurePayload);
	});

	it("avoids emitting [[undefined|...]] in index files during partial sync when untouched folders lack _索引.md", async () => {
		const { stores } = await import("../src/server/stores.ts");
		const { PUT: putSettings } = await import("../app/api/settings/[section]/route.ts");
		const { POST: syncPost } = await import("../app/api/obsidian/sync/route.ts");

		for (const c of stores.chatStore.listChats()) {
			stores.chatStore.deleteChat(c.id);
		}
		stores.graphStore.rewriteLedgers({ nodes: [], chains: [], coverage: [], checkpoints: [] });
		stores.graphStore.deleteSources(new Set(stores.graphStore.readSources().map((s) => s.id)));
		stores.sourceOrganizationStore.write({ version: 1, folders: [], placements: {} });
		stores.graphStore.writePositions({});
		const manifestPath = path.join(TMP_DATA, "obsidian-sync-manifest.json");
		if (fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath);

		const vaultDir = path.join(TMP_ROOT, "vault-partial-no-undef");
		fs.mkdirSync(vaultDir, { recursive: true });
		await putSettings(
			new Request("http://localhost:3000/api/settings/obsidian", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: vaultDir, rootFolder: "LearnHarness", autoSync: false }),
			}),
			{ params: Promise.resolve({ section: "obsidian" }) },
		);

		const now = "2026-12-06T00:00:00.000Z";
		const msgBase = {
			role: "assistant" as const,
			api: "openai-responses" as const,
			provider: "openai",
			model: "gpt-4o",
			usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop" as const,
			timestamp: 1000,
		};

		const syncedChat = stores.chatStore.createChat("部分同步会话");
		stores.chatStore.saveMessages(syncedChat.id, [{ ...msgBase, id: "m_ps1", content: [{ type: "text", text: "局部讲解内容。" }] }]);

		const untouchedTop = stores.chatStore.createChat("未同步顶层目录会话");
		stores.chatStore.saveMessages(untouchedTop.id, [{ ...msgBase, id: "m_ps2", content: [{ type: "text", text: "待后续同步。" }] }]);

		const untouchedSub = stores.chatStore.createChat("未同步子目录会话");
		stores.chatStore.saveMessages(untouchedSub.id, [{ ...msgBase, id: "m_ps3", content: [{ type: "text", text: "待后续子目录同步。" }] }]);

		stores.sourceOrganizationStore.write({
			version: 1,
			folders: [
				{ id: "f-active-parent", name: "已同步父目录", parentId: null, createdAt: now },
				{ id: "f-untouched-sub", name: "未同步子目录", parentId: "f-active-parent", createdAt: now },
				{ id: "f-untouched-top", name: "未同步顶层目录", parentId: null, createdAt: now },
			],
			placements: {
				[syncedChat.id]: { folderId: "f-active-parent" },
				[untouchedSub.id]: { folderId: "f-untouched-sub" },
				[untouchedTop.id]: { folderId: "f-untouched-top" },
			},
		});

		// Sync only the two untouched chats first so their notes exist in Vault, then remove their `_索引.md` files before partial sync
		await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "chat", targetId: untouchedTop.id }),
			}),
		);
		await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "chat", targetId: untouchedSub.id }),
			}),
		);

		const targetRoot = path.join(vaultDir, "LearnHarness");
		fs.unlinkSync(path.join(targetRoot, "未同步顶层目录", "_索引.md"));
		fs.unlinkSync(path.join(targetRoot, "已同步父目录", "未同步子目录", "_索引.md"));

		const res = await syncPost(
			new Request("http://localhost:3000/api/obsidian/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "chat", targetId: syncedChat.id }),
			}),
		);
		assert.equal(res.status, 200);

		const rootIndex = fs.readFileSync(path.join(targetRoot, "00-总览索引.md"), "utf-8");
		const parentIndex = fs.readFileSync(path.join(targetRoot, "已同步父目录", "_索引.md"), "utf-8");
		assert.equal(rootIndex.includes("[[undefined"), false, "root index must never contain [[undefined");
		assert.equal(parentIndex.includes("[[undefined"), false, "parent index must never contain [[undefined");
		assert.ok(rootIndex.includes("未同步顶层目录"));
		assert.ok(parentIndex.includes("未同步子目录"));
		assertZeroDanglingLinks(targetRoot);
	});
});

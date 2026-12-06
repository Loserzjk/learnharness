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
		assert.equal(report1.created.length, 2);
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
		assert.equal(report2.skipped.length, 2);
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
		assert.equal(report3.updated.length, 1);
		assert.equal(report3.skipped.length, 1);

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
		assert.equal(folderReport.created.length, 2);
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

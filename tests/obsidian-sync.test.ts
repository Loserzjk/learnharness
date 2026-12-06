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

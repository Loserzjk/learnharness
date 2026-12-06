import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { after, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-obsidian-zip-test-"));
const TMP_DATA = path.join(TMP_ROOT, "data");
const TMP_AUTH = path.join(TMP_ROOT, "auth.json");
fs.mkdirSync(TMP_DATA, { recursive: true });
fs.writeFileSync(TMP_AUTH, "{}", "utf-8");

process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = TMP_AUTH;

after(() => {
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

/** Independent PKZIP reader using Central Directory + EOCD + zlib.inflateRawSync. */
function extractZipBytes(zipBytes: Uint8Array): Map<string, Buffer> {
	const buf = Buffer.from(zipBytes);
	// Find EOCD signature 0x06054b50 from end
	let eocdOffset = -1;
	for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
		if (buf.readUInt32LE(i) === 0x06054b50) {
			eocdOffset = i;
			break;
		}
	}
	assert.notEqual(eocdOffset, -1, "Missing PKZIP End of Central Directory signature");
	const totalEntries = buf.readUInt16LE(eocdOffset + 10);
	const cdOffset = buf.readUInt32LE(eocdOffset + 16);

	const out = new Map<string, Buffer>();
	let ptr = cdOffset;
	for (let i = 0; i < totalEntries; i++) {
		assert.equal(buf.readUInt32LE(ptr), 0x02014b50, `Invalid Central Directory signature at entry ${i}`);
		const flags = buf.readUInt16LE(ptr + 8);
		const method = buf.readUInt16LE(ptr + 10);
		const expectedCrc = buf.readUInt32LE(ptr + 16);
		const compSize = buf.readUInt32LE(ptr + 20);
		const uncompSize = buf.readUInt32LE(ptr + 24);
		const nameLen = buf.readUInt16LE(ptr + 28);
		const extraLen = buf.readUInt16LE(ptr + 30);
		const commentLen = buf.readUInt16LE(ptr + 32);
		const localHeaderOffset = buf.readUInt32LE(ptr + 42);

		const nameBuf = buf.subarray(ptr + 46, ptr + 46 + nameLen);
		const name = (flags & 0x0800) !== 0 ? nameBuf.toString("utf8") : nameBuf.toString("latin1");
		ptr += 46 + nameLen + extraLen + commentLen;

		assert.equal(buf.readUInt32LE(localHeaderOffset), 0x04034b50, `Invalid Local File Header for ${name}`);
		const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
		const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
		const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
		const compData = buf.subarray(dataStart, dataStart + compSize);

		let raw: Buffer;
		if (method === 0) {
			raw = Buffer.from(compData);
		} else if (method === 8) {
			raw = zlib.inflateRawSync(compData);
		} else {
			throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
		}
		assert.equal(raw.length, uncompSize, `Uncompressed size mismatch for ${name}`);
		assert.equal(zlib.crc32(raw) >>> 0, expectedCrc >>> 0, `CRC32 mismatch for ${name}`);
		out.set(name, raw);
	}
	return out;
}

describe("Ticket 09 Slice 1: Pure JS/Node zero-dependency ZIP writer", () => {
	it("creates valid PKZIP archive with UTF-8 Chinese paths, DEFLATE compression, binary assets, and empty-archive support", async () => {
		const { buildZipArchive } = await import("../src/core/obsidian-zip.ts");

		const emptyZip = buildZipArchive([], {
			deflateRaw: (data) => new Uint8Array(zlib.deflateRawSync(data)),
		});
		const emptyExtracted = extractZipBytes(emptyZip);
		assert.equal(emptyExtracted.size, 0);

		const longText = "量子力学与波函数演化。".repeat(40);
		const binaryPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);

		const zipBytes = buildZipArchive(
			[
				{ path: "00-总览索引.md", data: longText },
				{ path: "原子笔记/量子叠加.md", data: "# 量子叠加\n[[00-总览索引]]\n" },
				{ path: "资源/img-123.png", data: binaryPng },
			],
			{
				deflateRaw: (data) => new Uint8Array(zlib.deflateRawSync(data)),
				now: new Date("2026-12-06T12:00:00Z"),
			},
		);

		const extracted = extractZipBytes(zipBytes);
		assert.equal(extracted.get("00-总览索引.md")?.toString("utf-8"), longText);
		assert.equal(extracted.get("原子笔记/量子叠加.md")?.toString("utf-8"), "# 量子叠加\n[[00-总览索引]]\n");
		assert.deepEqual(extracted.get("资源/img-123.png"), binaryPng);

		// Also verify OS-level unzip compatibility on Windows if PowerShell Expand-Archive is available
		if (process.platform === "win32") {
			const zipFile = path.join(TMP_ROOT, "slice1.zip");
			const unzipDir = path.join(TMP_ROOT, "slice1-out");
			fs.writeFileSync(zipFile, zipBytes);
			execFileSync(
				"powershell",
				["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${zipFile}' -DestinationPath '${unzipDir}' -Force`],
				{ stdio: "pipe" },
			);
			assert.equal(fs.readFileSync(path.join(unzipDir, "00-总览索引.md"), "utf-8"), longText);
			assert.deepEqual(fs.readFileSync(path.join(unzipDir, "资源", "img-123.png")), binaryPng);
		}
	});
});

function assertZeroDanglingLinksAndCanvases(extracted: Map<string, Buffer>): void {
	const mdContents = new Map<string, string>();
	const allPaths = new Set<string>(extracted.keys());
	const allBasenames = new Set<string>();
	for (const p of extracted.keys()) {
		const base = p.split("/").pop() ?? p;
		allBasenames.add(base);
		if (p.endsWith(".md")) {
			mdContents.set(p.replace(/\.md$/i, ""), extracted.get(p)!.toString("utf-8"));
		}
	}

	// Check every wikilink & embed in every .md file
	for (const [relNoExt, content] of mdContents.entries()) {
		// Strip fenced code blocks and inline code so code examples don't false-positive
		const stripped = content.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]+`/g, "");
		const linkRe = /(!?\[\[([^\]]+)\]\])/g;
		let m: RegExpExecArray | null;
		while ((m = linkRe.exec(stripped)) !== null) {
			const isEmbed = m[1]!.startsWith("!");
			const rawInner = m[2]!;
			const targetPart = rawInner.split(/\\?\|/)[0]!.trim();
			const [noteRef, blockRef] = targetPart.split("#");
			const cleanRef = (noteRef ?? "").trim();
			if (!cleanRef) continue;

			if (!cleanRef.endsWith(".md") && /\.(png|jpe?g|gif|webp|svg|pdf|html)$/i.test(cleanRef)) {
				const foundAsset = allPaths.has(cleanRef) || allPaths.has(`资源/${cleanRef}`) || (isEmbed && allBasenames.has(cleanRef));
				assert.equal(foundAsset, true, `Dangling asset link ${m[1]} in ${relNoExt}.md`);
				continue;
			}

			if (cleanRef.endsWith(".canvas")) {
				assert.equal(allPaths.has(cleanRef), true, `Dangling canvas wikilink [[${cleanRef}]] in ${relNoExt}.md`);
				continue;
			}

			const targetNoExt = cleanRef.replace(/\.md$/i, "");
			assert.equal(
				mdContents.has(targetNoExt),
				true,
				`Dangling wikilink [[${cleanRef}]] in ${relNoExt}.md (available: ${Array.from(mdContents.keys()).join(", ")})`,
			);
			if (blockRef && blockRef.startsWith("^")) {
				const targetContent = mdContents.get(targetNoExt)!;
				assert.equal(
					targetContent.includes(blockRef),
					true,
					`Dangling block anchor [[${cleanRef}#${blockRef}]] in ${relNoExt}.md`,
				);
			}
		}
	}

	// Check every .canvas file's file nodes
	for (const [relPath, buf] of extracted.entries()) {
		if (!relPath.endsWith(".canvas")) continue;
		const doc = JSON.parse(buf.toString("utf-8")) as {
			nodes: Array<{ id: string; type: string; file?: string }>;
			edges: Array<{ id: string; fromNode: string; toNode: string }>;
		};
		assert.ok(Array.isArray(doc.nodes), `Canvas ${relPath} missing nodes array`);
		assert.ok(Array.isArray(doc.edges), `Canvas ${relPath} missing edges array`);
		const nodeIds = new Set(doc.nodes.map((n) => n.id));
		for (const node of doc.nodes) {
			if (node.type === "file") {
				assert.ok(node.file, `Canvas ${relPath} file node ${node.id} missing file path`);
				assert.equal(
					allPaths.has(node.file),
					true,
					`Dangling canvas file node "${node.file}" in ${relPath}`,
				);
			}
		}
		for (const edge of doc.edges) {
			assert.ok(nodeIds.has(edge.fromNode), `Canvas ${relPath} edge missing fromNode ${edge.fromNode}`);
			assert.ok(nodeIds.has(edge.toNode), `Canvas ${relPath} edge missing toNode ${edge.toNode}`);
		}
	}
}

describe("Ticket 09 Slice 2: Offline ZIP export HTTP route & full/folder/chat E2E", () => {
	it("returns 400/404 for invalid/unknown targets, handles empty scope, and exports self-contained all/folder/chat ZIPs without vaultPath or LLM", async () => {
		const { stores } = await import("../src/server/index.ts");
		const { POST: exportPost, GET: exportGet } = await import("../app/api/obsidian/export/route.ts");

		// Ensure vaultPath is EMPTY (not configured) and includePaperPdf is false
		stores.settingsStore.writeSettings({
			version: 1,
			obsidian: {
				vaultPath: "",
				rootFolder: "LearnHarness",
				includePaperPdf: false,
				autoSync: false,
			},
		});

		// 1. Validation & 404 checks
		const badScopeRes = await exportPost(
			new Request("http://localhost/api/obsidian/export", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "invalid" }),
			}),
		);
		assert.equal(badScopeRes.status, 400);

		const unknownFolderRes = await exportPost(
			new Request("http://localhost/api/obsidian/export", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "folder", targetId: "non-existent-folder" }),
			}),
		);
		assert.equal(unknownFolderRes.status, 404);

		const unknownChatRes = await exportPost(
			new Request("http://localhost/api/obsidian/export", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "chat", targetId: "non-existent-chat" }),
			}),
		);
		assert.equal(unknownChatRes.status, 404);

		// 2. Seed folders & empty folder scope -> valid ZIP with clear 00-总览索引.md
		const emptyFolderId = "f-empty";
		const parentFolderId = "f-physics";
		const subFolderId = "f-quantum";
		stores.sourceOrganizationStore.write({
			version: 1,
			folders: [
				{ id: emptyFolderId, name: "空专题", parentId: null, createdAt: "2026-12-06T08:00:00Z" },
				{ id: parentFolderId, name: "物理学", parentId: null, createdAt: "2026-12-06T08:00:00Z" },
				{ id: subFolderId, name: "量子力学", parentId: parentFolderId, createdAt: "2026-12-06T08:01:00Z" },
			],
			placements: {},
		});

		const emptyRes = await exportPost(
			new Request("http://localhost/api/obsidian/export", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "folder", targetId: emptyFolderId }),
			}),
		);
		assert.equal(emptyRes.status, 200);
		assert.equal(emptyRes.headers.get("content-type"), "application/zip");
		const emptyExtracted = extractZipBytes(new Uint8Array(await emptyRes.arrayBuffer()));
		assert.ok(emptyExtracted.has("00-总览索引.md"));
		assertZeroDanglingLinksAndCanvases(emptyExtracted);

		// 3. Seed rich multi-folder data: Teach + Sectioned Paper + Practice + Deepened & Basic Atomic Notes + Media + PDF
		const learnerPngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
		const learnerPngBase64 = learnerPngBytes.toString("base64");
		const { createHash } = await import("node:crypto");
		const learnerSnapId = createHash("sha256").update(learnerPngBytes).digest("hex");
		const teachChat = stores.chatStore.createChat("波函数与薛定谔方程");
		const teachChatId = teachChat.id;
		stores.chatStore.saveImageSnapshot(teachChatId, learnerSnapId, {
			mimeType: "image/png",
			data: learnerPngBase64,
			width: 100,
			height: 80,
		});
		stores.chatStore.saveTree(teachChatId, {
			nodes: [
				{ id: "stage-1", title: "波函数定义" },
				{ id: "stage-2", title: "定态薛定谔方程" },
			],
			edges: [{ from: "stage-1", to: "stage-2" }],
		} as never);
		stores.chatStore.saveMessages(teachChatId, [
			{
				id: "u1",
				role: "user",
				timestamp: 1000,
				content: [
					{ type: "text", text: "请结合手写笔记讲解波函数。" },
					{ type: "image", mimeType: "image/png", data: learnerPngBase64 },
				],
			},
			{
				id: "m1",
				role: "assistant",
				timestamp: 2000,
				content: [
					{ type: "text", text: "波函数 $\\psi(x,t)$ 的模平方 $|\\psi|^2$ 表示概率密度。" },
					{ type: "toolCall", id: "img-1", name: "show_image", arguments: {} },
					{ type: "toolCall", id: "vis-1", name: "visual", arguments: {} },
					{ type: "toolCall", id: "demo-1", name: "demo", arguments: {} },
					{
						type: "toolCall",
						id: "quiz-1",
						name: "quiz",
						arguments: { question: "概率密度是什么？", options: ["|\\psi|^2", "\\psi"] },
					},
				],
			},
			{
				id: "tr-img",
				role: "toolResult",
				toolCallId: "img-1",
				toolName: "show_image",
				timestamp: 2000,
				isError: false,
				content: [{ type: "text", text: "ok" }],
				details: { snapshotId: learnerSnapId, path: "/tmp/notes.png", caption: "手写波函数笔记", mimeType: "image/png", width: 100, height: 80 },
			},
			{
				id: "tr-vis",
				role: "toolResult",
				toolCallId: "vis-1",
				toolName: "visual",
				timestamp: 2001,
				isError: false,
				content: [{ type: "text", text: "ok" }],
				details: {
					notes: "叠加态概率分布",
					svg: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"><image href="learner-image" width="100" height="50"/></svg>',
				},
			},
			{
				id: "tr-demo",
				role: "toolResult",
				toolCallId: "demo-1",
				toolName: "demo",
				timestamp: 2002,
				isError: false,
				content: [{ type: "text", text: "ok" }],
				details: {
					title: "波包演化交互演示",
					notes: "可调节波数观察干涉",
					tested: true,
					kits: ["katex"],
					html: "<!doctype html><html><head></head><body><div>Wave Packet Demo</div></body></html>",
				},
			},
			{
				id: "tr-quiz",
				role: "toolResult",
				toolCallId: "quiz-1",
				toolName: "quiz",
				timestamp: 2003,
				isError: false,
				content: [{ type: "text", text: JSON.stringify({ selected: 1, correct: false }) }],
				details: { selected: 1, correct: false, explanation: "需要取模平方。" },
			},
		] as never);
		stores.chatStore.updateSideChats(teachChatId, () => [
			{
				id: "sc-1",
				anchor: {
					messageId: "m1",
					partId: "part-0",
					blockIndex: 0,
					blockText: "概率密度",
					sourceType: "transcript",
				},
				title: "为什么是模平方？",
				messages: [
					{ id: "su1", role: "user", text: "为什么不能直接用波函数本身？", timestamp: 3000 },
					{ id: "sa1", role: "assistant", text: "因为波函数是复数值，概率必须是非负实数。", timestamp: 3010 },
				],
				createdAt: "2026-12-06T08:03:00Z",
				updatedAt: "2026-12-06T08:03:10Z",
			},
		] as never);

		// Sectioned paper with PDF & figure
		const paperDir = path.join(TMP_ROOT, "paper-artifacts");
		fs.mkdirSync(path.join(paperDir, "images"), { recursive: true });
		const paperPdfPath = path.join(paperDir, "quantum-paper.pdf");
		fs.writeFileSync(paperPdfPath, "%PDF-1.4\n%mock pdf\n", "utf-8");
		fs.writeFileSync(path.join(paperDir, "images", "fig1.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]));
		const paperMdPath = path.join(paperDir, "paper.md");
		fs.writeFileSync(paperMdPath, "# Quantum Attention\n\nWave interference helps reasoning.\n\n![](images/fig1.png)\n", "utf-8");

		const paperChat = stores.chatStore.createChat("Quantum Attention 论文", "paper", {
			sectionMode: "threads",
			source: { kind: "pdf", label: "quantum-paper.pdf" },
			artifacts: {
				markdownPath: paperMdPath,
				imagesDir: path.join(paperDir, "images"),
				pdfPath: paperPdfPath,
				paragraphSnapshot: [
					{ id: "p1", index: 1, page: 1, markdown: "Wave interference helps reasoning." },
				],
			},
			translations: {
				p1: "波干涉有助于推理。",
			},
			outline: {
				sections: [
					{ id: "sec-1", title: "1. Introduction", depth: 1, pageStart: 1, pageEnd: 2 },
					{ id: "sec-empty", title: "2. Empty Future Work", depth: 1, pageStart: 3, pageEnd: 3 },
				],
			},
			sections: {
				overview: {
					id: "overview",
					title: "全篇鸟瞰",
					messages: [
						{ id: "pm-ov", role: "assistant", timestamp: 4000, content: [{ type: "text", text: "本文提出量子干涉注意力机制 [¶ 1]。" }] },
					],
				},
				"sec-1": {
					id: "sec-1",
					title: "1. Introduction",
					messages: [
						{ id: "pm-1", role: "assistant", timestamp: 4010, content: [{ type: "text", text: "参见第一段 [¶ 1] 与图 1。" }] },
					],
				},
				"sec-empty": {
					id: "sec-empty",
					title: "2. Empty Future Work",
					messages: [],
				},
				synthesis: {
					id: "synthesis",
					title: "收尾复盘",
					messages: [
						{ id: "pm-syn", role: "assistant", timestamp: 4020, content: [{ type: "text", text: "核心收获是相位相干性。" }] },
					],
				},
			},
		} as never);
		const paperChatId = paperChat.id;

		// Practice session (uncategorized)
		const practiceChat = stores.chatStore.createChat("波函数计算练习", "practice");
		const practiceChatId = practiceChat.id;
		stores.chatStore.saveMessages(practiceChatId, [
			{
				id: "pr-1",
				role: "assistant",
				timestamp: 5000,
				content: [{ type: "text", text: "请计算归一化常数。" }],
			},
		] as never);

		// Assign folders
		stores.sourceOrganizationStore.write({
			version: 1,
			folders: [
				{ id: emptyFolderId, name: "空专题", parentId: null, createdAt: "2026-12-06T08:00:00Z" },
				{ id: parentFolderId, name: "物理学", parentId: null, createdAt: "2026-12-06T08:00:00Z" },
				{ id: subFolderId, name: "量子力学", parentId: parentFolderId, createdAt: "2026-12-06T08:01:00Z" },
			],
			placements: {
				[teachChatId]: { folderId: subFolderId },
				[paperChatId]: { folderId: parentFolderId },
			},
		});

		// Graph nodes (1 deepened, 1 basic) + chain
		const nodeA = {
			id: "node-wave",
			name: "波函数概率解释",
			statement: "波函数模平方给出粒子在空间各点出现的概率密度。",
			aliases: ["Born 规则"],
			provenance: [{ chatId: teachChatId, messageId: "m1" }],
			createdAt: "2026-12-06T08:30:00Z",
		};
		const nodeB = {
			id: "node-interference",
			name: "量子相位干涉",
			statement: "复振幅叠加产生干涉交叉项。",
			aliases: [],
			provenance: [{ chatId: paperChatId, messageId: "pm-1", sectionId: "sec-1" }],
			createdAt: "2026-12-06T08:31:00Z",
		};
		stores.graphStore.appendNode(nodeA);
		stores.graphStore.appendNode(nodeB);
		stores.graphStore.appendChain({
			id: "chain-1",
			premises: [nodeA.id],
			conclusion: nodeB.id,
			provenance: [{ chatId: paperChatId, messageId: "pm-1", sectionId: "sec-1" }],
			createdAt: "2026-12-06T08:32:00Z",
		});
		stores.graphStore.writePositions({
			[nodeA.id]: { x: 100, y: 120 },
			[nodeB.id]: { x: 380, y: 120 },
		});

		// Persist AI deepening for nodeA ONLY (nodeB remains basic)
		await stores.obsidianDeepeningStore.upsertDeepening({
			nodeId: nodeA.id,
			intuition: "复数振幅像水波一样可正可负，平方后才是可观测的概率。",
			conditionsAndBoundaries: "仅适用于满足平方可积条件的束缚态波函数。",
			pitfallsAndCounterexamples: "常见误区是直接把波函数实部当作概率。",
			selfCheckQuestions: [{ question: "为什么概率密度必须取模平方？", answer: "保证非负实数。" }],
			model: "test-cheap-model",
			deepenedAt: "2026-12-06T09:00:00Z",
			sourceFingerprint: "fp-a",
			significantSourceKey: "sig-a",
			provenanceCount: 1,
			significantSourceCount: 1,
		});

		// A. Full library ZIP (scope: "all", default includePaperPdf: false)
		const allRes = await exportPost(
			new Request("http://localhost/api/obsidian/export", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "all" }),
			}),
		);
		assert.equal(allRes.status, 200);
		const dispAll = allRes.headers.get("content-disposition") ?? "";
		assert.ok(dispAll.includes("attachment;"), `Expected attachment header, got: ${dispAll}`);
		assert.ok(dispAll.includes(".zip"), `Expected .zip filename, got: ${dispAll}`);

		const allZip = extractZipBytes(new Uint8Array(await allRes.arrayBuffer()));
		const allPaths = Array.from(allZip.keys());
		assert.ok(allZip.has("00-总览索引.md"));
		assert.ok(allZip.has("00-全库知识图谱.canvas"));
		assert.ok(allZip.has("物理学/_索引.md"));
		assert.ok(allZip.has("物理学/_知识图谱.canvas"));
		assert.ok(allZip.has("物理学/量子力学/_索引.md"));
		assert.ok(allZip.has("物理学/量子力学/_知识图谱.canvas"));
		assert.ok(allZip.has("未分类/_索引.md"));
		assert.ok(allPaths.some((p) => p.startsWith("物理学/Quantum Attention 论文/00-论文总览.md")));
		assert.ok(allPaths.some((p) => p.startsWith("物理学/Quantum Attention 论文/") && p.includes("1. Introduction.md")));
		assert.ok(!allPaths.some((p) => p.includes("Empty Future Work")), "Empty paper section should be skipped");
		assert.ok(allZip.has("物理学/Quantum Attention 论文/原文与双语对照.md"));
		assert.ok(allPaths.some((p) => p.startsWith("原子笔记/波函数概率解释")));
		assert.ok(allPaths.some((p) => p.startsWith("原子笔记/量子相位干涉")));
		assert.ok(allPaths.some((p) => p.startsWith("资源/") && p.endsWith(".html")), "Should bundle standalone offline HTML demo");
		assert.ok(allPaths.some((p) => p.startsWith("资源/") && p.endsWith(".svg")), "Should bundle base-inlined SVG");
		assert.ok(allPaths.some((p) => p.startsWith("资源/") && p.endsWith(".png")), "Should bundle PNG images");
		assert.ok(!allPaths.some((p) => p.endsWith(".pdf")), "PDF should be excluded when includePaperPdf is false");

		// Verify deepened vs basic atomic notes
		const deepenedMdPath = allPaths.find((p) => p.startsWith("原子笔记/波函数概率解释"))!;
		const deepenedMd = allZip.get(deepenedMdPath)!.toString("utf-8");
		assert.ok(deepenedMd.includes("lh/已深化"));
		assert.ok(deepenedMd.includes("复数振幅像水波一样可正可负"));

		const basicMdPath = allPaths.find((p) => p.startsWith("原子笔记/量子相位干涉"))!;
		const basicMd = allZip.get(basicMdPath)!.toString("utf-8");
		assert.ok(!basicMd.includes("lh/已深化"));
		assert.ok(basicMd.includes("基础版"));

		// Verify zero dangling links & valid canvases across entire ZIP
		assertZeroDanglingLinksAndCanvases(allZip);

		// B. Folder-scoped ZIP (scope: "folder", targetId: subFolderId, with explicit includePaperPdf: false)
		const folderRes = await exportPost(
			new Request("http://localhost/api/obsidian/export", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ scope: "folder", targetId: subFolderId }),
			}),
		);
		assert.equal(folderRes.status, 200);
		const folderZip = extractZipBytes(new Uint8Array(await folderRes.arrayBuffer()));
		const folderPaths = Array.from(folderZip.keys());
		assert.ok(folderZip.has("00-总览索引.md"));
		assert.ok(folderZip.has("物理学/量子力学/_索引.md"));
		assert.ok(!folderZip.has("未分类/_索引.md"), "Folder ZIP should not include unrelated uncategorized folder");
		assert.ok(!folderPaths.some((p) => p.includes("Quantum Attention")), "Subfolder ZIP should not include parent folder paper");
		assertZeroDanglingLinksAndCanvases(folderZip);

		// C. Single-chat ZIP with explicit includePaperPdf=true via GET
		const chatRes = await exportGet(
			new Request(`http://localhost/api/obsidian/export?scope=chat&targetId=${encodeURIComponent(paperChatId)}&includePaperPdf=true`),
		);
		assert.equal(chatRes.status, 200);
		const chatZip = extractZipBytes(new Uint8Array(await chatRes.arrayBuffer()));
		const chatPaths = Array.from(chatZip.keys());
		assert.ok(chatPaths.some((p) => p.startsWith("物理学/Quantum Attention 论文/00-论文总览.md")));
		assert.ok(chatPaths.some((p) => p.startsWith("资源/") && p.endsWith(".pdf")), "Explicit includePaperPdf=true should include PDF");
		assert.ok(!chatPaths.some((p) => p.includes("波函数与薛定谔方程")), "Chat ZIP should not include other chats");
		assertZeroDanglingLinksAndCanvases(chatZip);
	});
});

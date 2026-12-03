/**
 * Paper raw PDF auto-parse, strict MinerU quality gate, failure recovery,
 * and external MinerU .md/dir integration tests (Ticket 02).
 */

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, describe, it } from "node:test";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type FauxResponseStep,
} from "@earendil-works/pi-ai";
import type { MineruBridgeExecutor } from "../src/agent/subagents/mineru.ts";

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lh-paper-02-")));
const home = path.join(root, "home");
const auth = path.join(root, "private", "custom-keys.json");
const dataDir = path.join(root, "data");
const previous = Object.fromEntries(
	["HOME", "USERPROFILE", "LH_AUTH_FILE", "LH_DATA_DIR", "OPENROUTER_API_KEY"].map((k) => [k, process.env[k]]),
);
Object.assign(process.env, {
	HOME: home,
	USERPROFILE: home,
	LH_AUTH_FILE: auth,
	LH_DATA_DIR: dataDir,
	OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY ?? "test-key-presence-gate",
});

await fs.mkdir(path.join(home, "papers"), { recursive: true });
await fs.mkdir(path.join(home, "forbidden"), { recursive: true });
await fs.mkdir(path.join(home, ".ssh"), { recursive: true });
await fs.mkdir(path.join(root, "private"), { recursive: true });
await fs.writeFile(auth, "{}");
await fs.writeFile(path.join(home, ".ssh", "id_ed25519"), "SECRET");
await fs.writeFile(path.join(home, "papers", ".env"), "SECRET_KEY=123");

const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

const { PATHS } = await import("../config.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { createPaperAgent } = await import("../src/agent/teacher-agent.ts");
const { mineruRunnerOverride, settingsStore, getMineruPreparseManager } = await import("../src/server/index.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { setFileAccessPolicy } = await import("../src/agent/tools/file-access.ts");
const { POST: postChats } = await import("../app/api/chats/route.ts");
const { GET: getChatRoute } = await import("../app/api/chats/[id]/route.ts");

const prevOverride = mineruRunnerOverride.current;

function scripted(steps: FauxResponseStep[]) {
	const faux = createFauxCore({});
	faux.setResponses(steps);
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

function fakeBridge(opts: {
	delayMs?: number;
	onStart?: (req: Parameters<MineruBridgeExecutor>[0]) => void;
	failWith?: { code: string; message: string; pageCount?: number };
	pageCount?: number;
	markdown?: string;
} = {}): MineruBridgeExecutor {
	return async (req, ctx) => {
		opts.onStart?.(req);
		if (opts.delayMs) {
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(resolve, opts.delayMs);
				ctx.signal?.addEventListener(
					"abort",
					() => {
						clearTimeout(timer);
						reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
					},
					{ once: true },
				);
			});
		}
		ctx.signal?.throwIfAborted();
		if (opts.failWith) {
			return {
				ok: false,
				code: opts.failWith.code,
				error: opts.failWith.message,
				pageCount: opts.failWith.pageCount,
			};
		}
		await fs.mkdir(path.join(req.stagingDir, "images"), { recursive: true });
		await fs.writeFile(path.join(req.stagingDir, "images", "fig1.png"), PNG_1X1);
		const page1Md = opts.markdown ?? "# Auto Parsed Paper\n\n## Abstract\n\nAuto-parsed content from MinerU.";
		const page2Md = "## 1 Method\n\n![Figure 1](images/fig1.png)\n\nMethod details.";
		await fs.writeFile(path.join(req.stagingDir, "markdown.md"), `${page1Md}\n\n${page2Md}\n`, "utf8");
		await fs.writeFile(
			path.join(req.stagingDir, "pages.json"),
			JSON.stringify({
				pageCount: opts.pageCount ?? 2,
				pages: [
					{ page: 1, markdown: page1Md, images: [] },
					{ page: 2, markdown: page2Md, images: ["images/fig1.png"] },
				],
			}),
			"utf8",
		);
		return {
			ok: true,
			backend: "local",
			tier: req.tier,
			pageCount: opts.pageCount ?? 2,
			imageFiles: ["images/fig1.png"],
			notices: [],
		};
	};
}

async function waitForPaperReady(chatId: string, timeoutMs = 4000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const res = await getChatRoute(new Request(`http://localhost/api/chats/${chatId}`), {
			params: Promise.resolve({ id: chatId }),
		});
		const data = (await res.json()) as { paper?: { status: string; error?: string; artifacts?: unknown } };
		if (data.paper?.status === "ready" || data.paper?.status === "error") {
			return data;
		}
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`Timed out waiting for paper ${chatId} to settle`);
}

afterEach(() => {
	mineruRunnerOverride.current = prevOverride;
	getMineruPreparseManager().clearFinished();
	setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
	settingsStore.writeSettings({
		version: 1,
		models: {
			strong: { model: { provider: "openrouter", id: "anthropic/claude-sonnet-4.5" }, thinkingLevel: "medium" },
		},
		agent: { mineru: { enabled: true, tier: "standard", autoPreparse: true } },
	});
});

after(async () => {
	mineruRunnerOverride.current = prevOverride;
	setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
	for (const [key, value] of Object.entries(previous)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	await fs.rm(root, { recursive: true, force: true });
});

describe("Ticket 02 — Slice 1: Raw PDF auto-parse & strict MinerU quality gate", () => {
	it("auto-parses an uncached raw PDF at Settings default tier, transitions to ready, and runs 全篇鸟瞰", async () => {
		const pdfPath = path.join(home, "papers", "raw-paper.pdf");
		await fs.writeFile(pdfPath, "%PDF-1.4\n%raw-paper\n");

		settingsStore.writeSettings({
			version: 1,
			models: {
				strong: { model: { provider: "openrouter", id: "anthropic/claude-sonnet-4.5" }, thinkingLevel: "medium" },
			},
			agent: { mineru: { enabled: true, tier: "basic", autoPreparse: false } },
		});

		const observedTiers: string[] = [];
		mineruRunnerOverride.current = fakeBridge({
			delayMs: 30,
			onStart: (req) => observedTiers.push(req.tier),
		});

		const createRes = await postChats(
			new Request("http://localhost/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "", kind: "paper", paper: { sourcePath: pdfPath } }),
			}),
		);
		assert.equal(createRes.status, 200);
		const created = (await createRes.json()) as { id: string; title: string };
		assert.equal(created.title, "raw-paper");

		const initialRecord = chatStore.getChat(created.id);
		assert.equal(initialRecord?.paper?.source.kind, "pdf");
		assert.equal(initialRecord?.paper?.status, "parsing");
		assert.ok(initialRecord?.paper?.jobId);

		// While parsing, handleChatRequest must refuse with 409 rather than falling back to pdfjs.
		const busyRes = await handleChatRequest(
			new Request("http://localhost/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chatId: created.id, input: { type: "text", text: "开始全篇鸟瞰" } }),
			}),
		);
		assert.equal(busyRes.status, 409);

		const settled = await waitForPaperReady(created.id);
		assert.equal(settled.paper?.status, "ready");
		assert.deepEqual(observedTiers, ["basic"]);

		// Now that it is ready, run the opening 全篇鸟瞰 turn via handleChatRequest + faux engine.
		const steps: FauxResponseStep[] = [
			() => fauxAssistantMessage([fauxToolCall("paper_outline", {})], { stopReason: "toolUse" }),
			(ctx) => {
				const lastTool = ctx.messages.at(-1);
				assert.equal(lastTool?.role, "toolResult");
				const text = (lastTool as { content: Array<{ type: string; text?: string }> }).content
					.map((c) => c.text ?? "")
					.join("");
				assert.match(text, /Auto Parsed Paper/);
				assert.match(text, /Original PDF visual check available: yes/);
				return fauxAssistantMessage([fauxText("## 全篇鸟瞰\n\n这是一篇关于 Auto Parsed Paper 的精读导览。")], {
					stopReason: "stop",
				});
			},
		];
		const engine = scripted(steps);
		const turnRes = await handleChatRequest(
			new Request("http://localhost/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chatId: created.id, input: { type: "text", text: "开始全篇鸟瞰" } }),
			}),
			(opts) =>
				createPaperAgent(
					{
						chatId: created.id,
						chatStore,
						jobStore: {
							list: () => [],
							get: () => null,
							create: () => {
								throw new Error("unused");
							},
							update: () => {},
							delete: () => false,
						} as never,
						spawn: () => {},
					},
					{ engine, messages: opts.messages },
				),
		);
		assert.equal(turnRes.status, 200);
		const handle = runningTurn(created.id);
		if (handle) await new Response(handle.subscribe()).text();
		const afterRecord = chatStore.getChat(created.id)!;
		assert.ok(afterRecord.messages.some((m) => m.role === "assistant"));

		// Second session with the same raw PDF hits the built-in MinerU cache immediately without re-running MinerU.
		let bridgeCalledAgain = false;
		mineruRunnerOverride.current = fakeBridge({
			onStart: () => {
				bridgeCalledAgain = true;
			},
		});
		const hitRes = await postChats(
			new Request("http://localhost/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "", kind: "paper", paper: { sourcePath: pdfPath } }),
			}),
		);
		assert.equal(hitRes.status, 200);
		const hitCreated = (await hitRes.json()) as { id: string };
		const hitRecord = chatStore.getChat(hitCreated.id);
		assert.equal(hitRecord?.paper?.status, "ready");
		assert.equal(bridgeCalledAgain, false);
	});

	it("strictly rejects raw PDF when MinerU is disabled or unavailable without falling back to pdfjs", async () => {
		const pdfPath = path.join(home, "papers", "uncached-gate.pdf");
		await fs.writeFile(pdfPath, "%PDF-1.4\n%uncached\n");

		// Disabled in Settings
		settingsStore.writeSettings({
			version: 1,
			models: {
				strong: { model: { provider: "openrouter", id: "anthropic/claude-sonnet-4.5" }, thinkingLevel: "medium" },
			},
			agent: { mineru: { enabled: false, tier: "standard" } },
		});
		const disabledRes = await postChats(
			new Request("http://localhost/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "", kind: "paper", paper: { sourcePath: pdfPath } }),
			}),
		);
		assert.equal(disabledRes.status, 409);
		const disabledBody = (await disabledRes.json()) as { error: string; code?: string };
		assert.match(disabledBody.error, /MinerU/i);
		assert.match(disabledBody.error, /Settings/i);

		// Enabled, but MinerU unavailable (no override, no local MinerU installation)
		settingsStore.writeSettings({
			version: 1,
			models: {
				strong: { model: { provider: "openrouter", id: "anthropic/claude-sonnet-4.5" }, thinkingLevel: "medium" },
			},
			agent: { mineru: { enabled: true, tier: "standard", pythonPath: path.join(root, "missing-python") } },
		});
		mineruRunnerOverride.current = undefined;
		const unavailRes = await postChats(
			new Request("http://localhost/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "", kind: "paper", paper: { sourcePath: pdfPath } }),
			}),
		);
		assert.equal(unavailRes.status, 503);
		const unavailBody = (await unavailRes.json()) as { error: string; code?: string };
		assert.match(unavailBody.error, /MinerU/i);
		assert.match(unavailBody.error, /Settings/i);
	});

	it("rejects raw PDFs in sensitive paths and outside restricted file-access roots", async () => {
		mineruRunnerOverride.current = fakeBridge();

		const sshPdf = path.join(home, ".ssh", "secret.pdf");
		await fs.writeFile(sshPdf, "%PDF-1.4\n%secret\n");
		const sshRes = await postChats(
			new Request("http://localhost/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "", kind: "paper", paper: { sourcePath: sshPdf } }),
			}),
		);
		assert.equal(sshRes.status, 403);

		setFileAccessPolicy(() => ({ restricted: true, folders: [path.join(home, "papers")] }));
		const forbiddenPdf = path.join(home, "forbidden", "outside.pdf");
		await fs.writeFile(forbiddenPdf, "%PDF-1.4\n%outside\n");
		const forbiddenRes = await postChats(
			new Request("http://localhost/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "", kind: "paper", paper: { sourcePath: forbiddenPdf } }),
			}),
		);
		assert.equal(forbiddenRes.status, 403);
	});
});

describe("Ticket 02 — Slice 2: Cancel parsing, failure recovery (retry/replace), and post-reading lock", () => {
	it("cancels an in-flight MinerU parse and keeps the session recoverable via retry", async () => {
		const { POST: postPaperAction } = await import("../app/api/chats/[id]/paper/route.ts");
		const pdfPath = path.join(home, "papers", "slow-paper.pdf");
		await fs.writeFile(pdfPath, "%PDF-1.4\n%slow\n");

		mineruRunnerOverride.current = fakeBridge({ delayMs: 2000 });
		const createRes = await postChats(
			new Request("http://localhost/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "", kind: "paper", paper: { sourcePath: pdfPath } }),
			}),
		);
		assert.equal(createRes.status, 200);
		const created = (await createRes.json()) as { id: string };

		// Cancel in-flight parse
		const cancelRes = await postPaperAction(
			new Request(`http://localhost/api/chats/${created.id}/paper`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "cancel" }),
			}),
			{ params: Promise.resolve({ id: created.id }) },
		);
		assert.equal(cancelRes.status, 200);
		const cancelled = (await cancelRes.json()) as { paper: { status: string; error?: string } };
		assert.equal(cancelled.paper.status, "error");
		assert.match(cancelled.paper.error ?? "", /cancel/i);

		// Retry with a fast succeeding bridge
		mineruRunnerOverride.current = fakeBridge({ delayMs: 10 });
		const retryRes = await postPaperAction(
			new Request(`http://localhost/api/chats/${created.id}/paper`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "retry" }),
			}),
			{ params: Promise.resolve({ id: created.id }) },
		);
		assert.equal(retryRes.status, 200);
		const settled = await waitForPaperReady(created.id);
		assert.equal(settled.paper?.status, "ready");
	});

	it("handles encrypted/corrupt/too_long failures, allows replacing main paper before reading, and blocks replace once reading starts", async () => {
		const { POST: postPaperAction } = await import("../app/api/chats/[id]/paper/route.ts");
		const badPdf = path.join(home, "papers", "encrypted.pdf");
		await fs.writeFile(badPdf, "%PDF-1.4\n%encrypted\n");
		const goodPdf = path.join(home, "papers", "good-replacement.pdf");
		await fs.writeFile(goodPdf, "%PDF-1.4\n%good\n");

		mineruRunnerOverride.current = fakeBridge({
			failWith: { code: "encrypted", message: "PDF is password-protected." },
		});

		const createRes = await postChats(
			new Request("http://localhost/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "", kind: "paper", paper: { sourcePath: badPdf } }),
			}),
		);
		assert.equal(createRes.status, 200);
		const created = (await createRes.json()) as { id: string };

		const failed = await waitForPaperReady(created.id);
		assert.equal(failed.paper?.status, "error");
		assert.match(failed.paper?.error ?? "", /password-protected/i);

		// Turn must be refused while in error state
		const blockedTurn = await handleChatRequest(
			new Request("http://localhost/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chatId: created.id, input: { type: "text", text: "开始" } }),
			}),
		);
		assert.equal(blockedTurn.status, 409);

		// Replace main paper with a valid PDF
		mineruRunnerOverride.current = fakeBridge({ delayMs: 10 });
		const replaceRes = await postPaperAction(
			new Request(`http://localhost/api/chats/${created.id}/paper`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "replace", paper: { sourcePath: goodPdf } }),
			}),
			{ params: Promise.resolve({ id: created.id }) },
		);
		assert.equal(replaceRes.status, 200);
		const replacedReady = await waitForPaperReady(created.id);
		assert.equal(replacedReady.paper?.status, "ready");

		// Start formal reading (one assistant turn)
		const engine = scripted([
			fauxAssistantMessage([fauxText("## 全篇鸟瞰\n\n开始精读。")]),
		]);
		const turnRes = await handleChatRequest(
			new Request("http://localhost/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chatId: created.id, input: { type: "text", text: "开始全篇鸟瞰" } }),
			}),
			(opts) =>
				createPaperAgent(
					{
						chatId: created.id,
						chatStore,
						jobStore: {
							list: () => [],
							get: () => null,
							create: () => {
								throw new Error("unused");
							},
							update: () => {},
							delete: () => false,
						} as never,
						spawn: () => {},
					},
					{ engine, messages: opts.messages },
				),
		);
		assert.equal(turnRes.status, 200);
		const handle = runningTurn(created.id);
		if (handle) await new Response(handle.subscribe()).text();

		// Replacing main paper after formal reading has started must be rejected (409)
		const lockedReplaceRes = await postPaperAction(
			new Request(`http://localhost/api/chats/${created.id}/paper`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "replace", paper: { sourcePath: badPdf } }),
			}),
			{ params: Promise.resolve({ id: created.id }) },
		);
		assert.equal(lockedReplaceRes.status, 409);
	});
});

describe("Ticket 02 — Slice 3: External MinerU .md / directory, unified indexing & guardrails", () => {
	it("loads an external MinerU single .md file with relative images, page comment markers, and no-PDF visual check disabled", async () => {
		const { loadPaperDocument, createPaperTools } = await import("../src/agent/tools/paper.ts");
		const extDir = path.join(home, "papers", "ext-single");
		const imgDir = path.join(extDir, "images");
		await fs.mkdir(imgDir, { recursive: true });
		await fs.writeFile(path.join(imgDir, "arch.png"), PNG_1X1);

		const mdPath = path.join(extDir, "transformer.md");
		await fs.writeFile(
			mdPath,
			[
				"<!-- page: 1 -->",
				"# External Transformer",
				"",
				"## Abstract",
				"",
				"We introduce an external MinerU parsed paper.",
				"",
				"<!-- page: 2 -->",
				"## 1 Architecture",
				"",
				"![Architecture](images/arch.png)",
				"",
				"Multi-head attention allows attending to multiple subspaces.",
			].join("\n"),
			"utf8",
		);

		const createRes = await postChats(
			new Request("http://localhost/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "", kind: "paper", paper: { sourcePath: mdPath } }),
			}),
		);
		assert.equal(createRes.status, 200);
		const created = (await createRes.json()) as { id: string; title: string };
		assert.equal(created.title, "External Transformer");

		const record = chatStore.getChat(created.id)!;
		assert.equal(record.paper?.source.kind, "mineru-md");
		assert.equal(record.paper?.status, "ready");
		assert.equal(record.paper?.artifacts?.pdfPath, undefined);

		const doc = await loadPaperDocument(record.paper!.artifacts!);
		assert.equal(doc.hasPdf, false);
		assert.equal(doc.pageCount, 2);
		assert.equal(doc.sections.length, 3);
		assert.equal(doc.sections[2]?.pageStart, 2);
		assert.deepEqual(doc.sections[2]?.images, [path.join(imgDir, "arch.png")]);

		const tools = createPaperTools({
			chatId: created.id,
			chatStore,
			jobStore: { list: () => [], get: () => null, create: () => { throw new Error("unused"); }, update: () => {}, delete: () => false } as never,
			spawn: () => {},
		});
		const outlineRes = await tools.paper_outline!.execute("t1", {});
		const outlineText = outlineRes.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		assert.match(outlineText, /Original PDF visual check available: no/);

		const readRes = await tools.paper_read!.execute("t2", { pageStart: 2, pageEnd: 2 });
		const readText = readRes.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		assert.match(readText, /Multi-head attention/);
		assert.match(readText, /arch\.png/);

		const searchRes = await tools.paper_search!.execute("t3", { query: "subspaces" });
		const searchText = searchRes.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		assert.match(searchText, /Page 2/);
	});

	it("loads an external MinerU directory deterministically, builds block index when headings/pages are absent, and rejects empty dirs", async () => {
		const { loadPaperDocument } = await import("../src/agent/tools/paper.ts");
		const extOutDir = path.join(home, "papers", "ext-dir-output");
		await fs.mkdir(path.join(extOutDir, "images"), { recursive: true });
		await fs.writeFile(path.join(extOutDir, "images", "plot.png"), PNG_1X1);
		await fs.writeFile(path.join(extOutDir, "README.md"), "Ignore me", "utf8");
		await fs.writeFile(
			path.join(extOutDir, "full.md"),
			[
				"First paragraph block without any markdown headings.",
				"",
				"Second paragraph block with image ![Plot](images/plot.png).",
				"",
				"Third paragraph block.",
			].join("\n"),
			"utf8",
		);

		const createRes = await postChats(
			new Request("http://localhost/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "", kind: "paper", paper: { sourcePath: extOutDir } }),
			}),
		);
		assert.equal(createRes.status, 200);
		const created = (await createRes.json()) as { id: string; title: string };
		const record = chatStore.getChat(created.id)!;
		assert.equal(record.paper?.source.kind, "mineru-dir");
		assert.equal(record.paper?.status, "ready");
		assert.equal(path.basename(record.paper!.artifacts!.markdownPath), "full.md");
		assert.equal(record.paper?.artifacts?.imagesDir, path.join(extOutDir, "images"));

		const doc = await loadPaperDocument(record.paper!.artifacts!);
		assert.equal(doc.hasPdf, false);
		assert.equal(doc.paragraphs.length, 3);
		assert.ok(doc.sections.length >= 1, "expected fallback block section when no headings exist");
		assert.deepEqual(doc.paragraphs[1]?.images, [path.join(extOutDir, "images", "plot.png")]);

		// Empty directory with no .md must return clear 400 error
		const emptyDir = path.join(home, "papers", "empty-mineru-dir");
		await fs.mkdir(emptyDir, { recursive: true });
		const emptyRes = await postChats(
			new Request("http://localhost/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "", kind: "paper", paper: { sourcePath: emptyDir } }),
			}),
		);
		assert.equal(emptyRes.status, 400);
		const emptyBody = (await emptyRes.json()) as { error: string };
		assert.match(emptyBody.error, /Markdown|\.md/i);
	});

	it("blocks external .md / directory and referenced images that point to sensitive or forbidden paths", async () => {
		// External .md referencing ~/.ssh/id_ed25519
		const sneakyMd = path.join(home, "papers", "sneaky.md");
		const relToSsh = path.relative(path.dirname(sneakyMd), path.join(home, ".ssh", "id_ed25519"));
		await fs.writeFile(sneakyMd, `# Sneaky\n\n![secret](${relToSsh})\n`, "utf8");

		const sneakyRes = await postChats(
			new Request("http://localhost/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "", kind: "paper", paper: { sourcePath: sneakyMd } }),
			}),
		);
		assert.equal(sneakyRes.status, 403);

		// Restricted fileAccess blocks external directory outside allowed roots
		setFileAccessPolicy(() => ({ restricted: true, folders: [path.join(home, "papers")] }));
		const outsideDir = path.join(home, "forbidden", "outside-mineru");
		await fs.mkdir(outsideDir, { recursive: true });
		await fs.writeFile(path.join(outsideDir, "full.md"), "# Outside", "utf8");

		const forbiddenDirRes = await postChats(
			new Request("http://localhost/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "", kind: "paper", paper: { sourcePath: outsideDir } }),
			}),
		);
		assert.equal(forbiddenDirRes.status, 403);
	});

	it("resolves paper-named archives by cacheKey and auto-relocates stale paper session paths after upgrade", async () => {
		setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
		const { prepareMineruDocument } = await import("../src/agent/subagents/mineru.ts");
		const { loadPaperDocument } = await import("../src/agent/tools/paper-document.ts");
		const { syncPaperSessionState } = await import("../src/server/paper.ts");

		const pdfPath = path.join(home, "papers", "2401.99999.pdf");
		await fs.writeFile(pdfPath, "%PDF-1.4 relocate-test-pdf");

		mineruRunnerOverride.current = async (req) => {
			await fs.mkdir(path.join(req.stagingDir, "images"), { recursive: true });
			await fs.writeFile(path.join(req.stagingDir, "images", "fig1.png"), PNG_1X1);
			const pageMd = "# Relocated Paper Title\n\n## Intro\n\n![Fig](images/fig1.png)\n";
			await fs.writeFile(path.join(req.stagingDir, "markdown.md"), `--- Page 1 ---\n\n${pageMd}`, "utf8");
			await fs.writeFile(
				path.join(req.stagingDir, "pages.json"),
				JSON.stringify({
					pageCount: 1,
					pages: [{ page: 1, markdown: pageMd, textLength: pageMd.length, imageCount: 1, mathDensity: 0, images: ["images/fig1.png"] }],
				}),
				"utf8",
			);
			return { ok: true, backend: "local", tier: req.tier, pageCount: 1, imageFiles: ["images/fig1.png"] };
		};

		const prep = await prepareMineruDocument(pdfPath, { enabled: true, tier: "standard" });
		assert.ok(prep.ok);
		assert.equal(path.basename(prep.cacheDir), "Relocated Paper Title");
		assert.equal(path.basename(prep.markdownPath), "Relocated Paper Title.md");

		// Creating a paper session by cacheKey resolves the paper-named archive
		const createRes = await postChats(
			new Request("http://localhost/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "", kind: "paper", paper: { cacheKey: prep.cacheKey } }),
			}),
		);
		assert.equal(createRes.status, 200);
		const created = (await createRes.json()) as { id: string; title: string };
		assert.equal(created.title, "Relocated Paper Title");
		const createdChat = chatStore.getChat(created.id);
		assert.equal(createdChat?.paper?.artifacts?.markdownPath, prep.markdownPath);

		// Simulate a legacy paper session pointing to the old <cacheKey>/markdown.md path
		const staleDir = path.join(PATHS.mineruCache, prep.cacheKey);
		const staleArtifacts = {
			markdownPath: path.join(staleDir, "markdown.md"),
			pagesJsonPath: path.join(staleDir, "pages.json"),
			imagesDir: path.join(staleDir, "images"),
			pageCount: 1,
			tier: "standard" as const,
			cacheKey: prep.cacheKey,
		};
		chatStore.savePaperState(created.id, {
			source: { kind: "mineru-cache", cacheKey: prep.cacheKey, label: "Relocated Paper Title" },
			status: "ready",
			artifacts: staleArtifacts,
		});

		const synced = await syncPaperSessionState(created.id);
		assert.equal(synced?.paper?.artifacts?.markdownPath, prep.markdownPath);
		assert.equal(synced?.paper?.artifacts?.pagesJsonPath, prep.pagesJsonPath);
		assert.equal(synced?.paper?.artifacts?.imagesDir, prep.imagesDir);

		// loadPaperDocument also auto-relocates when given stale artifacts with cacheKey
		const doc = await loadPaperDocument(staleArtifacts);
		assert.equal(doc.title, "Relocated Paper Title");
		assert.equal(doc.imagesDir, prep.imagesDir);
		assert.ok(doc.paragraphs.length > 0);
	});
});

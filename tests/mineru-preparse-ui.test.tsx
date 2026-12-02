import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { ServerEventsProvider } from "../components/server-events.tsx";
import {
	MineruPreparseControl,
	MineruPreparseDialogBody,
	MineruPreparseProvider,
	parseManualPreparsePaths,
} from "../components/mineru-preparse.tsx";
import { PaperPickerControl } from "../components/paper-picker.tsx";
import { INSERT_FILE_PATHS_EVENT, PathInput } from "../components/path-input.tsx";
import { installModalDom } from "./modal-dom.ts";
import { renderWithInteractionLayers } from "./interaction-layer-render.tsx";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	Event: dom.window.Event,
	CustomEvent: dom.window.CustomEvent,
	IS_REACT_ACT_ENVIRONMENT: true,
});
const restoreDom = installModalDom(dom);
after(restoreDom);

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const originalFetch = globalThis.fetch;

afterEach(async () => {
	await act(async () => {
		root?.unmount();
	});
	root = undefined;
	host?.remove();
	host = undefined;
	globalThis.fetch = originalFetch;
});

describe("MinerU pre-parse UI", () => {
	it("parseManualPreparsePaths splits lines and strips quotes or chip backticks", () => {
		const raw = [
			'  "/course/notes one.pdf"  ',
			"`C:\\\\Users\\\\me\\\\deck.pptx`",
			"`` `weird`.pdf ``",
			"",
			"'~/scan.png'",
		].join("\n");
		assert.deepEqual(parseManualPreparsePaths(raw), [
			"/course/notes one.pdf",
			"C:\\\\Users\\\\me\\\\deck.pptx",
			"`weird`.pdf",
			"~/scan.png",
		]);
	});

	it("MineruPreparseDialogBody renders queue, cache, tier trigger, and disabled warnings cleanly", () => {
		const html = renderWithInteractionLayers(
			<MineruPreparseDialogBody
				snapshot={{
					availability: {
						enabled: false,
						available: false,
						tier: "standard",
						autoPreparse: true,
						preparseConcurrency: 1,
						reason: "MinerU preprocessing is disabled in Settings → Agent → Tools.",
					},
					jobs: [
						{
							id: "preparse_1",
							sourcePath: "/course/paper.pdf",
							displayName: "paper.pdf",
							tier: "standard",
							source: "manual",
							upload: false,
							status: "running",
							createdAt: "2026-11-28T00:00:00Z",
						},
						{
							id: "preparse_2",
							sourcePath: "/course/1706.03762.pdf",
							displayName: "1706.03762.pdf",
							archiveTitle: "Attention Is All You Need",
							tier: "standard",
							source: "manual",
							upload: false,
							status: "completed",
							createdAt: "2026-11-28T00:01:00Z",
						},
					],
					cache: [
						{
							cacheKey: `${"a".repeat(64)}_standard`,
							sha256: "a".repeat(64),
							tier: "standard",
							backend: "local",
							pageCount: 12,
							sourcePaths: ["/course/paper.pdf"],
							imageCount: 3,
							title: "Attention Is All You Need",
							createdAt: "2026-11-28T00:00:00Z",
							updatedAt: "2026-11-28T00:00:00Z",
						},
					],
				}}
				onClose={() => {}}
				onRefresh={async () => {}}
				onPreparsePaths={async () => ({ ok: true })}
				onPreparseUploads={async () => ({ ok: true })}
				onAbortJob={async () => {}}
				onClearFinished={async () => {}}
				onReparseCache={async () => ({ ok: true })}
				onDeleteCache={async () => true}
				onOpenSettings={() => {}}
			/>,
		);
		assert.ok(html.includes('data-testid="mineru-preparse-dialog"'));
		assert.ok(html.includes('data-testid="mineru-preparse-unavailable"'));
		assert.ok(html.includes('data-testid="mineru-preparse-tier-trigger"'));
		assert.ok(html.includes('data-testid="mineru-job-row-preparse_1"'));
		assert.ok(html.includes('data-testid="mineru-job-row-preparse_2"'));
		assert.ok(html.includes("Attention Is All You Need"));
		assert.ok(html.includes("Queue (2)"));
		assert.ok(html.includes("Archives (1)"));
	});

	it("PaperPickerControl reads data.cache from /api/mineru/preparse and prefers archive title", async () => {
		const cacheKey1 = `${"b".repeat(64)}_standard`;
		const cacheKey2 = `${"c".repeat(64)}_flash`;
		globalThis.fetch = async (url) => {
			if (url === "/api/mineru/preparse") {
				return Response.json({
					availability: { enabled: true, available: true, tier: "standard", autoPreparse: true, preparseConcurrency: 1 },
					jobs: [],
					cache: [
						{
							cacheKey: cacheKey1,
							sha256: "b".repeat(64),
							tier: "standard",
							backend: "local",
							pageCount: 15,
							sourcePaths: ["/papers/1706.03762.pdf"],
							imageCount: 4,
							title: "Attention Is All You Need",
							createdAt: "2026-11-28T00:00:00Z",
							updatedAt: "2026-11-28T00:00:00Z",
						},
						{
							cacheKey: cacheKey2,
							sha256: "c".repeat(64),
							tier: "flash",
							backend: "local",
							pageCount: 5,
							sourcePaths: ["/papers/legacy-notes.pdf"],
							imageCount: 0,
							createdAt: "2026-11-28T00:00:00Z",
							updatedAt: "2026-11-28T00:00:00Z",
						},
					],
				});
			}
			return Response.json({});
		};

		let selectedPaper: unknown = null;
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);

		await act(async () => {
			root!.render(
				<PaperPickerControl
					selected={null}
					onSelect={(p) => { selectedPaper = p; }}
					onClear={() => {}}
				/>,
			);
		});

		const trigger = host.querySelector<HTMLButtonElement>('[data-testid="paper-picker-trigger"]')!;
		await act(async () => {
			trigger.click();
		});
		await act(async () => {
			await new Promise((r) => setTimeout(r, 20));
		});

		const opt1 = host.querySelector<HTMLButtonElement>(`[data-testid="paper-cache-option-${cacheKey1}"]`);
		const opt2 = host.querySelector<HTMLButtonElement>(`[data-testid="paper-cache-option-${cacheKey2}"]`);
		assert.ok(opt1, "Archive 1 should be listed from data.cache");
		assert.ok(opt2, "Archive 2 should be listed from data.cache");
		assert.ok(opt1.textContent?.includes("Attention Is All You Need"));
		assert.ok(opt2.textContent?.includes("legacy-notes.pdf"));

		await act(async () => {
			opt1.click();
		});
		assert.deepEqual(selectedPaper, {
			cacheKey: cacheKey1,
			label: "Attention Is All You Need",
			pageCount: 15,
			tier: "standard",
		});
	});

	it("PathInput auto-preparses attached supported files, skips dirs/md, and paints chip status", async () => {
		const calls: { url: string; body: unknown }[] = [];
		let statusReply: "running" | "cached" = "running";
		globalThis.fetch = async (url, init) => {
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			calls.push({ url: String(url), body });
			if (url === "/api/mineru/preparse") {
				return Response.json({ ok: true, enqueued: [], deduplicated: [], skipped: [], errors: [] });
			}
			if (url === "/api/mineru/status") {
				return Response.json({
					statuses: [{
						path: "/course/paper.pdf",
						status: statusReply,
						tier: "standard",
						...(statusReply === "running"
							? {
								progress: {
									stage: "parsing",
									label: "Parsing pages",
									percent: 50,
									completed: 10,
									total: 20,
									unit: "pages",
								},
							}
							: {}),
					}],
				});
			}
			return Response.json({});
		};

		let currentValue = "";
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);

		await act(async () => {
			root!.render(
				<ServerEventsProvider connect={() => ({ close() {}, onOpen() {}, onEvent() {} })}>
					<InteractionLayersProvider>
						<MineruPreparseProvider>
							<MineruPreparseControl />
							<PathInput value={currentValue} onValueChange={(v) => { currentValue = v; }} />
						</MineruPreparseProvider>
					</InteractionLayersProvider>
				</ServerEventsProvider>,
			);
		});

		const editor = host.querySelector<HTMLElement>("[data-file-path-input]")!;
		assert.ok(editor);

		// Insert a folder, an unsupported .md file, and a supported .pdf file
		await act(async () => {
			editor.dispatchEvent(
				new dom.window.CustomEvent(INSERT_FILE_PATHS_EVENT, {
					detail: ["/course/folder/", "/course/notes.md", "/course/paper.pdf"],
				}),
			);
		});

		// Wait past the 120ms auto-preparse settle timer and promise microtasks
		await act(async () => {
			await new Promise((r) => setTimeout(r, 180));
		});

		const preparseCall = calls.find((c) => c.url === "/api/mineru/preparse");
		assert.ok(preparseCall, "auto-preparse request fired");
		assert.deepEqual(preparseCall.body, {
			paths: ["/course/paper.pdf"],
			allowDirectories: false,
			source: "auto",
		});

		const statusCall = calls.find((c) => c.url === "/api/mineru/status");
		assert.ok(statusCall, "status query fired for supported chip");
		assert.deepEqual(statusCall.body, { paths: ["/course/paper.pdf"] });

		const chip = host.querySelector('[aria-label="/course/paper.pdf"]');
		assert.ok(chip);
		assert.equal(chip.getAttribute("data-preparse-status"), "running");
		assert.equal(chip.getAttribute("data-preparse-stage"), "parsing");
		assert.equal(chip.getAttribute("data-preparse-percent"), "50");
		assert.equal(chip.getAttribute("title"), "/course/paper.pdf — MinerU pre-parsing: 10/20 pages (50%)");
		statusReply = "cached";
	});

	it("MineruPreparseDialogBody Queue tab renders determinate/indeterminate progress bars, live elapsed time, and completed duration", async () => {
		const started5sAgo = new Date(Date.now() - 5_200).toISOString();
		const completedStart = "2026-11-28T00:00:00.000Z";
		const completedEnd = "2026-11-28T00:01:15.000Z";

		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);

		await act(async () => {
			root!.render(
				<InteractionLayersProvider>
					<MineruPreparseDialogBody
						snapshot={{
							availability: {
								enabled: true,
								available: true,
								tier: "standard",
								autoPreparse: true,
								preparseConcurrency: 2,
							},
							jobs: [
								{
									id: "job_det",
									sourcePath: "/course/long-paper.pdf",
									displayName: "long-paper.pdf",
									tier: "standard",
									source: "manual",
									upload: false,
									status: "running",
									createdAt: started5sAgo,
									startedAt: started5sAgo,
									progress: {
										stage: "parsing",
										label: "Parsing 5/20 pages (25%)",
										percent: 25,
										completed: 5,
										total: 20,
										unit: "pages",
										detail: "OCR",
									},
								},
								{
									id: "job_indet",
									sourcePath: "/course/connecting.pdf",
									displayName: "connecting.pdf",
									tier: "standard",
									source: "manual",
									upload: false,
									status: "running",
									createdAt: started5sAgo,
									startedAt: started5sAgo,
									progress: {
										stage: "connecting",
										label: "Connecting to MinerU server",
									},
								},
								{
									id: "job_done",
									sourcePath: "/course/done.pdf",
									displayName: "done.pdf",
									tier: "standard",
									source: "manual",
									upload: false,
									status: "completed",
									createdAt: completedStart,
									startedAt: completedStart,
									finishedAt: completedEnd,
									pageCount: 12,
									hit: false,
								},
							],
							cache: [],
						}}
						onClose={() => {}}
						onRefresh={async () => {}}
						onPreparsePaths={async () => ({ ok: true })}
						onPreparseUploads={async () => ({ ok: true })}
						onAbortJob={async () => {}}
						onClearFinished={async () => {}}
						onReparseCache={async () => ({ ok: true })}
						onDeleteCache={async () => true}
					/>
				</InteractionLayersProvider>,
			);
		});

		const detRow = host.querySelector('[data-testid="mineru-job-row-job_det"]')!;
		assert.ok(detRow);
		assert.match(detRow.textContent ?? "", /Parsing 5\/20 pages \(25%\)/);
		assert.match(detRow.textContent ?? "", /OCR/);
		const detBar = detRow.querySelector('[data-testid="mineru-job-progress-bar"]')!;
		assert.ok(detBar);
		assert.equal(detBar.getAttribute("aria-valuenow"), "25");
		const detFill = detRow.querySelector<HTMLElement>('[data-testid="mineru-job-progress-fill"]')!;
		assert.ok(detFill);
		assert.equal(detFill.style.width, "25%");
		const detElapsed = detRow.querySelector('[data-testid="mineru-job-elapsed"]')!;
		assert.ok(detElapsed);
		const firstElapsed = detElapsed.textContent ?? "";
		assert.match(firstElapsed, /\d+s/);

		// Verify live 1-second timer advances elapsed display
		await act(async () => {
			await new Promise((r) => setTimeout(r, 1150));
		});
		const secondElapsed = detRow.querySelector('[data-testid="mineru-job-elapsed"]')?.textContent ?? "";
		assert.notEqual(secondElapsed, firstElapsed);

		const indetRow = host.querySelector('[data-testid="mineru-job-row-job_indet"]')!;
		assert.ok(indetRow);
		assert.match(indetRow.textContent ?? "", /Connecting to MinerU server/);
		const indetBar = indetRow.querySelector('[data-testid="mineru-job-progress-bar"]')!;
		assert.ok(indetBar);
		assert.equal(indetBar.getAttribute("aria-valuenow"), null);
		assert.ok(indetRow.querySelector('[data-testid="mineru-job-progress-indeterminate"]'));

		const doneRow = host.querySelector('[data-testid="mineru-job-row-job_done"]')!;
		assert.ok(doneRow);
		const doneDuration = doneRow.querySelector('[data-testid="mineru-job-duration"]')!;
		assert.ok(doneDuration);
		assert.match(doneDuration.textContent ?? "", /1m 15s/);
	});

	it("Archives tab enables Re-parse for uploads with archived originals, shows original status, and confirms before deleting", async () => {
		const uploadKey = `${"d".repeat(64)}_standard`;
		const legacyKey = `${"e".repeat(64)}_flash`;
		const reparsed: string[] = [];
		const deleted: string[] = [];

		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);

		await act(async () => {
			root!.render(
				<MineruPreparseDialogBody
					snapshot={{
						availability: { enabled: true, available: true, tier: "standard", autoPreparse: true, preparseConcurrency: 1 },
						jobs: [],
						cache: [
							{
								cacheKey: uploadKey,
								sha256: "d".repeat(64),
								tier: "standard",
								backend: "local",
								pageCount: 8,
								sourcePaths: [],
								imageCount: 2,
								title: "Uploaded Paper",
								originalFile: "Uploaded Paper.pdf",
								hasOriginal: true,
								origin: "upload",
								submittedName: "upload.pdf",
								createdAt: "2026-12-01T00:00:00Z",
								updatedAt: "2026-12-01T00:00:00Z",
							},
							{
								cacheKey: legacyKey,
								sha256: "e".repeat(64),
								tier: "flash",
								backend: "local",
								pageCount: 3,
								sourcePaths: [],
								imageCount: 0,
								hasOriginal: false,
								createdAt: "2026-12-01T00:00:00Z",
								updatedAt: "2026-12-01T00:00:00Z",
							},
						],
					}}
					onClose={() => {}}
					onRefresh={async () => {}}
					onPreparsePaths={async () => ({ ok: true })}
					onPreparseUploads={async () => ({ ok: true })}
					onAbortJob={async () => {}}
					onClearFinished={async () => {}}
					onReparseCache={async (key) => {
						reparsed.push(key);
						return { ok: true };
					}}
					onDeleteCache={async (key) => {
						deleted.push(key);
						return true;
					}}
					onOpenSettings={() => {}}
				/>,
			);
		});

		const archivesTab = host.querySelector<HTMLButtonElement>('[data-testid="mineru-tab-cache"]')!;
		await act(async () => {
			archivesTab.click();
		});

		const uploadRow = host.querySelector(`[data-testid="mineru-cache-row-${uploadKey}"]`)!;
		assert.ok(uploadRow);
		assert.match(uploadRow.textContent ?? "", /Original archived/i);

		const uploadReparseBtn = uploadRow.querySelector<HTMLButtonElement>('[data-testid="mineru-cache-reparse"]')!;
		assert.equal(uploadReparseBtn.disabled, false);
		await act(async () => {
			uploadReparseBtn.click();
		});
		assert.deepEqual(reparsed, [uploadKey]);

		const legacyRow = host.querySelector(`[data-testid="mineru-cache-row-${legacyKey}"]`)!;
		const legacyReparseBtn = legacyRow.querySelector<HTMLButtonElement>('[data-testid="mineru-cache-reparse"]')!;
		assert.equal(legacyReparseBtn.disabled, true);

		// Delete requires explicit confirmation warning about parsed results & archived original
		const deleteBtn = uploadRow.querySelector<HTMLButtonElement>('[data-testid="mineru-cache-delete"]')!;
		await act(async () => {
			deleteBtn.click();
		});
		assert.deepEqual(deleted, []);

		const confirmBox = host.querySelector('[data-testid="mineru-cache-delete-confirm-box"]')!;
		assert.ok(confirmBox);
		assert.match(confirmBox.textContent ?? "", /parsed results/i);
		assert.match(confirmBox.textContent ?? "", /archived original/i);

		const cancelBtn = host.querySelector<HTMLButtonElement>('[data-testid="mineru-cache-delete-cancel"]')!;
		await act(async () => {
			cancelBtn.click();
		});
		assert.deepEqual(deleted, []);
		assert.equal(host.querySelector('[data-testid="mineru-cache-delete-confirm-box"]'), null);

		await act(async () => {
			uploadRow.querySelector<HTMLButtonElement>('[data-testid="mineru-cache-delete"]')!.click();
		});
		const confirmBtn = host.querySelector<HTMLButtonElement>('[data-testid="mineru-cache-delete-confirm"]')!;
		await act(async () => {
			confirmBtn.click();
		});
		assert.deepEqual(deleted, [uploadKey]);
	});

	it("MineruPreparseDialogBody provides Open folder and Copy path on completed Queue rows and Archives rows, with fallbackCopy", async () => {
		const cacheKey = `${"b".repeat(64)}_standard`;
		const archiveDir = "/data/mineru-cache/Attention Is All You Need";
		const copied: string[] = [];
		const prevClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator ?? {}, "clipboard");
		Object.defineProperty(globalThis.navigator, "clipboard", {
			configurable: true,
			value: {
				writeText: async (text: string) => {
					copied.push(text);
				},
			},
		});

		const requests: Array<{ url: string; body: unknown }> = [];
		let returnFallback = false;
		globalThis.fetch = (async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
			if (returnFallback) {
				return new Response(
					JSON.stringify({
						ok: false,
						fallbackCopy: true,
						dirPath: archiveDir,
						error: "Opening folders is only available on the local machine.",
					}),
					{ status: 403, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(JSON.stringify({ ok: true, dirPath: archiveDir }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;

		try {
			host = dom.document.createElement("div");
			dom.document.body.appendChild(host);
			root = createRoot(host);

			await act(async () => {
				root!.render(
					<InteractionLayersProvider>
						<MineruPreparseDialogBody
							snapshot={{
								availability: {
									enabled: true,
									available: true,
									tier: "standard",
									autoPreparse: true,
									preparseConcurrency: 1,
								},
								jobs: [
									{
										id: "job_done_1",
										sourcePath: "/course/1706.03762.pdf",
										displayName: "1706.03762.pdf",
										archiveTitle: "Attention Is All You Need",
										archiveDir,
										tier: "standard",
										source: "manual",
										upload: false,
										status: "completed",
										cacheKey,
										pageCount: 15,
										createdAt: "2026-11-28T00:00:00Z",
										startedAt: "2026-11-28T00:00:01Z",
										finishedAt: "2026-11-28T00:00:10Z",
									},
								],
								cache: [
									{
										cacheKey,
										sha256: "b".repeat(64),
										tier: "standard",
										backend: "local",
										pageCount: 15,
										sourcePaths: ["/course/1706.03762.pdf"],
										imageCount: 2,
										title: "Attention Is All You Need",
										dirName: "Attention Is All You Need",
										archiveDir,
										createdAt: "2026-11-28T00:00:00Z",
										updatedAt: "2026-11-28T00:00:10Z",
									},
								],
							}}
							onClose={() => {}}
							onRefresh={async () => {}}
							onPreparsePaths={async () => ({ ok: true })}
							onPreparseUploads={async () => ({ ok: true })}
							onAbortJob={async () => {}}
							onClearFinished={async () => {}}
							onReparseCache={async () => ({ ok: true })}
							onDeleteCache={async () => true}
						/>
					</InteractionLayersProvider>,
				);
			});

			// 1. Queue completed row: Open folder + Copy path
			const queueOpenBtn = host.querySelector<HTMLButtonElement>('[data-testid="mineru-job-open-folder"]');
			const queueCopyBtn = host.querySelector<HTMLButtonElement>('[data-testid="mineru-job-copy-path"]');
			assert.ok(queueOpenBtn);
			assert.ok(queueCopyBtn);

			await act(async () => {
				queueOpenBtn.click();
				await Promise.resolve();
			});
			assert.equal(requests[0]?.url, "/api/mineru/open-folder");
			assert.deepEqual(requests[0]?.body, { cacheKey });

			await act(async () => {
				queueCopyBtn.click();
				await Promise.resolve();
			});
			assert.equal(copied[0], archiveDir);

			// 2. Switch to Archives tab: Open folder fallbackCopy + Copy path
			const archivesTab = host.querySelector<HTMLButtonElement>('[data-testid="mineru-tab-cache"]');
			assert.ok(archivesTab);
			await act(async () => {
				archivesTab.click();
			});

			const cacheOpenBtn = host.querySelector<HTMLButtonElement>('[data-testid="mineru-cache-open-folder"]');
			const cacheCopyBtn = host.querySelector<HTMLButtonElement>('[data-testid="mineru-cache-copy-path"]');
			assert.ok(cacheOpenBtn);
			assert.ok(cacheCopyBtn);

			returnFallback = true;
			await act(async () => {
				cacheOpenBtn.click();
				await Promise.resolve();
			});
			assert.equal(requests[1]?.url, "/api/mineru/open-folder");
			assert.deepEqual(requests[1]?.body, { cacheKey });
			assert.equal(copied[1], archiveDir);
			const notice = host.querySelector('[data-testid="mineru-preparse-notice"]')?.textContent ?? "";
			assert.match(notice, /copied/i);

			await act(async () => {
				cacheCopyBtn.click();
				await Promise.resolve();
			});
			assert.equal(copied[2], archiveDir);
		} finally {
			if (prevClipboard) Object.defineProperty(globalThis.navigator, "clipboard", prevClipboard);
		}
	});
});

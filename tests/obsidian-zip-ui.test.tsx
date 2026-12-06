import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	HTMLElement: dom.window.HTMLElement,
	HTMLAnchorElement: dom.window.HTMLAnchorElement,
	IS_REACT_ACT_ENVIRONMENT: true,
});

describe("Ticket 09 Slice 3: Frontend offline ZIP export UI entries", () => {
	it("ObsidianSyncControl: triggers /api/obsidian/export for all scope, downloads ZIP with decoded filename, and surfaces error on failure", async () => {
		const { ObsidianSyncControl } = await import("../components/obsidian-sync-control.tsx");

		const calls: Array<{ url: string; body: unknown }> = [];
		const downloaded: Array<{ href: string; download: string }> = [];
		const prevFetch = globalThis.fetch;
		const prevCreateObjectURL = URL.createObjectURL;
		const prevRevokeObjectURL = URL.revokeObjectURL;
		const prevAnchorClick = dom.window.HTMLAnchorElement.prototype.click;

		let shouldFail = false;
		URL.createObjectURL = () => "blob:mock-zip-url";
		URL.revokeObjectURL = () => {};
		dom.window.HTMLAnchorElement.prototype.click = function clickMock(this: HTMLAnchorElement) {
			downloaded.push({ href: this.getAttribute("href") ?? "", download: this.getAttribute("download") ?? "" });
		};

		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			const body = init?.body ? JSON.parse(String(init.body)) : null;
			calls.push({ url, body });
			if (url === "/api/obsidian/export") {
				if (shouldFail) {
					return new Response(JSON.stringify({ ok: false, error: "导出失败测试提示" }), {
						status: 500,
						headers: { "content-type": "application/json" },
					});
				}
				return new Response(new Uint8Array([0x50, 0x4b, 0x05, 0x06]), {
					status: 200,
					headers: {
						"content-type": "application/zip",
						"content-disposition": `attachment; filename="LearnHarness-Obsidian-all.zip"; filename*=UTF-8''${encodeURIComponent("LearnHarness-Obsidian知识库-2026-12-06.zip")}`,
					},
				});
			}
			return new Response("{}", { status: 200 });
		}) as typeof fetch;

		try {
			const host = document.createElement("div");
			document.body.append(host);
			const root = createRoot(host);

			await act(async () => {
				root.render(<ObsidianSyncControl />);
			});

			const exportBtn = host.querySelector('[data-testid="obsidian-export-zip-all"]') as HTMLButtonElement;
			assert.ok(exportBtn, "ObsidianSyncControl should render 导出离线 ZIP 包 button");
			assert.ok(exportBtn.textContent?.includes("导出离线 ZIP 包"));

			await act(async () => {
				exportBtn.click();
			});

			assert.ok(calls.some((c) => c.url === "/api/obsidian/export" && (c.body as { scope: string }).scope === "all"));
			assert.equal(downloaded.length, 1);
			assert.equal(downloaded[0]!.href, "blob:mock-zip-url");
			assert.equal(downloaded[0]!.download, "LearnHarness-Obsidian知识库-2026-12-06.zip");

			// Failure path
			shouldFail = true;
			await act(async () => {
				exportBtn.click();
			});
			const errBanner = host.querySelector('[data-testid="obsidian-export-zip-error"]');
			assert.ok(errBanner, "Error banner should appear when ZIP export fails");
			assert.ok(errBanner.textContent?.includes("导出失败测试提示"));

			await act(async () => root.unmount());
			host.remove();
		} finally {
			globalThis.fetch = prevFetch;
			URL.createObjectURL = prevCreateObjectURL;
			URL.revokeObjectURL = prevRevokeObjectURL;
			dom.window.HTMLAnchorElement.prototype.click = prevAnchorClick;
		}
	});

	it("SessionExportMenu: provides single-chat 导出离线 ZIP 包 while preserving pure Markdown download and surfaces errors", async () => {
		const { SessionExportMenu } = await import("../components/obsidian-sync-control.tsx");

		const calls: Array<{ url: string; body: unknown }> = [];
		const prevFetch = globalThis.fetch;
		const prevCreateObjectURL = URL.createObjectURL;
		const prevRevokeObjectURL = URL.revokeObjectURL;
		const prevAnchorClick = dom.window.HTMLAnchorElement.prototype.click;

		let shouldFail = false;
		URL.createObjectURL = () => "blob:mock-chat-zip";
		URL.revokeObjectURL = () => {};
		dom.window.HTMLAnchorElement.prototype.click = () => {};

		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			const body = init?.body ? JSON.parse(String(init.body)) : null;
			calls.push({ url, body });
			if (url === "/api/obsidian/export") {
				if (shouldFail) {
					return new Response(JSON.stringify({ ok: false, error: "未找到指定的学习会话。" }), {
						status: 404,
						headers: { "content-type": "application/json" },
					});
				}
				return new Response(new Uint8Array([0x50, 0x4b, 0x05, 0x06]), {
					status: 200,
					headers: { "content-type": "application/zip", "content-disposition": 'attachment; filename="chat.zip"' },
				});
			}
			return new Response("{}", { status: 200 });
		}) as typeof fetch;

		try {
			const host = document.createElement("div");
			document.body.append(host);
			const root = createRoot(host);

			await act(async () => {
				root.render(<SessionExportMenu chatId="chat-zip-ui-1" />);
			});

			const trigger = host.querySelector('[data-testid="session-export-menu-trigger"]') as HTMLButtonElement;
			await act(async () => {
				trigger.click();
			});

			const mdLink = host.querySelector('[data-testid="session-export-markdown"]') as HTMLAnchorElement;
			assert.ok(mdLink, "Pure Markdown download link must remain preserved");
			assert.equal(mdLink.getAttribute("href"), "/api/chats/chat-zip-ui-1/markdown");

			const zipBtn = host.querySelector('[data-testid="session-export-zip"]') as HTMLButtonElement;
			assert.ok(zipBtn, "SessionExportMenu should render 导出离线 ZIP 包 button");
			await act(async () => {
				zipBtn.click();
			});
			assert.ok(
				calls.some(
					(c) =>
						c.url === "/api/obsidian/export" &&
						(c.body as { scope: string; targetId: string }).scope === "chat" &&
						(c.body as { targetId: string }).targetId === "chat-zip-ui-1",
				),
			);

			// Failure path
			shouldFail = true;
			await act(async () => {
				trigger.click();
			});
			const zipBtn2 = host.querySelector('[data-testid="session-export-zip"]') as HTMLButtonElement;
			await act(async () => {
				zipBtn2.click();
			});
			const errBanner = host.querySelector('[data-testid="obsidian-export-zip-error"]');
			assert.ok(errBanner, "Error banner should appear when session ZIP export fails");
			assert.ok(errBanner.textContent?.includes("未找到指定的学习会话"));

			await act(async () => root.unmount());
			host.remove();
		} finally {
			globalThis.fetch = prevFetch;
			URL.createObjectURL = prevCreateObjectURL;
			URL.revokeObjectURL = prevRevokeObjectURL;
			dom.window.HTMLAnchorElement.prototype.click = prevAnchorClick;
		}
	});

	it("Sidebar context menus wire folder-ctx-export-zip and ctx-export-zip while preserving Export as Markdown", () => {
		const sidebarSource = fs.readFileSync(path.join(process.cwd(), "components", "sidebar.tsx"), "utf-8");
		assert.ok(sidebarSource.includes('data-testid="ctx-export-md"'));
		assert.ok(sidebarSource.includes('data-testid="ctx-export-zip"'));
		assert.ok(sidebarSource.includes('data-testid="folder-ctx-export-zip"'));
		assert.ok(sidebarSource.includes("导出离线 ZIP 包"));
	});
});

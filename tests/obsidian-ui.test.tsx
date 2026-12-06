import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	HTMLElement: dom.window.HTMLElement,
	IS_REACT_ACT_ENVIRONMENT: true,
});

describe("Obsidian UI: ObsidianSection & ObsidianSyncControl (Ticket 02)", () => {
	it("ObsidianSection: supports Web manual input + validation and Electron native folder picker", async () => {
		const { ObsidianSection } = await import("../components/settings/obsidian-section.tsx");

		const calls: Array<{ url: string; body: unknown }> = [];
		const prevFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			const body = init?.body ? JSON.parse(String(init.body)) : null;
			calls.push({ url, body });
			if (url === "/api/obsidian/validate") {
				return new Response(
					JSON.stringify({ ok: true, vaultPath: body.vaultPath, rootFolder: body.rootFolder, targetDir: `${body.vaultPath}/${body.rootFolder}` }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response("{}", { status: 200 });
		}) as typeof fetch;

		try {
			// 1. Web mode (no window.lh)
			delete (globalThis.window as unknown as Record<string, unknown>).lh;
			const host = document.createElement("div");
			document.body.append(host);
			const root = createRoot(host);
			const savedSections: unknown[] = [];

			await act(async () => {
				root.render(
					<ObsidianSection
						obsidian={{ vaultPath: "/tmp/vault", rootFolder: "LearnHarness" }}
						onSectionChange={async (_section, value) => {
							savedSections.push(value);
							return true;
						}}
					/>,
				);
			});

			assert.equal(host.querySelector('[data-testid="obsidian-pick-folder"]'), null, "Web mode hides native picker");
			const saveBtn = host.querySelector('[data-testid="obsidian-save"]') as HTMLButtonElement;
			assert.ok(saveBtn);

			await act(async () => {
				saveBtn.click();
			});

			assert.ok(calls.some((c) => c.url === "/api/obsidian/validate"));
			assert.equal(savedSections.length, 1);
			assert.ok(host.querySelector('[data-testid="obsidian-validation-status"]')?.textContent?.includes("/tmp/vault/LearnHarness"));

			await act(async () => root.unmount());
			host.remove();

			// 2. Electron mode (window.lh.chooseAttachmentFolder present)
			(globalThis.window as unknown as Record<string, unknown>).lh = {
				chooseAttachmentFolder: async () => "/Users/test/ObsidianVault",
			};
			const host2 = document.createElement("div");
			document.body.append(host2);
			const root2 = createRoot(host2);

			await act(async () => {
				root2.render(
					<ObsidianSection
						obsidian={{ vaultPath: "", rootFolder: "LearnHarness" }}
						onSectionChange={async () => true}
					/>,
				);
			});

			const pickBtn = host2.querySelector('[data-testid="obsidian-pick-folder"]') as HTMLButtonElement;
			assert.ok(pickBtn, "Electron mode shows native picker button");
			await act(async () => {
				pickBtn.click();
			});

			const vaultInput = host2.querySelector('[data-testid="obsidian-vault-path"]') as HTMLInputElement;
			assert.equal(vaultInput.value, "/Users/test/ObsidianVault");

			await act(async () => root2.unmount());
			host2.remove();
		} finally {
			globalThis.fetch = prevFetch;
			delete (globalThis.window as unknown as Record<string, unknown>).lh;
		}
	});

	it("ObsidianSyncControl: triggers sync, renders report with conflicts, supports keep-local, force-refresh, open folder & obsidian://", async () => {
		const { ObsidianSyncControl } = await import("../components/obsidian-sync-control.tsx");

		const calls: Array<{ url: string; body: unknown }> = [];
		const prevFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			const body = init?.body ? JSON.parse(String(init.body)) : null;
			calls.push({ url, body });
			if (url === "/api/obsidian/sync") {
				const forced = Array.isArray(body?.forceRefreshIds) && body.forceRefreshIds.length > 0;
				return new Response(
					JSON.stringify({
						ok: true,
						targetDir: "/tmp/vault/LearnHarness",
						vaultName: "vault",
						created: forced ? [] : [{ lhId: "chat:c1", title: "新会话", relativePath: "未分类/新会话.md" }],
						updated: forced ? [{ lhId: "chat:c2", title: "冲突会话", relativePath: "数学/冲突会话.md" }] : [],
						skipped: [{ lhId: "chat:c3", title: "未变会话", relativePath: "未分类/未变会话.md" }],
						conflicts: forced
							? []
							: [{ lhId: "chat:c2", title: "冲突会话", relativePath: "数学/冲突会话.md", reason: "托管区被手动修改" }],
						syncedAt: "2026-12-06T00:00:00Z",
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url === "/api/obsidian/open") {
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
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

			const syncBtn = host.querySelector('[data-testid="obsidian-sync-all"]') as HTMLButtonElement;
			assert.ok(syncBtn);
			await act(async () => {
				syncBtn.click();
			});

			const report = host.querySelector('[data-testid="obsidian-sync-report"]');
			assert.ok(report, "sync report panel should appear");
			assert.ok(report.textContent?.includes("新会话.md"));
			assert.ok(report.textContent?.includes("冲突会话.md"));

			const openFolderBtn = host.querySelector('[data-testid="obsidian-open-folder"]') as HTMLButtonElement;
			const openAppBtn = host.querySelector('[data-testid="obsidian-open-app"]') as HTMLButtonElement;
			await act(async () => {
				openFolderBtn.click();
				openAppBtn.click();
			});
			assert.ok(calls.some((c) => c.url === "/api/obsidian/open" && (c.body as { action: string }).action === "folder"));
			assert.ok(calls.some((c) => c.url === "/api/obsidian/open" && (c.body as { action: string }).action === "obsidian"));

			const forceBtn = host.querySelector('[data-testid="obsidian-force-refresh-chat:c2"]') as HTMLButtonElement;
			assert.ok(forceBtn);
			await act(async () => {
				forceBtn.click();
			});
			assert.ok(
				calls.some(
					(c) =>
						c.url === "/api/obsidian/sync" &&
						Array.isArray((c.body as { forceRefreshIds?: string[] })?.forceRefreshIds) &&
						(c.body as { forceRefreshIds: string[] }).forceRefreshIds.includes("chat:c2"),
				),
			);
			assert.equal(host.querySelector('[data-testid="obsidian-force-refresh-chat:c2"]'), null, "conflict resolved after force refresh");

			await act(async () => root.unmount());
			host.remove();
		} finally {
			globalThis.fetch = prevFetch;
		}
	});

	it("ObsidianSection: renders default-off autoSync toggle and persists changes (Ticket 03)", async () => {
		const { ObsidianSection } = await import("../components/settings/obsidian-section.tsx");
		const saved: unknown[] = [];
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);

		await act(async () => {
			root.render(
				<ObsidianSection
					obsidian={{ vaultPath: "/tmp/vault", rootFolder: "LearnHarness" }}
					onSectionChange={async (_section, value) => {
						saved.push(value);
						return true;
					}}
				/>,
			);
		});

		const toggle = host.querySelector('[data-testid="toggle-obsidian-auto-sync"]') as HTMLButtonElement;
		assert.ok(toggle, "autoSync toggle should render");
		assert.equal(toggle.getAttribute("aria-checked"), "false", "autoSync defaults to false");

		await act(async () => {
			toggle.click();
		});
		assert.equal(toggle.getAttribute("aria-checked"), "true");
		assert.ok(saved.some((s) => (s as { autoSync?: boolean }).autoSync === true));

		await act(async () => root.unmount());
		host.remove();
	});

	it("ObsidianSection: renders default-off includePaperPdf toggle and persists changes (Ticket 05)", async () => {
		const { ObsidianSection } = await import("../components/settings/obsidian-section.tsx");
		const saved: unknown[] = [];
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);

		await act(async () => {
			root.render(
				<ObsidianSection
					obsidian={{ vaultPath: "/tmp/vault", rootFolder: "LearnHarness", autoSync: false }}
					onSectionChange={async (_section, value) => {
						saved.push(value);
						return true;
					}}
				/>,
			);
		});

		const pdfToggle = host.querySelector('[data-testid="toggle-obsidian-include-paper-pdf"]') as HTMLButtonElement;
		assert.ok(pdfToggle, "includePaperPdf toggle should render");
		assert.equal(pdfToggle.getAttribute("aria-checked"), "false", "includePaperPdf defaults to false");

		await act(async () => {
			pdfToggle.click();
		});
		assert.equal(pdfToggle.getAttribute("aria-checked"), "true");
		assert.ok(saved.some((s) => (s as { includePaperPdf?: boolean }).includePaperPdf === true));

		await act(async () => root.unmount());
		host.remove();
	});

	it("SessionExportMenu: provides both single-session Obsidian sync and pure Markdown download (Ticket 03)", async () => {
		const { SessionExportMenu } = await import("../components/obsidian-sync-control.tsx");
		const calls: Array<{ url: string; body: unknown }> = [];
		const prevFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			const body = init?.body ? JSON.parse(String(init.body)) : null;
			calls.push({ url, body });
			return new Response(
				JSON.stringify({
					ok: true,
					targetDir: "/tmp/vault/LearnHarness",
					vaultName: "vault",
					created: [],
					updated: [{ lhId: "chat:chat-123", title: "测试会话", relativePath: "未分类/测试会话.md" }],
					skipped: [],
					conflicts: [],
					archived: [],
					syncedAt: "2026-12-06T00:00:00Z",
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as typeof fetch;

		try {
			const host = document.createElement("div");
			document.body.append(host);
			const root = createRoot(host);

			await act(async () => {
				root.render(<SessionExportMenu chatId="chat-123" />);
			});

			const trigger = host.querySelector('[data-testid="session-export-menu-trigger"]') as HTMLButtonElement;
			assert.ok(trigger);
			await act(async () => {
				trigger.click();
			});

			const syncBtn = host.querySelector('[data-testid="session-sync-obsidian"]') as HTMLButtonElement;
			const mdLink = host.querySelector('[data-testid="session-export-markdown"]') as HTMLAnchorElement;
			assert.ok(syncBtn, "Obsidian sync entry should exist");
			assert.ok(mdLink, "Markdown quick download entry should be preserved");
			assert.equal(mdLink.getAttribute("href"), "/api/chats/chat-123/markdown");

			await act(async () => {
				syncBtn.click();
			});
			assert.ok(
				calls.some(
					(c) =>
						c.url === "/api/obsidian/sync" &&
						(c.body as { scope?: string; targetId?: string })?.scope === "chat" &&
						(c.body as { scope?: string; targetId?: string })?.targetId === "chat-123",
				),
			);
			assert.ok(host.querySelector('[data-testid="obsidian-sync-report"]'));

			await act(async () => root.unmount());
			host.remove();
		} finally {
			globalThis.fetch = prevFetch;
		}
	});
});

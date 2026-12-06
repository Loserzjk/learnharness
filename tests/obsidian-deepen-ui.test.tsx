import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installModalDom } from "./modal-dom.ts";
import { InteractionLayersProvider, useInteractionLayers, type InteractionLayersController } from "../components/interaction-layers.tsx";
import { ObsidianSection } from "../components/settings/obsidian-section.tsx";
import {
	ObsidianDeepenDialog,
	ObsidianSyncControl,
	SessionExportMenu,
	useObsidianDeepenController,
} from "../components/obsidian-sync-control.tsx";
import { notifyModelCatalogChanged } from "../components/settings-signal.ts";
import type { AgentSettings, ModelCatalogEntry, ModelCatalogResponse, ObsidianSettings } from "../src/core/index.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	HTMLInputElement: dom.window.HTMLInputElement,
	HTMLButtonElement: dom.window.HTMLButtonElement,
	CustomEvent: dom.window.CustomEvent,
	IS_REACT_ACT_ENVIRONMENT: true,
});
after(installModalDom(dom));
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const originalFetch = globalThis.fetch;
let root: Root | undefined;
let host: HTMLDivElement | undefined;
let layerController: InteractionLayersController | undefined;

function LayerProbe({ children }: { children: React.ReactNode }) {
	layerController = useInteractionLayers();
	return <>{children}</>;
}

const catalogModels: ModelCatalogEntry[] = [
	{
		id: "gpt-4o-mini",
		name: "GPT-4o Mini",
		provider: "openai",
		input: ["text"],
		reasoning: true,
		supportedLevels: ["off", "low", "medium", "high"],
		cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 4096,
	},
	{
		id: "deepseek/deepseek-reasoner",
		name: "DeepSeek Reasoner",
		provider: "openrouter",
		input: ["text"],
		reasoning: true,
		defaultThinkingLevel: "medium",
		supportedLevels: ["low", "medium", "high"],
		cost: { input: 0.5, output: 1.5, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 64000,
		maxTokens: 8192,
	},
];

function catalogResponse(): ModelCatalogResponse {
	return {
		models: catalogModels,
		defaults: null,
		rolePins: {
			researcher: null,
			demoBuilder: null,
			visualMaker: null,
			extractor: null,
			auditor: null,
			sideQuestion: null,
			atomicDeepener: null,
		} as ModelCatalogResponse["rolePins"],
		slots: {
			strong: { model: { provider: "openai", id: "gpt-4o-mini" }, thinkingLevel: "high" },
			cheap: { model: { provider: "openai", id: "gpt-4o-mini" }, thinkingLevel: "low" },
			vision: null,
		},
		providers: [
			{ id: "openai", envVar: "OPENAI_API_KEY", keyPresent: true },
			{ id: "openrouter", envVar: "OPENROUTER_API_KEY", keyPresent: true },
		],
	};
}

function installFetchMock() {
	globalThis.fetch = async (input) => {
		const url = String(input);
		if (url === "/api/models") return Response.json(catalogResponse());
		if (url === "/api/obsidian/validate") return Response.json({ ok: true });
		throw new Error(`Unexpected fetch ${url}`);
	};
}

async function flushUi() {
	for (let i = 0; i < 4; i++) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0));
		});
	}
}

async function renderNode(node: React.ReactNode) {
	if (!root) {
		host = document.createElement("div");
		document.body.append(host);
		root = createRoot(host);
	}
	await act(async () => {
		root!.render(
			<InteractionLayersProvider>
				<LayerProbe>{node}</LayerProbe>
			</InteractionLayersProvider>,
		);
	});
	await flushUi();
}

async function pressKey(target: Element, value: string) {
	const event = new window.Event("keydown", { bubbles: true, cancelable: true });
	Object.assign(event, { key: value, shiftKey: false });
	await act(async () => {
		layerController?.captureKeyDown(event as KeyboardEvent);
		target.dispatchEvent(event);
	});
	await flushUi();
}

afterEach(async () => {
	if (root) {
		await act(async () => root!.unmount());
		root = undefined;
	}
	host?.remove();
	host = undefined;
	globalThis.fetch = originalFetch;
});

describe("Ticket 08 Slice 1 UI — ObsidianSection deepening model override", () => {
	it("shows atomicDeepener override row defaulting to cheap slot and lets user override & reset model/thinking", async () => {
		installFetchMock();
		const obsidian: ObsidianSettings = { vaultPath: "", rootFolder: "LearnHarness" };
		const agentUpdates: AgentSettings[] = [];
		let currentAgent: AgentSettings = {};

		const renderCurrent = async () => {
			await renderNode(
				<ObsidianSection
					obsidian={obsidian}
					onSectionChange={() => true}
					agent={currentAgent}
					onAgentChange={(next) => {
						agentUpdates.push(next);
						currentAgent = next;
					}}
				/>,
			);
			await act(async () => {
				notifyModelCatalogChanged();
			});
			await flushUi();
		};

		await renderCurrent();

		const row = host!.querySelector('[data-testid="obsidian-deepen-model-row"]');
		assert.ok(row, "Expected obsidian-deepen-model-row in ObsidianSection");

		const modelBtn = host!.querySelector<HTMLButtonElement>('[data-testid="obsidian-deepen-model"]');
		assert.ok(modelBtn, "Expected model trigger button");
		assert.match(modelBtn.textContent ?? "", /cheap/i);

		await act(async () => {
			modelBtn.click();
		});
		const menu = document.querySelector('[data-testid="obsidian-deepen-model-menu"]');
		assert.ok(menu, "Expected model dropdown menu");

		const option = Array.from(menu.querySelectorAll("button")).find((btn) =>
			(btn.textContent ?? "").includes("DeepSeek Reasoner"),
		);
		assert.ok(option, "Expected DeepSeek Reasoner entry in catalog menu");

		await act(async () => {
			option.click();
		});
		assert.equal(agentUpdates.length, 1);
		assert.deepEqual(
			(agentUpdates[0]?.models as Record<string, unknown> | undefined)?.atomicDeepener,
			{
				model: { provider: "openrouter", id: "deepseek/deepseek-reasoner" },
				thinkingLevel: "medium",
			},
		);

		await renderCurrent();
		const thinkingBtn = host!.querySelector<HTMLButtonElement>('[data-testid="obsidian-deepen-thinking"]');
		assert.ok(thinkingBtn);
		await act(async () => {
			thinkingBtn.click();
		});
		const thinkingMenu = document.querySelector('[data-testid="obsidian-deepen-thinking-menu"]');
		assert.ok(thinkingMenu);
		const highOpt = Array.from(thinkingMenu.querySelectorAll("button")).find(
			(btn) => (btn.textContent ?? "").trim().toLowerCase() === "high",
		);
		assert.ok(highOpt);
		await act(async () => {
			highOpt.click();
		});
		assert.equal(agentUpdates.length, 2);
		assert.deepEqual(
			(agentUpdates[1]?.models as Record<string, unknown> | undefined)?.atomicDeepener,
			{
				model: { provider: "openrouter", id: "deepseek/deepseek-reasoner" },
				thinkingLevel: "high",
			},
		);

		await renderCurrent();
		await act(async () => {
			host!.querySelector<HTMLButtonElement>('[data-testid="obsidian-deepen-model"]')?.click();
		});
		const resetBtn = document.querySelector<HTMLButtonElement>('[data-testid="obsidian-deepen-model-reset"]');
		assert.ok(resetBtn, "Expected reset button to follow cheap slot");
		await act(async () => {
			resetBtn.click();
		});
		assert.equal(agentUpdates.length, 3);
		assert.equal(
			(agentUpdates[2]?.models as Record<string, unknown> | undefined)?.atomicDeepener,
			undefined,
		);
	});
});

describe("Ticket 08 Slice 4 UI — ObsidianSyncControl, SessionExportMenu & preflight confirmation flow", () => {
	it("shows preflight counts, new-sources hint, redeepen toggle, confirms POST /api/obsidian/deepen and isolates per-node failure without triggering sync", async () => {
		const calls: Array<{ url: string; method: string; body?: unknown }> = [];
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push({
				url,
				method,
				...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
			});
			if (url.startsWith("/api/obsidian/deepen?scope=all")) {
				const redeepen = url.includes("redeepen=true");
				return Response.json({
					scope: "all",
					redeepen,
					totalInScope: 3,
					unDeepenedCount: 2,
					alreadyDeepenedCount: 1,
					toDeepenCount: redeepen ? 3 : 2,
					skippedCount: redeepen ? 0 : 1,
					newSourcesHintCount: 1,
					newSourcesNodeNames: ["高斯散度定理"],
					items: [],
				});
			}
			if (url === "/api/obsidian/deepen" && method === "POST") {
				return Response.json({
					ok: true,
					scope: "all",
					redeepen: true,
					totalInScope: 3,
					toDeepenCount: 3,
					deepenedCount: 2,
					skippedCount: 0,
					failedCount: 1,
					newSourcesHintCount: 1,
					deepened: [
						{ nodeId: "n1", name: "微积分基本定理", model: "openai:gpt-4o-mini", deepenedAt: "2026-12-06T10:00:00Z", status: "deepened" },
						{ nodeId: "n2", name: "高斯散度定理", model: "openai:gpt-4o-mini", deepenedAt: "2026-12-06T10:00:01Z", status: "redeepened" },
					],
					skipped: [],
					failed: [{ nodeId: "n3", name: "斯托克斯公式", error: "upstream rate limit" }],
				});
			}
			throw new Error(`Unexpected request ${method} ${url}`);
		};

		await renderNode(<ObsidianSyncControl />);

		const trigger = host!.querySelector<HTMLButtonElement>('[data-testid="obsidian-deepen-all"]');
		assert.ok(trigger, "Expected obsidian-deepen-all button");
		await act(async () => {
			trigger.click();
		});
		await flushUi();

		const dialog = document.querySelector('[data-testid="obsidian-deepen-dialog"]');
		assert.ok(dialog, "Expected preflight confirmation dialog");
		assert.equal(document.querySelectorAll('[data-testid="obsidian-deepen-dialog"]').length, 1, "ObsidianDeepenDialog must only mount once");
		assert.equal(dialog.querySelector('[data-testid="obsidian-deepen-to-deepen-count"]')?.textContent?.trim(), "2");
		assert.equal(dialog.querySelector('[data-testid="obsidian-deepen-skipped-count"]')?.textContent?.trim(), "1");
		const hintEl = dialog.querySelector('[data-testid="obsidian-deepen-new-sources-hint"]');
		assert.ok(hintEl, "Expected new significant sources hint");
		assert.match(hintEl.textContent ?? "", /高斯散度定理/);

		const toggle = dialog.querySelector<HTMLInputElement>('[data-testid="obsidian-deepen-redeepen-toggle"]');
		assert.ok(toggle);
		await act(async () => {
			toggle.click();
		});
		await flushUi();

		assert.equal(dialog.querySelector('[data-testid="obsidian-deepen-to-deepen-count"]')?.textContent?.trim(), "3");
		assert.equal(dialog.querySelector('[data-testid="obsidian-deepen-skipped-count"]')?.textContent?.trim(), "0");

		const confirmBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="obsidian-deepen-confirm"]');
		assert.ok(confirmBtn);
		await act(async () => {
			confirmBtn.click();
		});
		await flushUi();

		assert.ok(!calls.some((c) => c.url.includes("/api/obsidian/sync")), "AI deepen UI flow must never invoke ordinary sync");
		const postCall = calls.find((c) => c.url === "/api/obsidian/deepen" && c.method === "POST");
		assert.ok(postCall);
		assert.deepEqual(postCall.body, { scope: "all", redeepen: true });

		const reportEl = dialog.querySelector('[data-testid="obsidian-deepen-report"]');
		assert.ok(reportEl, "Expected deepen completion report");
		assert.match(reportEl.textContent ?? "", /斯托克斯公式/);
		assert.match(reportEl.textContent ?? "", /upstream rate limit/);
	});

	it("supports single-chat deepening via SessionExportMenu and surfaces 503 BYOK errors cleanly", async () => {
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.startsWith("/api/obsidian/deepen?scope=chat")) {
				return Response.json({
					scope: "chat",
					targetId: "chat_123",
					redeepen: false,
					totalInScope: 2,
					unDeepenedCount: 2,
					alreadyDeepenedCount: 0,
					toDeepenCount: 2,
					skippedCount: 0,
					newSourcesHintCount: 0,
					newSourcesNodeNames: [],
					items: [],
				});
			}
			if (url === "/api/obsidian/deepen" && method === "POST") {
				return Response.json(
					{
						error: "Configure models in Settings before continuing",
						code: "models_not_configured",
						missing: ["cheap"],
					},
					{ status: 503 },
				);
			}
			throw new Error(`Unexpected request ${method} ${url}`);
		};

		await renderNode(<SessionExportMenu chatId="chat_123" />);
		await act(async () => {
			host!.querySelector<HTMLButtonElement>('[data-testid="session-export-menu-trigger"]')?.click();
		});
		const deepenBtn = host!.querySelector<HTMLButtonElement>('[data-testid="session-deepen-obsidian"]');
		assert.ok(deepenBtn, "Expected session-deepen-obsidian button in SessionExportMenu");
		await act(async () => {
			deepenBtn.click();
		});
		await flushUi();

		const dialog = document.querySelector('[data-testid="obsidian-deepen-dialog"]');
		assert.ok(dialog);
		await act(async () => {
			dialog.querySelector<HTMLButtonElement>('[data-testid="obsidian-deepen-confirm"]')?.click();
		});
		await flushUi();

		const errEl = dialog.querySelector('[data-testid="obsidian-deepen-error"]');
		assert.ok(errEl, "Expected BYOK error display");
		assert.match(errEl.textContent ?? "", /Configure models|设置/);
	});

	it("supports folder-scoped deepening via useObsidianDeepenController & ObsidianDeepenDialog", async () => {
		const requests: Array<{ url: string; method: string; body?: unknown }> = [];
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			requests.push({
				url,
				method,
				...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
			});
			if (url.startsWith("/api/obsidian/deepen?")) {
				return Response.json({
					scope: "folder",
					targetId: "f_math",
					redeepen: false,
					totalInScope: 2,
					unDeepenedCount: 1,
					alreadyDeepenedCount: 1,
					toDeepenCount: 1,
					skippedCount: 1,
					newSourcesHintCount: 0,
					newSourcesNodeNames: [],
					items: [],
				});
			}
			if (url === "/api/obsidian/deepen" && method === "POST") {
				return Response.json({
					ok: true,
					scope: "folder",
					targetId: "f_math",
					redeepen: false,
					totalInScope: 2,
					toDeepenCount: 1,
					deepenedCount: 1,
					skippedCount: 1,
					failedCount: 0,
					newSourcesHintCount: 0,
					deepened: [
						{ nodeId: "n_1", name: "拉格朗日中值定理", model: "openai:gpt-4o-mini", deepenedAt: "2026-12-06T10:00:00Z", status: "deepened" },
					],
					skipped: [{ nodeId: "n_2", name: "罗尔定理", reason: "already_deepened", hasNewSignificantSources: false }],
					failed: [],
				});
			}
			throw new Error(`Unexpected ${method} ${url}`);
		};

		function FolderDeepenHarness() {
			const controller = useObsidianDeepenController();
			return (
				<>
					<button
						type="button"
						data-testid="trigger-folder-deepen"
						onClick={() => controller.openDeepen("folder", "f_math", "数学分析")}
					>
						Deepen Folder
					</button>
					<ObsidianDeepenDialog controller={controller} />
				</>
			);
		}

		await renderNode(<FolderDeepenHarness />);
		await act(async () => {
			host!.querySelector<HTMLButtonElement>('[data-testid="trigger-folder-deepen"]')?.click();
		});
		await flushUi();

		const dialog = document.querySelector('[data-testid="obsidian-deepen-dialog"]');
		assert.ok(dialog);
		assert.match(dialog.textContent ?? "", /数学分析/);
		assert.equal(dialog.querySelector('[data-testid="obsidian-deepen-to-deepen-count"]')?.textContent?.trim(), "1");
		assert.equal(dialog.querySelector('[data-testid="obsidian-deepen-skipped-count"]')?.textContent?.trim(), "1");

		await act(async () => {
			dialog.querySelector<HTMLButtonElement>('[data-testid="obsidian-deepen-confirm"]')?.click();
		});
		await flushUi();

		const postCall = requests.find((r) => r.method === "POST");
		assert.deepEqual(postCall?.body, { scope: "folder", targetId: "f_math", redeepen: false });
		const report = dialog.querySelector('[data-testid="obsidian-deepen-report"]');
		assert.ok(report);
		assert.match(report.textContent ?? "", /拉格朗日中值定理/);
	});

	it("wires ObsidianDeepenDialog through HostDialog (Escape close when idle, blocked while running) and popups through InteractionLayers", async () => {
		let resolvePost!: (res: Response) => void;
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.startsWith("/api/obsidian/deepen?scope=all")) {
				return Response.json({
					scope: "all",
					redeepen: false,
					totalInScope: 1,
					unDeepenedCount: 1,
					alreadyDeepenedCount: 0,
					toDeepenCount: 1,
					skippedCount: 0,
					newSourcesHintCount: 0,
					newSourcesNodeNames: [],
					items: [],
				});
			}
			if (url === "/api/obsidian/deepen" && method === "POST") {
				return new Promise<Response>((resolve) => {
					resolvePost = resolve;
				});
			}
			if (url === "/api/obsidian/sync" && method === "POST") {
				return Response.json({
					ok: true,
					targetDir: "/tmp/vault/LearnHarness",
					vaultName: "vault",
					created: [{ lhId: "chat:1", relativePath: "学习记录/会话.md" }],
					updated: [],
					skipped: [],
					archived: [],
					deleted: [],
					conflicts: [],
					warnings: [],
					durationMs: 5,
				});
			}
			throw new Error(`Unexpected ${method} ${url}`);
		};

		await renderNode(<ObsidianSyncControl />);
		await act(async () => {
			host!.querySelector<HTMLButtonElement>('[data-testid="obsidian-deepen-all"]')?.click();
		});
		await flushUi();

		const dialog1 = document.querySelector('[data-testid="obsidian-deepen-dialog"]');
		assert.ok(dialog1);
		await pressKey(dialog1, "Escape");
		assert.equal(document.querySelector('[data-testid="obsidian-deepen-dialog"]'), null, "Escape must dismiss idle HostDialog");

		// Re-open, start running, and verify Escape is blocked mid-run
		await act(async () => {
			host!.querySelector<HTMLButtonElement>('[data-testid="obsidian-deepen-all"]')?.click();
		});
		await flushUi();
		const dialog2 = document.querySelector('[data-testid="obsidian-deepen-dialog"]')!;
		await act(async () => {
			dialog2.querySelector<HTMLButtonElement>('[data-testid="obsidian-deepen-confirm"]')?.click();
		});
		await flushUi();
		await pressKey(dialog2, "Escape");
		assert.ok(document.querySelector('[data-testid="obsidian-deepen-dialog"]'), "Escape must be blocked while deepening is running");

		await act(async () => {
			resolvePost(
				Response.json({
					ok: true,
					scope: "all",
					deepenedCount: 1,
					skippedCount: 0,
					failedCount: 0,
					redeepenedCount: 0,
					deepened: [{ nodeId: "n1", name: "测试概念", status: "deepened" }],
					skipped: [],
					failed: [],
					synced: { written: [], skipped: [], deleted: [], conflicts: [] },
				}),
			);
		});
		await flushUi();
		await pressKey(document.querySelector('[data-testid="obsidian-deepen-dialog"]')!, "Escape");
		assert.equal(document.querySelector('[data-testid="obsidian-deepen-dialog"]'), null);

		// ObsidianSyncReportPopover dismisses on Escape and outside pointerdown
		await act(async () => {
			host!.querySelector<HTMLButtonElement>('[data-testid="obsidian-sync-all"]')?.click();
		});
		await flushUi();
		const popover = host!.querySelector('[data-testid="obsidian-sync-report"]');
		assert.ok(popover, "Expected ObsidianSyncReportPopover");
		await pressKey(popover, "Escape");
		assert.equal(host!.querySelector('[data-testid="obsidian-sync-report"]'), null, "Escape must close sync report popover");

		await act(async () => {
			host!.querySelector<HTMLButtonElement>('[data-testid="obsidian-sync-all"]')?.click();
		});
		await flushUi();
		assert.ok(host!.querySelector('[data-testid="obsidian-sync-report"]'));
		await act(async () => {
			document.body.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
		});
		await flushUi();
		assert.equal(host!.querySelector('[data-testid="obsidian-sync-report"]'), null, "Outside pointerdown must close sync report popover");

		// SessionExportMenu dismisses on Escape and outside pointerdown
		await renderNode(<SessionExportMenu chatId="c_pop" />);
		await act(async () => {
			host!.querySelector<HTMLButtonElement>('[data-testid="session-export-menu-trigger"]')?.click();
		});
		await flushUi();
		const menu = host!.querySelector('[role="menu"]');
		assert.ok(menu, "Expected SessionExportMenu role=menu");
		await pressKey(menu, "Escape");
		assert.equal(host!.querySelector('[role="menu"]'), null, "Escape must close SessionExportMenu");

		await act(async () => {
			host!.querySelector<HTMLButtonElement>('[data-testid="session-export-menu-trigger"]')?.click();
		});
		await flushUi();
		assert.ok(host!.querySelector('[role="menu"]'));
		await act(async () => {
			document.body.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
		});
		await flushUi();
		assert.equal(host!.querySelector('[role="menu"]'), null, "Outside pointerdown must close SessionExportMenu");
	});
});

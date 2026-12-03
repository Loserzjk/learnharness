import React, { act } from "react";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { SettingsDialogProvider, useSettingsDialog } from "../components/settings/settings-dialog.tsx";
import { AgentSection } from "../components/settings/agent-section.tsx";
import { installModalDom } from "./modal-dom.ts";

let root: Root | undefined;
let restore: (() => void) | undefined;
const originalFetch = globalThis.fetch;

afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	await new Promise((resolve) => setTimeout(resolve, 5));
	restore?.();
	restore = undefined;
	globalThis.fetch = originalFetch;
});

describe("Visual Engine settings group", () => {
	it("renders the dedicated Visual Engine group with visualMaker, demoBuilder, and demoVisionReview toggle", () => {
		const html = renderToStaticMarkup(
			<InteractionLayersProvider>
				<AgentSection
					agent={undefined}
					models={undefined}
					graph={undefined}
					compaction={undefined}
					onSectionChange={() => true}
					onModelsChange={() => {}}
					onCompactionChange={() => true}
				/>
			</InteractionLayersProvider>,
		);
		assert.ok(html.includes('data-testid="group-visual-engine"'), "Visual Engine group");
		assert.ok(html.includes('data-testid="visual-engine-role-visualMaker"'), "visualMaker row");
		assert.ok(html.includes('data-testid="visual-engine-role-demoBuilder"'), "demoBuilder row");
		assert.ok(html.includes('data-testid="demo-vision-review-row"'), "demoVisionReview row");
		assert.doesNotMatch(html, /research, build demos, and grade/, "cheap slot hint should not claim demo building");
		assert.match(html, /sessions and interactive demos/, "strong slot hint should reflect interactive demos");
	});

	it("persists demoVisionReview toggle and demoBuilder model override through SettingsDialogProvider", async () => {
		const dom = parseHTML("<html><head></head><body><div id='root'></div></body></html>");
		const globals = {
			React,
			window: dom.window,
			document: dom.document,
			Element: dom.window.Element,
			HTMLElement: dom.window.HTMLElement,
			IS_REACT_ACT_ENVIRONMENT: true,
		};
		const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
		Object.assign(globalThis, globals);
		const restoreModal = installModalDom(dom);
		restore = () => {
			restoreModal();
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		};

		let storedSettings: Record<string, unknown> = { version: 1 };
		const putBodies: Array<{ url: string; body: unknown }> = [];
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			if (url === "/api/settings") {
				return Response.json({ settings: storedSettings });
			}
			if (url === "/api/settings/agent" && init?.method === "PUT") {
				const parsed = JSON.parse(String(init.body ?? "{}"));
				putBodies.push({ url, body: parsed });
				storedSettings = { ...storedSettings, agent: parsed };
				return Response.json({ settings: storedSettings });
			}
			if (url === "/api/keys") return Response.json({ keys: [], providers: [] });
			if (url === "/api/settings/prompts") return Response.json({ prober: [], teacher: [], practice: [] });
			if (url === "/api/models") {
				return Response.json({
					models: [
						{
							id: "claude-sonnet-4",
							name: "Claude Sonnet 4",
							provider: "anthropic",
							input: ["text", "image"],
							supportedLevels: ["low", "medium", "high"],
							defaultThinkingLevel: "medium",
						},
					],
					slots: {},
					providers: [{ id: "anthropic", envVar: "ANTHROPIC_API_KEY", keyPresent: true }],
				});
			}
			if (url === "/api/search") return Response.json({ available: false, engine: null, reason: "No key" });
			return Response.json({});
		};

		let settings!: ReturnType<typeof useSettingsDialog>;
		function Harness() {
			settings = useSettingsDialog();
			return null;
		}
		root = createRoot(document.querySelector("#root")!);
		await act(async () =>
			root!.render(
				<InteractionLayersProvider>
					<SettingsDialogProvider>
						<Harness />
					</SettingsDialogProvider>
				</InteractionLayersProvider>,
			),
		);
		await act(async () => settings.open("agent"));

		const toggle = document.querySelector<HTMLButtonElement>('[data-testid="demo-vision-review-row"] button[role="switch"]');
		assert(toggle, "missing demoVisionReview switch");
		assert.equal(toggle.getAttribute("aria-checked"), "false", "default off");

		await act(async () => {
			toggle.click();
		});
		assert.equal(
			(putBodies.at(-1)?.body as { demoVisionReview?: boolean })?.demoVisionReview,
			true,
			"persists demoVisionReview: true",
		);

		const modelTrigger = document.querySelector<HTMLButtonElement>('[data-testid="visual-engine-model-demoBuilder"]');
		assert(modelTrigger, "missing demoBuilder model trigger");
		await act(async () => {
			modelTrigger.click();
		});
		const modelOption = document.querySelector<HTMLButtonElement>('[data-testid="model-option-claude-sonnet-4"]');
		assert(modelOption, "missing claude-sonnet-4 option");
		await act(async () => {
			modelOption.click();
		});
		const lastAgent = putBodies.at(-1)?.body as { models?: { demoBuilder?: { model?: { provider: string; id: string } } } };
		assert.deepEqual(lastAgent?.models?.demoBuilder?.model, { provider: "anthropic", id: "claude-sonnet-4" });
	});
});

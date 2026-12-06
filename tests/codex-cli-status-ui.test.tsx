import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { CodexCliInstallationStatus } from "../components/settings/codex-cli-status.tsx";
import { ModelControl } from "../components/model-picker.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { notifyModelCatalogChanged, onModelCatalogChanged } from "../components/settings-signal.ts";
import type { ModelCatalogResponse } from "../src/core/contracts/models.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	CustomEvent: dom.window.CustomEvent,
	IS_REACT_ACT_ENVIRONMENT: true,
});
const originalFetch = globalThis.fetch;
let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	root = undefined;
	host = undefined;
	globalThis.fetch = originalFetch;
});

test("a failed settings read offers retry and unlocks the Codex toggle after recovery", async () => {
	let reads = 0;
	globalThis.fetch = (async (url) => {
		assert.equal(url, "/api/settings");
		reads++;
		return reads === 1
			? new Response(null, { status: 503 })
			: Response.json({ settings: { version: 1, codexCli: { enabled: false } } });
	}) as typeof fetch;

	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root!.render(<CodexCliInstallationStatus />));

	const toggle = () => document.querySelector<HTMLButtonElement>('[role="switch"]')!;
	const retry = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Retry");
	assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /Could not load Codex CLI settings/);
	assert.equal(toggle().disabled, true);
	assert.ok(retry());

	await act(async () => retry()!.click());
	assert.equal(reads, 2);
	assert.equal(document.querySelector('[role="alert"]'), null);
	assert.equal(toggle().disabled, false);
	assert.equal(toggle().getAttribute("aria-checked"), "false");
});

test("settings explains that Codex native tools are allowed inside the restricted sandbox", async () => {
	globalThis.fetch = (async (url) => {
		if (url === "/api/settings") return Response.json({ settings: { version: 1, codexCli: { enabled: true } } });
		if (url === "/api/codex-cli") return Response.json({ state: "available", version: "0.172.0", minimumVersion: "0.171.0", providerConnectivity: "unverified", lastRequestError: null, checking: false });
		throw new Error(`Unexpected request: ${String(url)}`);
	}) as typeof fetch;

	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(<CodexCliInstallationStatus />);
		await new Promise((resolve) => setTimeout(resolve, 0));
	});

	assert.match(host.textContent ?? "", /Codex native tools may be used/i);
	assert.match(host.textContent ?? "", /without LearnHarness tool authorization/i);
	assert.match(host.textContent ?? "", /read-only sandbox/i);
	assert.match(host.textContent ?? "", /network access disabled/i);
	assert.match(host.textContent ?? "", /configured MCP servers are disabled/i);
	assert.match(host.textContent ?? "", /not limited to LearnHarness tools/i);
});

test("settings separates recognized configuration from connectivity and posts deliberate checks", async () => {
	const calls: Array<{ url: string; method: string }> = [];
	globalThis.fetch = (async (input, init) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		calls.push({ url, method });
		if (url === "/api/settings") return Response.json({ settings: { version: 1, codexCli: { enabled: true } } });
		if (url === "/api/codex-cli") return Response.json({
			state: "available", version: "0.172.0", minimumVersion: "0.171.0",
			providerConnectivity: "unverified", lastRequestError: "Check model access and quota.", checking: false,
		});
		throw new Error(`Unexpected request: ${url}`);
	}) as typeof fetch;

	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(<CodexCliInstallationStatus />);
		await new Promise((resolve) => setTimeout(resolve, 0));
	});

	assert.match(host.textContent ?? "", /Codex configuration recognized — models are available/);
	assert.match(host.textContent ?? "", /Provider connectivity has not been verified yet/);
	assert.match(host.textContent ?? "", /Check model access and quota/);
	assert.match(host.textContent ?? "", /same Windows user/);
	assert.deepEqual(calls.filter((call) => call.url === "/api/codex-cli").map((call) => call.method), ["GET"]);
	const checkAgain = document.querySelector<HTMLButtonElement>('[data-testid="codex-cli-check-again"]')!;
	await act(async () => checkAgain.click());
	assert.deepEqual(calls.filter((call) => call.url === "/api/codex-cli").map((call) => call.method), ["GET", "POST"]);
});

test("the session picker displays a missing Codex pin as Unavailable and preserves it across refreshed catalogs", async () => {
	const pin = { provider: "codex-cli", id: "old-provider-model" };
	const catalog: ModelCatalogResponse = { models: [], providers: [], defaults: { model: pin }, slots: { strong: { model: pin }, cheap: null, vision: null }, rolePins: { researcher: null, demoBuilder: null, visualMaker: null, extractor: null, auditor: null, sideQuestion: null, atomicDeepener: null } };
	const writes: string[] = [];
	globalThis.fetch = (async (input, init) => {
		const url = String(input);
		if (init?.method && init.method !== "GET") writes.push(url);
		if (url === "/api/models") return Response.json(catalog);
		if (url === "/api/settings") return Response.json({ settings: { models: { strong: { model: pin } } } });
		if (url === "/api/chats/stale-session") return Response.json({ settings: { model: pin } });
		throw new Error(`Unexpected request: ${url}`);
	}) as typeof fetch;
	host = document.createElement("div"); document.body.append(host); root = createRoot(host);
	await act(async () => root!.render(<InteractionLayersProvider><ModelControl chatId="stale-session" /></InteractionLayersProvider>));
	assert.match(document.querySelector('[data-testid="stats-model"]')?.textContent ?? "", /Unavailable/);
	catalog.models = [{ provider: "codex-cli", id: "fresh-model", name: "Fresh model", reasoning: false, input: ["text"], supportedLevels: ["off"], cost: null, contextWindow: null, maxTokens: null }];
	await act(async () => notifyModelCatalogChanged());
	assert.match(document.querySelector('[data-testid="stats-model"]')?.textContent ?? "", /Unavailable/);
	assert.deepEqual(writes, [], "a refreshed first/default model must never overwrite the saved pin");
});

test("settings explains provider switching and manual recovery of unavailable saved selections", async () => {
	globalThis.fetch = (async (url) => {
		if (url === "/api/settings") return Response.json({ settings: { version: 1, codexCli: { enabled: true } } });
		if (url === "/api/codex-cli") return Response.json({ state: "available", version: "0.172.0", minimumVersion: "0.171.0", providerConnectivity: "unverified", lastRequestError: null, checking: false });
		throw new Error(`Unexpected request: ${String(url)}`);
	}) as typeof fetch;
	host = document.createElement("div"); document.body.append(host); root = createRoot(host);
	await act(async () => root!.render(<CodexCliInstallationStatus />));
	assert.match(host.textContent ?? "", /Check again after switching providers/);
	assert.match(host.textContent ?? "", /Unavailable/);
	assert.match(host.textContent ?? "", /manually select an active model/i);
});

test("closing settings while Check again is in flight still notifies the model catalog when the check finishes", async () => {
	let resolveCheck!: (res: Response) => void;
	const checkPromise = new Promise<Response>((resolve) => { resolveCheck = resolve; });
	let checkAborted = false;
	let catalogNotified = 0;
	const stop = onModelCatalogChanged(() => { catalogNotified++; });
	try {
		globalThis.fetch = (async (input, init) => {
			const url = String(input);
			if (url === "/api/settings") return Response.json({ settings: { version: 1, codexCli: { enabled: true } } });
			if (url === "/api/codex-cli" && (init?.method ?? "GET") === "GET") {
				return Response.json({ state: "available", version: "0.172.0", minimumVersion: "0.171.0", providerConnectivity: "unverified", lastRequestError: null, checking: false });
			}
			if (url === "/api/codex-cli" && init?.method === "POST") {
				init.signal?.addEventListener("abort", () => { checkAborted = true; }, { once: true });
				return checkPromise;
			}
			throw new Error(`Unexpected request: ${url}`);
		}) as typeof fetch;

		host = document.createElement("div"); document.body.append(host); root = createRoot(host);
		await act(async () => {
			root!.render(<CodexCliInstallationStatus />);
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		const baselineNotifications = catalogNotified;
		const checkAgain = document.querySelector<HTMLButtonElement>('[data-testid="codex-cli-check-again"]')!;
		await act(async () => checkAgain.click());
		await act(async () => root!.unmount());

		resolveCheck(Response.json({ state: "available", version: "0.172.0", minimumVersion: "0.171.0", providerConnectivity: "unverified", lastRequestError: null, checking: false }));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

		assert.equal(checkAborted, false, "explicit Check again should not be aborted when Settings closes");
		assert.equal(catalogNotified, baselineNotifications + 1, "model catalog should be notified once the background Check again finishes");
	} finally {
		stop();
	}
});

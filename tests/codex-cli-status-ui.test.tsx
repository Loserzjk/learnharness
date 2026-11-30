import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { CodexCliInstallationStatus } from "../components/settings/codex-cli-status.tsx";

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

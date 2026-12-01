"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { type CodexInstallationStatus, type UserSettings } from "@/src/core";
import { notifyModelCatalogChanged, notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { Button } from "@/components/ui/button";
import { Toggle } from "./controls";

export function codexCliStatusLabel(status: (CodexInstallationStatus & { signedIn?: boolean | null; error?: string }) | null): string {
	switch (status?.state) {
		case "disabled": return "Disabled";
		case "not-found": return "Not found";
		case "meets-minimum": return status.signedIn === false ? "Sign in to Codex CLI in your terminal" : status.signedIn === true ? `Version ${status.version} - signed in` : status.error ?? "Login status could not be checked";
		case "update-required": return `Update to ${status.minimumVersion} or newer`;
		case "protocol-incompatible": return status.message ?? "Codex App Server protocol is incompatible";
		case "not-signed-in": return "Sign in to Codex CLI in your terminal";
		case "available": return status.version ? `Version ${status.version} · ready` : "Codex CLI ready";
		default: return "Version could not be checked";
	}
}

export function CodexCliInstallationStatus() {
	const [enabled, setEnabled] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<(CodexInstallationStatus & { signedIn?: boolean | null; error?: string }) | null>(null);
	const [busy, setBusy] = useState(false);
	const request = useRef<AbortController | null>(null);
	const settingsRead = useRef<AbortController | null>(null);
	const settingsWrite = useRef<AbortController | null>(null);

	const read = useCallback(async () => {
		settingsRead.current?.abort();
		const controller = new AbortController();
		settingsRead.current = controller;
		setLoaded(false);
		setError(null);
		try {
			const response = await fetch("/api/settings", { cache: "no-store", signal: controller.signal });
			if (!response.ok) throw new Error("settings unavailable");
			const body = await response.json() as { settings: UserSettings | null };
			if (!controller.signal.aborted) {
				setEnabled(body.settings?.codexCli?.enabled === true);
				setLoaded(true);
				setError(null);
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not load Codex CLI settings.");
		}
	}, []);
	useEffect(() => {
		void read();
		return () => { settingsRead.current?.abort(); settingsWrite.current?.abort(); };
	}, [read]);
	useSettingsSaved((section) => { if (section === "codexCli") void read(); });

	const save = async (next: boolean) => {
		const controller = new AbortController();
		settingsWrite.current = controller;
		settingsRead.current?.abort();
		setSaving(true);
		setError(null);
		try {
			const response = await fetch("/api/settings/codexCli", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: next }),
				signal: controller.signal,
			});
			if (!response.ok) throw new Error("settings write failed");
			const body = await response.json() as { settings: UserSettings };
			if (typeof body.settings?.codexCli?.enabled !== "boolean") throw new Error("invalid settings response");
			if (!controller.signal.aborted) {
				setEnabled(body.settings.codexCli.enabled);
				notifySettingsSaved("codexCli");
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not save Codex CLI settings.");
		} finally {
			if (!controller.signal.aborted) setSaving(false);
		}
	};

	const refresh = useCallback(async () => {
		if (!enabled) return;
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		setBusy(true);
		try {
			const response = await fetch("/api/codex-cli", {
				cache: "no-store",
				signal: controller.signal,
				headers: { "x-learnharness-codex-cli": "1" },
			});
			if (!response.ok) throw new Error("status unavailable");
			const value = await response.json() as CodexInstallationStatus & { signedIn?: boolean | null; error?: string };
			if (!["disabled", "not-found", "meets-minimum", "update-required", "version-unchecked", "protocol-incompatible", "not-signed-in", "available"].includes(value.state)
				|| (value.version !== null && (typeof value.version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value.version)))) {
				throw new Error("invalid status");
			}
			if (!controller.signal.aborted) {
				setStatus(value);
				notifyModelCatalogChanged();
			}
		} catch {
			if (!controller.signal.aborted) setStatus(null);
		} finally {
			if (!controller.signal.aborted) setBusy(false);
		}
	}, [enabled]);
	useEffect(() => {
		if (enabled) void refresh();
		else { request.current?.abort(); setStatus(null); setBusy(false); }
		return () => request.current?.abort();
	}, [enabled, refresh]);

	return <div className="space-y-2" data-testid="codex-cli-installation">
		<div className="flex items-center gap-3">
			<span className="font-prose text-(length:--lh-prose-size) text-foreground">Codex CLI</span>
			<Toggle label="Codex CLI" checked={enabled} disabled={!loaded || saving} onChange={(next) => void save(next)} />
		</div>
		{error && <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-error">
			<span>{error}</span>
			{!loaded && <Button type="button" size="xs" variant="outline" onClick={() => void read()}>Retry</Button>}
		</div>}
		{enabled && <>
			<div className="flex flex-wrap items-center gap-3">
				<span role="status" className="text-xs text-muted-foreground">{busy ? "Checking…" : codexCliStatusLabel(status)}</span>
				<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" disabled={busy} onClick={() => void refresh()} data-testid="codex-cli-check-again">Check again</Button>
			</div>
			<p className="text-xs leading-relaxed text-muted-foreground" data-testid="codex-cli-tool-boundary-warning">Codex native tools may be used during learning turns without LearnHarness tool authorization, so available tools are not limited to LearnHarness tools. Each turn uses a temporary working directory with a read-only sandbox and network access disabled; user-configured MCP servers are disabled.</p>
			<p className="text-xs leading-relaxed text-muted-foreground">Install and sign in to <code className="font-mono">codex</code> in your terminal, then select a verified model. See the Codex CLI setup guide for <code className="font-mono">CODEX_HOME</code>, protocol status, and troubleshooting.</p>
		</>}
	</div>;
}

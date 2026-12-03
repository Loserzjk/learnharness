"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { type CodexCliRuntimeStatus, type UserSettings } from "@/src/core";
import { notifyModelCatalogChanged, notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { Button } from "@/components/ui/button";
import { Toggle } from "./controls";

export function codexCliStatusLabel(status: CodexCliRuntimeStatus | null): string {
	switch (status?.state) {
		case "disabled": return "Disabled";
		case "not-found": return "Not found";
		case "meets-minimum": return `Version ${status.version} meets minimum`;
		case "update-required": return `Update to ${status.minimumVersion} or newer`;
		case "protocol-incompatible": return status.message ?? "Codex App Server protocol is incompatible";
		case "not-signed-in": return "Codex configuration is not recognized";
		case "available": return "Codex configuration recognized — models are available";
		default: return "Version could not be checked";
	}
}

export function CodexCliInstallationStatus() {
	const [enabled, setEnabled] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [checkError, setCheckError] = useState<string | null>(null);
	const [status, setStatus] = useState<CodexCliRuntimeStatus | null>(null);
	const [busy, setBusy] = useState(false);
	const request = useRef<AbortController | null>(null);
	const requestKind = useRef<"GET" | "POST" | null>(null);
	const mounted = useRef(true);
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
		mounted.current = true;
		void read();
		return () => {
			mounted.current = false;
			settingsRead.current?.abort();
			settingsWrite.current?.abort();
		};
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

	const refresh = useCallback(async (explicit = false) => {
		if (!enabled) return;
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		requestKind.current = explicit ? "POST" : "GET";
		setBusy(true);
		setCheckError(null);
		if (explicit) setStatus((current) => current ? { ...current, providerConnectivity: "unverified", lastRequestError: null, checking: true } : current);
		try {
			const response = await fetch("/api/codex-cli", {
				method: explicit ? "POST" : "GET",
				cache: "no-store",
				signal: controller.signal,
				headers: { "x-learnharness-codex-cli": "1" },
			});
			if (!response.ok) throw new Error("status unavailable");
			const value = await response.json() as CodexCliRuntimeStatus;
			if (!["disabled", "not-found", "meets-minimum", "update-required", "version-unchecked", "protocol-incompatible", "not-signed-in", "available"].includes(value.state)
				|| (value.version !== null && (typeof value.version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value.version)))
				|| !["unverified", "verified"].includes(value.providerConnectivity)
				|| (value.lastRequestError !== null && typeof value.lastRequestError !== "string")
				|| typeof value.checking !== "boolean") {
				throw new Error("invalid status");
			}
			if (!controller.signal.aborted) {
				if (mounted.current) {
					setStatus(value);
					setCheckError(null);
				}
				notifyModelCatalogChanged();
			}
		} catch {
			if (!controller.signal.aborted && mounted.current) {
				setStatus(null);
				setCheckError("Could not check Codex configuration. Check the CLI installation and try again.");
			}
		} finally {
			if (!controller.signal.aborted && mounted.current) setBusy(false);
		}
	}, [enabled]);
	useEffect(() => {
		if (enabled) void refresh();
		else { request.current?.abort(); requestKind.current = null; setStatus(null); setBusy(false); setCheckError(null); }
		return () => {
			if (requestKind.current !== "POST") request.current?.abort();
		};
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
				<span role="status" className="text-xs text-muted-foreground">{busy || status?.checking ? "Checking…" : codexCliStatusLabel(status)}</span>
				<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" disabled={busy || status?.checking === true} onClick={() => void refresh(true)} data-testid="codex-cli-check-again">Check again</Button>
			</div>
			{checkError && <p role="alert" className="text-xs text-error">{checkError}</p>}
			{status?.state === "available" && <div className="space-y-1 text-xs text-muted-foreground">
				<p role="status">{status.providerConnectivity === "verified" ? "Provider connectivity verified during this session" : "Provider connectivity has not been verified yet"}</p>
				{status.lastRequestError && <p role="alert" className="text-error">{status.lastRequestError}</p>}
			</div>}
			<p className="text-xs leading-relaxed text-muted-foreground" data-testid="codex-cli-tool-boundary-warning">Codex native tools may be used during learning turns without LearnHarness tool authorization, so available tools are not limited to LearnHarness tools. Each turn uses a temporary working directory with a read-only sandbox and network access disabled; user-configured MCP servers are disabled.</p>
			<p className="text-xs leading-relaxed text-muted-foreground">Configure and enable your Codex provider in CC Switch, then use the same Windows user and <code className="font-mono">CODEX_HOME</code> for CC Switch, Codex CLI, and LearnHarness. Enable Codex CLI here; the first status read checks its configuration without sending an inference request. Use <strong className="font-medium">Check again</strong> after switching providers. Recognition confirms a usable model catalog, while connectivity is verified only by a real learning request. See the Codex CLI setup guide for details.</p>
			<p className="text-xs leading-relaxed text-muted-foreground">A failed check clears the active Codex catalog and keeps your saved selections. A saved model missing from the catalog appears as Unavailable and cannot start requests. Successfully run Check again, then manually select an active model to resume; LearnHarness never picks a replacement for you.</p>
		</>}
	</div>;
}

import { inspectCodexInstallation } from "../agent/codex-cli/installation.ts";
import { getCodexBinary } from "../agent/codex-cli/binary.ts";
import { openCodexAppServer } from "../agent/codex-cli/app-server.ts";
import { setCodexModels } from "../agent/codex-cli/provider.ts";
import { initAuthEnv } from "./keys.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";
import { codexCliEnabled } from "./codex-cli-config.ts";
export async function refreshCodexModels(): Promise<void> {
 if (!codexCliEnabled()) { setCodexModels([]); return; }
 initAuthEnv(); const status = await inspectCodexInstallation(); const binary = getCodexBinary();
 if (status.state !== "meets-minimum" || !binary) { setCodexModels([]); return; }
 let app;
 try { app = await openCodexAppServer({ binary }); if (!await app.isSignedIn()) { setCodexModels([]); return; } setCodexModels(await app.listModels()); }
 catch { setCodexModels([]); }
 finally { await app?.close(); }
}
export async function codexCliInstallationResponse(request: Request): Promise<Response> {
 const origin = subscriptionRequestOrigin(request); const supplied = request.headers.get("origin");
 const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
 if (request.method !== "GET" || !origin || request.headers.get("x-learnharness-codex-cli") !== "1" || request.headers.get("sec-fetch-site") === "cross-site" || (supplied !== null && supplied !== origin)) return Response.json({ error: "Codex CLI checks require a same-origin LearnHarness request." }, { status: 403, headers });
 if (!codexCliEnabled()) return Response.json({ error: "Codex CLI is disabled." }, { status: 403, headers });
 initAuthEnv(); const status = await inspectCodexInstallation();
 if (status.state !== "meets-minimum") return Response.json({ ...status, signedIn: null }, { headers });
 const binary = getCodexBinary(); let app;
 try { if (!binary) throw new Error("Codex CLI was not found"); app = await openCodexAppServer({ binary }); return Response.json({ ...status, signedIn: await app.isSignedIn() }, { headers }); }
 catch (error) { return Response.json({ ...status, signedIn: null, error: error instanceof Error ? error.message : "Codex CLI check failed" }, { headers }); }
 finally { await app?.close(); }
}

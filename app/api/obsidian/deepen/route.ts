import { ModelsNotConfiguredError, ProviderKeyMissingError, type ObsidianDeepenScope } from "@/src/core";
import {
	ObsidianDeepenRequestError,
	preflightObsidianDeepening,
	runObsidianDeepening,
} from "@/src/server";

function parseScope(raw: unknown): ObsidianDeepenScope | null {
	if (raw === undefined || raw === null || raw === "") return "all";
	if (raw === "all" || raw === "folder" || raw === "chat") return raw;
	return null;
}

export async function GET(request: Request) {
	try {
		const url = new URL(request.url);
		const scope = parseScope(url.searchParams.get("scope"));
		if (!scope) {
			return Response.json(
				{ ok: false, code: "invalid_scope", error: "无效的深化范围参数（仅支持 all、folder、chat）。" },
				{ status: 400 },
			);
		}
		const targetId = url.searchParams.get("targetId")?.trim() || undefined;
		const redeepenRaw = url.searchParams.get("redeepen")?.trim().toLowerCase();
		const redeepen = redeepenRaw === "true" || redeepenRaw === "1";

		const preflight = preflightObsidianDeepening({ scope, targetId, redeepen });
		return Response.json(preflight);
	} catch (err) {
		if (err instanceof ObsidianDeepenRequestError) {
			return Response.json({ ok: false, code: err.code, error: err.message }, { status: err.status });
		}
		const message = err instanceof Error ? err.message : "预检原子笔记深化范围失败。";
		return Response.json({ ok: false, error: message }, { status: 500 });
	}
}

export async function POST(request: Request) {
	let body: {
		scope?: unknown;
		targetId?: unknown;
		redeepen?: unknown;
	} = {};
	try {
		const text = await request.text();
		if (text.trim()) {
			body = JSON.parse(text) as typeof body;
		}
	} catch {
		return Response.json(
			{ ok: false, code: "invalid_json", error: "请求体不是有效的 JSON。" },
			{ status: 400 },
		);
	}

	const scope = parseScope(body.scope);
	if (!scope) {
		return Response.json(
			{ ok: false, code: "invalid_scope", error: "无效的深化范围参数（仅支持 all、folder、chat）。" },
			{ status: 400 },
		);
	}
	const targetId = typeof body.targetId === "string" && body.targetId.trim() ? body.targetId.trim() : undefined;
	const redeepen = body.redeepen === true;

	try {
		const report = await runObsidianDeepening({
			scope,
			targetId,
			redeepen,
			signal: request.signal,
		});
		return Response.json(report);
	} catch (err) {
		if (err instanceof ModelsNotConfiguredError) {
			return Response.json(err.envelope, { status: 503 });
		}
		if (err instanceof ProviderKeyMissingError) {
			return Response.json(err.envelope, { status: 503 });
		}
		if (err instanceof ObsidianDeepenRequestError) {
			return Response.json({ ok: false, code: err.code, error: err.message }, { status: err.status });
		}
		const message = err instanceof Error ? err.message : "原子笔记 AI 深化失败。";
		return Response.json({ ok: false, error: message }, { status: 500 });
	}
}

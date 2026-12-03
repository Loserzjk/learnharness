import { NextResponse } from "next/server";
import { normalizeDemoKits } from "@/src/core";
import { resolveOfflineKitBundles } from "@/src/server";

export async function GET(request: Request) {
	const url = new URL(request.url);
	const raw = url.searchParams.get("kits") ?? "";
	const requested = raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	const kits = normalizeDemoKits(requested);
	const bundles = resolveOfflineKitBundles(kits);
	return NextResponse.json(
		{ bundles },
		{
			headers: {
				"Cache-Control": "private, max-age=3600",
			},
		},
	);
}

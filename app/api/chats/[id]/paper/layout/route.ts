import { getPaperLayoutUpgradeResponse, upgradePaperLayoutResponse } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
    const { id } = await params;
    return getPaperLayoutUpgradeResponse(id);
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
    const raw = await req.text();
    if (raw.trim()) {
        try {
            const body = JSON.parse(raw);
            if (!body || Array.isArray(body) || typeof body !== "object" || Object.keys(body).length) {
                return Response.json({ error: "Upgrade target is determined by the current session; no parameters are accepted" }, { status: 400 });
            }
        } catch { return Response.json({ error: "Invalid JSON body" }, { status: 400 }); }
    }
    const { id } = await params;
    return upgradePaperLayoutResponse(id);
}

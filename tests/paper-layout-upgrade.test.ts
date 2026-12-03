import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, it } from "node:test";
const root = await fs.mkdtemp(path.join(os.tmpdir(), "lh-layout-upgrade-"));
process.env.LH_DATA_DIR = root;
const { prepareMineruDocument, mineruRunnerOverride } = await import("../src/agent/subagents/mineru.ts");
const { setFileAccessPolicy } = await import("../src/agent/tools/file-access.ts");
const { resolvePaperCreation } = await import("../src/server/paper.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { getPaperDocumentResponse } = await import("../src/server/paper-figures.ts");
const { upgradePaperLayoutResponse, getPaperLayoutUpgradeResponse } = await import("../src/server/paper-layout-upgrade.ts");
setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
afterEach(() => { delete mineruRunnerOverride.current; });
after(() => fs.rm(root, { recursive: true, force: true }));
const text = "First paragraph.\n\nSecond paragraph.";
const layout = { version: 1, pages: [{ page: 1, width: 600, height: 800 }], blocks: [
    { page: 1, blockIndex: 0, blockType: "paragraph", bbox: [.1, .1, .4, .2], markdown: "First paragraph." },
    { page: 1, blockIndex: 1, blockType: "paragraph", bbox: [.1, .3, .4, .4], markdown: "Second paragraph." },
] };
async function fixture(name: string) {
    const source = path.join(root, `${name}.pdf`);
    await fs.writeFile(source, `%PDF synthetic ${name}`);
    const prepared = await prepareMineruDocument(source, { enabled: true }, { executor: async request => {
        await fs.mkdir(request.stagingDir, { recursive: true });
        await fs.writeFile(path.join(request.stagingDir, "markdown.md"), text);
        await fs.writeFile(path.join(request.stagingDir, "pages.json"), JSON.stringify({ pages: [{ page: 1, markdown: text, images: [] }] }));
        return { ok: true, tier: request.tier, backend: "local", pageCount: 1, imageFiles: [] };
    } });
    assert.ok(prepared.ok);
    const resolution = await resolvePaperCreation({ cacheKey: prepared.cacheKey });
    assert.ok(resolution.ok);
    const chat = chatStore.createChat(name, "paper", { ...resolution.paper, translations: { p2: "saved translation" } });
    return { chat, prepared };
}
it("upgrades only the ready session's bound archive from cache without parsing or replacing historical paragraphs", async () => {
    const { chat, prepared } = await fixture("cache");
    let calls = 0;
    mineruRunnerOverride.current = async request => {
        assert.equal(request.mode, "materialize-layout");
        assert.equal(request.autoStartServer, false);
        assert.equal(request.sha256, prepared.cacheKey.split("_")[0]);
        calls++;
        await fs.writeFile(path.join(request.stagingDir, "blocks.json"), JSON.stringify(layout));
        return { ok: true, tier: request.tier, backend: "doclib", pageCount: 1, imageFiles: [], layoutAvailable: true };
    };
    const result = await upgradePaperLayoutResponse(chat.id);
    assert.equal(result.status, 200);
    assert.equal((await result.json()).status, "ready");
    assert.equal(calls, 1);
    const document = await (await getPaperDocumentResponse(chat.id)).json();
    assert.equal(document.hasLayoutIndex, true);
    assert.deepEqual(document.paragraphs.map((p: { id: string; text: string }) => [p.id, p.text]), [["p1", "First paragraph."], ["p2", "Second paragraph."]]);
    assert.equal(document.translations.p2, "saved translation");
    assert.equal((await (await getPaperLayoutUpgradeResponse(chat.id)).json()).status, "ready");
});

it("cache misses reparse the archived original after snapshotting every shared session and retain fresh paper state", async () => {
    const { chat, prepared } = await fixture("reparse");
    const shared = chatStore.createChat("Shared", "paper", { ...chat.paper!, activeSectionId: "overview" });
    const { settingsStore } = await import("../src/store/settings.ts");
    settingsStore.writeSettings({ version: 1, agent: { mineru: { enabled: true, tier: "flash" } } });
    let parses = 0;
    mineruRunnerOverride.current = async request => {
        if (request.mode === "materialize-layout") return { ok: true, tier: request.tier, backend: "doclib", pageCount: 1, imageFiles: [], layoutAvailable: false };
        parses++;
        assert.equal(request.tier, "standard", "Archive tier wins over current settings");
        assert.equal(await fs.readFile(request.sourcePath, "utf8"), "%PDF synthetic reparse");
        for (const id of [chat.id, shared.id]) {
            assert.deepEqual(chatStore.getChat(id)!.paper!.artifacts!.paragraphSnapshot, [{ page: 1, markdown: "First paragraph." }, { page: 1, markdown: "Second paragraph." }]);
        }
        const latest = chatStore.getChat(shared.id)!.paper!;
        chatStore.savePaperState(shared.id, { ...latest, translations: { ...latest.translations, p1: "new translation during parse" } });
        await fs.mkdir(request.stagingDir, { recursive: true });
        await fs.writeFile(path.join(request.stagingDir, "markdown.md"), "Reparsed combined paragraph");
        await fs.writeFile(path.join(request.stagingDir, "pages.json"), JSON.stringify({ pages: [{ page: 1, markdown: "Reparsed combined paragraph", images: [] }] }));
        await fs.writeFile(path.join(request.stagingDir, "blocks.json"), JSON.stringify(layout));
        return { ok: true, tier: request.tier, backend: "local", pageCount: 1, imageFiles: [] };
    };
    const response = await upgradePaperLayoutResponse(chat.id);
    assert.equal(response.status, 200);
    let status = await response.json();
    for (let n = 0; n < 100 && status.status === "running"; n++) {
        await new Promise(resolve => setTimeout(resolve, 20));
        status = await (await getPaperLayoutUpgradeResponse(chat.id)).json();
    }
    assert.equal(status.status, "ready", JSON.stringify(status));
    assert.equal(parses, 1);
    for (const id of [chat.id, shared.id]) {
        const doc = await (await getPaperDocumentResponse(id)).json();
        assert.deepEqual(doc.paragraphs.map((p: { id: string; text: string }) => [p.id, p.text]), [["p1", "First paragraph."], ["p2", "Second paragraph."]]);
        assert.equal(doc.translations.p2, "saved translation");
        assert.ok(doc.paragraphs[1].regions?.length);
        assert.equal(chatStore.getChat(id)!.paper!.status, "ready");
    }
    assert.equal(chatStore.getChat(shared.id)!.paper!.translations!.p1, "new translation during parse");
    assert.equal(chatStore.getChat(shared.id)!.paper!.activeSectionId, "overview");
    assert.equal(prepared.cacheKey, chatStore.getChat(chat.id)!.paper!.artifacts!.cacheKey);
});

it("preserves paragraphs for sessions created or bound during reparse and resolutions bound after publication", async () => {
    const { chat, prepared } = await fixture("late-bindings");
    const { replacePaperSource, retryPaperPreparse, syncPaperSessionState } = await import("../src/server/paper.ts");
    const { settingsStore } = await import("../src/store/settings.ts");
    settingsStore.writeSettings({ version: 1, agent: { mineru: { enabled: true } } });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const parsing = new Promise<void>(resolve => { entered = resolve; });
    mineruRunnerOverride.current = async request => {
        if (request.mode) return { ok: true, tier: request.tier, backend: "doclib", pageCount: 1, imageFiles: [], layoutAvailable: false };
        entered();
        await gate;
        await fs.mkdir(request.stagingDir, { recursive: true });
        const combined = "First paragraph. Second paragraph.";
        await fs.writeFile(path.join(request.stagingDir, "markdown.md"), combined);
        await fs.writeFile(path.join(request.stagingDir, "pages.json"), JSON.stringify({ pages: [{ page: 1, markdown: combined, images: [] }] }));
        await fs.writeFile(path.join(request.stagingDir, "blocks.json"), JSON.stringify({ ...layout, blocks: [{ ...layout.blocks[0], markdown: combined }] }));
        return { ok: true, tier: request.tier, backend: "local", pageCount: 1, imageFiles: [] };
    };
    let status = await (await upgradePaperLayoutResponse(chat.id)).json();
    await parsing;
    const ids: string[] = [];
    try {
        const lateResolution = await resolvePaperCreation({ cacheKey: prepared.cacheKey });
        assert.ok(lateResolution.ok);
        const late = chatStore.createChat("During parse", "paper", lateResolution.paper);
        ids.push(late.id);
        const delayedResolution = await resolvePaperCreation({ cacheKey: prepared.cacheKey });
        assert.ok(delayedResolution.ok);
        const rawPdfResolution = await resolvePaperCreation({ sourcePath: path.join(root, "late-bindings.pdf") });
        assert.ok(rawPdfResolution.ok);
        const replacement = chatStore.createChat("Rebound", "paper", chat.paper);
        assert.ok((await replacePaperSource(replacement.id, { cacheKey: prepared.cacheKey })).ok);
        ids.push(replacement.id);
        const pending = chatStore.createChat("Retry binding", "paper", {
            source: { kind: "mineru-cache", cacheKey: prepared.cacheKey }, status: "error",
        });
        assert.ok((await retryPaperPreparse(pending.id)).ok);
        ids.push(pending.id);
        for (const id of ids) {
            chatStore.mergePaperTranslations(id, { p2: "translation saved during reparse" });
            assert.ok(chatStore.saveSectionMessages);
            chatStore.saveSectionMessages(id, "overview", []);
            const before = await (await getPaperDocumentResponse(id)).json();
            assert.deepEqual(before.paragraphs.map((p: { id: string; text: string }) => [p.id, p.text]), [["p1", "First paragraph."], ["p2", "Second paragraph."]]);
        }
        release();
        for (let n = 0; n < 100 && status.status === "running"; n++) {
            await new Promise(resolve => setTimeout(resolve, 20));
            status = await (await getPaperLayoutUpgradeResponse(chat.id)).json();
        }
        assert.equal(status.status, "ready", JSON.stringify(status));
        const parsed = chatStore.createChat("Awaiting parse", "paper", rawPdfResolution.paper);
        await syncPaperSessionState(parsed.id);
        const parsedDoc = await (await getPaperDocumentResponse(parsed.id)).json();
        assert.deepEqual(parsedDoc.paragraphs.map((p: { text: string }) => p.text), ["First paragraph. Second paragraph."]);
        assert.deepEqual(chatStore.getChat(parsed.id)!.paper!.artifacts!.paragraphSnapshot, [{ page: 1, markdown: "First paragraph. Second paragraph." }]);
        const delayed = chatStore.createChat("After publication", "paper", delayedResolution.paper);
        ids.push(delayed.id);
        for (const id of ids) {
            const response = await getPaperDocumentResponse(id);
            const after = await response.json();
            assert.equal(response.status, 200, JSON.stringify({ chat: chatStore.getChat(id), after }));
            assert.deepEqual(after.paragraphs.map((p: { id: string; text: string }) => [p.id, p.text]), [["p1", "First paragraph."], ["p2", "Second paragraph."]]);
            if (id !== delayed.id) {
                assert.equal(after.translations.p2, "translation saved during reparse");
                assert.ok(chatStore.getChat(id)!.paper!.sections?.overview);
            }
        }
        const fresh = await resolvePaperCreation({ cacheKey: prepared.cacheKey });
        assert.ok(fresh.ok);
        const newest = chatStore.createChat("New layout", "paper", fresh.paper);
        const document = await (await getPaperDocumentResponse(newest.id)).json();
        assert.deepEqual(document.paragraphs.map((p: { id: string; text: string }) => [p.id, p.text]), [["p1", "First paragraph. Second paragraph."]]);
    } finally { release(); }
});

it("rechecks original integrity after asynchronous cache materialization", async () => {
    const { chat, prepared } = await fixture("integrity-race");
    mineruRunnerOverride.current = async request => {
        await fs.writeFile(request.sourcePath, "%PDF changed during upgrade");
        await fs.writeFile(path.join(request.stagingDir, "blocks.json"), JSON.stringify(layout));
        return { ok: true, tier: request.tier, backend: "doclib", pageCount: 1, imageFiles: [], layoutAvailable: true };
    };
    const result = await upgradePaperLayoutResponse(chat.id);
    assert.equal(result.status, 409);
    assert.match((await result.json()).error, /hash/);
    assert.equal(chatStore.getChat(chat.id)!.paper!.artifacts!.cacheKey, prepared.cacheKey);
});

it("refuses unready, external, tampered and redirected archives before invoking MinerU", async () => {
    const { chat, prepared } = await fixture("guards");
    let calls = 0;
    mineruRunnerOverride.current = async () => { calls++; throw new Error("must not invoke parser"); };
    assert.equal((await upgradePaperLayoutResponse("missing")).status, 404);
    const notReady = chatStore.createChat("Preparing", "paper", { ...chat.paper!, status: "parsing" });
    assert.equal((await upgradePaperLayoutResponse(notReady.id)).status, 409);
    const externalDir = path.join(root, "external");
    await fs.mkdir(externalDir);
    await fs.copyFile(prepared.markdownPath, path.join(externalDir, "external.md"));
    const external = chatStore.createChat("External", "paper", { ...chat.paper!, artifacts: { ...chat.paper!.artifacts!, markdownPath: path.join(externalDir, "external.md") } });
    assert.equal((await upgradePaperLayoutResponse(external.id)).status, 403);
    const externalDoc = await (await getPaperDocumentResponse(external.id)).json();
    assert.equal(externalDoc.canUpgradeLayoutIndex, false);
    const { resolveMineruArchiveArtifacts } = await import("../src/agent/subagents/mineru.ts");
    const archive = (await resolveMineruArchiveArtifacts(prepared.cacheKey))!;
    const original = await fs.readFile(archive.originalPath!);
    await fs.writeFile(archive.originalPath!, "tampered");
    assert.equal((await upgradePaperLayoutResponse(chat.id)).status, 409);
    await fs.writeFile(archive.originalPath!, original);
    const movedArchive = path.join(externalDir, "moved-archive");
    await fs.rename(archive.cacheDir, movedArchive);
    await fs.symlink(movedArchive, archive.cacheDir, "junction");
    assert.equal((await upgradePaperLayoutResponse(chat.id)).status, 403);
    assert.equal(calls, 0);
});
it("rejects request-supplied upgrade targets and rechecks changed session bindings after cache awaits", async () => {
    const { chat } = await fixture("binding-race");
    const { POST } = await import("../app/api/chats/[id]/paper/layout/route.ts");
    assert.equal((await POST(new Request("http://localhost/api", { method: "POST", body: JSON.stringify({ cacheKey: "other" }) }), { params: Promise.resolve({ id: chat.id }) })).status, 400);
    mineruRunnerOverride.current = async request => {
        chatStore.savePaperState(chat.id, { ...chat.paper!, source: { kind: "mineru-md", sourcePath: "/changed.md" } });
        return { ok: true, tier: request.tier, backend: "doclib", pageCount: 1, imageFiles: [], layoutAvailable: false };
    };
    assert.equal((await upgradePaperLayoutResponse(chat.id)).status, 409);
    assert.equal(chatStore.getChat(chat.id)!.paper!.source.sourcePath, "/changed.md");
});

it("shares one in-flight cache upgrade across bound sessions", async () => {
    const { chat } = await fixture("single-flight");
    const other = chatStore.createChat("Other", "paper", chat.paper);
    let calls = 0;
    let unblock!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    mineruRunnerOverride.current = async request => {
        calls++;
        await gate;
        await fs.writeFile(path.join(request.stagingDir, "blocks.json"), JSON.stringify(layout));
        return { ok: true, tier: request.tier, backend: "doclib", pageCount: 1, imageFiles: [], layoutAvailable: true };
    };
    const first = upgradePaperLayoutResponse(chat.id);
    const second = upgradePaperLayoutResponse(other.id);
    await new Promise(resolve => setTimeout(resolve, 50));
    unblock();
    const responses = await Promise.all([first, second]);
    assert.deepEqual(responses.map(response => response.status), [200, 200]);
    assert.equal(calls, 1);
});
it("reports reparse failure while keeping the original paper, translations and snapshot readable", async () => {
    const { chat } = await fixture("parse-failure");
    mineruRunnerOverride.current = async request => request.mode === "materialize-layout"
        ? { ok: true, tier: request.tier, backend: "doclib", pageCount: 1, imageFiles: [], layoutAvailable: false }
        : { ok: false, code: "failed", error: "Synthetic parser failure" };
    const started = await (await upgradePaperLayoutResponse(chat.id)).json();
    assert.equal(started.status, "running");
    let status = started;
    for (let n = 0; n < 100 && status.status === "running"; n++) {
        await new Promise(resolve => setTimeout(resolve, 20));
        status = await (await getPaperLayoutUpgradeResponse(chat.id)).json();
    }
    assert.equal(status.status, "error");
    assert.match(status.error, /Synthetic parser failure/);
    const document = await (await getPaperDocumentResponse(chat.id)).json();
    assert.equal(document.paragraphs.length, 2);
    assert.equal(document.translations.p2, "saved translation");
    assert.equal(chatStore.getChat(chat.id)!.paper!.status, "ready");
});

it("enforces the current file-access policy for managed local archives", async () => {
    const { chat } = await fixture("policy");
    const { settingsStore } = await import("../src/store/settings.ts");
    const { fileAccessPolicy } = await import("../src/server/file-access.ts");
    settingsStore.writeSettings({ version: 1, agent: { fileAccess: { restricted: true, folders: [] } } });
    setFileAccessPolicy(fileAccessPolicy);
    let calls = 0;
    mineruRunnerOverride.current = async () => { calls++; throw new Error("forbidden"); };
    try {
        assert.equal((await upgradePaperLayoutResponse(chat.id)).status, 403);
        assert.equal(calls, 0);
    } finally {
        settingsStore.writeSettings({ version: 1, agent: { mineru: { enabled: true } } });
        setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
    }
});

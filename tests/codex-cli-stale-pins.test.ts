import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { CodexAppModel } from "../src/agent/codex-cli/app-server.ts";

const directory = mkdtempSync(join(tmpdir(), "lh-codex-stale-pins-"));
process.env.LH_DATA_DIR = directory;
const { chatStore } = await import("../src/store/chats.ts");
const { writeSettings } = await import("../src/store/settings.ts");
const { setCodexModels } = await import("../src/agent/codex-cli/provider.ts");
const { createCodexCliStatusSession } = await import("../src/server/codex-cli.ts");
const { handleChatInput } = await import("../src/server/chat-handler.ts");
const { sideChats } = await import("../src/server/side-chat.ts");
const { isTurnRunning } = await import("../src/server/turn-liveness.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const oldPin = { provider: "codex-cli", id: "old-provider-model" };
const activeModel: CodexAppModel = { id: "new-provider-model", name: "New provider model", reasoningEfforts: ["medium"], defaultReasoningEffort: "medium", inputModalities: ["text"] };
afterEach(() => setCodexModels([]));
after(() => rmSync(directory, { recursive: true, force: true }));

test("learning and automatic follow-up refuse a stale session pin without replacing it or persisting input", async () => {
  writeSettings({ version: 1, codexCli: { enabled: true }, models: { strong: { model: { provider: "codex-cli", id: activeModel.id } } } });
  setCodexModels([activeModel]);
  const chat = chatStore.createChat("stale provider pin");
  chatStore.saveSettings(chat.id, { model: oldPin });
  for (const input of [{ type: "text" as const, text: "Teach me" }, { type: "steers" as const, steers: [] }]) {
    const response = await handleChatInput(chat.id, input, () => { throw new Error("must not construct an agent"); });
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /Codex model is unavailable.*Check again/);
    assert.equal(isTurnRunning(chat.id), false);
    assert.deepEqual(chatStore.getChat(chat.id)?.settings?.model, oldPin);
    assert.deepEqual(chatStore.getChat(chat.id)?.messages, []);
  }
});

test("side-chat refuses the stale saved model before creating a thread", async () => {
  writeSettings({ version: 1, codexCli: { enabled: true }, models: { strong: { model: oldPin } } });
  setCodexModels([activeModel]);
  const chat = chatStore.createChat("stale side pin");
  const response = await sideChats.ask(chat.id, { anchor: { messageId: "unused", partId: "unused-t0", blockIndex: 0, blockText: "Unused" }, text: "Why?", quotes: [] });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Codex model is unavailable.*Check again/);
  assert.deepEqual(chatStore.getChat(chat.id)?.sideChats, undefined);
});

test("a successful refresh never replaces a missing saved model; manual selection of an active model resumes learning", async () => {
  writeSettings({ version: 1, codexCli: { enabled: true }, models: { strong: { model: oldPin } } });
  const chat = chatStore.createChat("manual provider recovery");
  chatStore.saveSettings(chat.id, { model: oldPin });
  await createCodexCliStatusSession(setCodexModels).checkAgain(true, async () => ({ status: { state: "available", version: "0.172.0", minimumVersion: "0.171.0" }, models: [activeModel] }));
  const refused = await handleChatInput(chat.id, { type: "text", text: "Still unavailable" });
  assert.equal(refused.status, 503);
  assert.deepEqual(chatStore.getChat(chat.id)?.settings?.model, oldPin);

  chatStore.saveSettings(chat.id, { model: { provider: "codex-cli", id: activeModel.id } });
  const faux = createFauxCore({});
  faux.setResponses([() => fauxAssistantMessage("Recovered")]);
  const response = await handleChatInput(chat.id, { type: "text", text: "Teach me" }, (options) => createTeacherAgent(undefined, { ...options, engine: { model: faux.getModel(), streamFn: faux.streamSimple } }));
  assert.equal(response.status, 200);
  const run = runningTurn(chat.id);
  if (run) await new Response(run.subscribe()).text();
  assert.equal(chatStore.getChat(chat.id)?.settings?.model?.id, activeModel.id);
  assert.ok(chatStore.getChat(chat.id)?.messages.length);
});

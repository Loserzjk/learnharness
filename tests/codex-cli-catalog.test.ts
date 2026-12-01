import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, normalizeContext } from "@earendil-works/pi-ai";

const dataDir = mkdtempSync(join(tmpdir(), "lh-codex-model-catalog-"));
process.env.LH_DATA_DIR = dataDir;
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { SETTINGS_FILE } = await import("../config.ts");
const { modelCatalog, validateModelsSettings, refreshModelCatalogConnections } = await import("../src/server/model-catalog.ts");
const { piEngineForSpec, piModels } = await import("../src/agent/models.ts");
const { codexModelAvailable, codexModelUnavailableError, createCodexCliProvider, setCodexModels } = await import("../src/agent/codex-cli/provider.ts");
const { createCodexCliStatusSession, refreshCodexModels } = await import("../src/server/codex-cli.ts");
import type { CodexAppModel } from "../src/agent/codex-cli/app-server.ts";
const { CODEX_CLI_PROVIDER } = await import("../src/core/contracts/codex-cli.ts");
const originalSettings = readSettings();
const textModel: CodexAppModel = { id: "text-reasoner", name: "Text Reasoner", reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high", inputModalities: ["text"] };
const imageModel: CodexAppModel = { id: "vision-reasoner", name: "Vision Reasoner", reasoningEfforts: ["medium"], defaultReasoningEffort: "medium", inputModalities: ["text", "image"] };
const unreportedModel: CodexAppModel = { id: "metadata-sparse", name: "Metadata Sparse", reasoningEfforts: [], defaultReasoningEffort: null, inputModalities: [] };
function setEnabled(enabled: boolean) { writeSettings({ ...(readSettings() ?? { version: 1 }), codexCli: { enabled } }); }
function loadModels() { setEnabled(true); setCodexModels([textModel, imageModel, unreportedModel]); }
afterEach(() => setCodexModels([]));
after(() => {
  setCodexModels([]);
  if (originalSettings) writeSettings(originalSettings);
  else rmSync(SETTINGS_FILE, { force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

test("the verified Codex catalog retains names, reported modalities, and supported reasoning levels", () => {
  loadModels();
  const codex = modelCatalog().models.filter((entry) => entry.provider === CODEX_CLI_PROVIDER);
  assert.deepEqual(codex.map((entry) => entry.id), ["metadata-sparse", "text-reasoner", "vision-reasoner"]);
  const text = codex.find((entry) => entry.id === "text-reasoner")!;
  assert.equal(text.name, "Text Reasoner");
  assert.deepEqual(text.supportedLevels, ["off", "low", "high"]);
  assert.deepEqual(text.input, ["text"]);
  assert.equal(text.defaultThinkingLevel, "high");
  const vision = codex.find((entry) => entry.id === "vision-reasoner")!;
  assert.deepEqual(vision.input, ["text", "image"]);
  assert.deepEqual(vision.supportedLevels, ["off", "medium"]);
  assert.equal(vision.defaultThinkingLevel, "medium");
  const sparse = codex.find((entry) => entry.id === "metadata-sparse")!;
  assert.deepEqual(sparse.input, []);
  assert.deepEqual(sparse.supportedLevels, ["off"]);
  assert.equal(sparse.defaultThinkingLevel, undefined);
});

test("Codex models resolve in compatible slots and the reported default drives an unset runtime level", () => {
  loadModels();
  assert.deepEqual(validateModelsSettings({
    strong: { model: { provider: CODEX_CLI_PROVIDER, id: "text-reasoner" } },
    cheap: { model: { provider: CODEX_CLI_PROVIDER, id: "metadata-sparse" } },
    vision: { model: { provider: CODEX_CLI_PROVIDER, id: "vision-reasoner" } },
  }), { ok: true });
  assert.equal(validateModelsSettings({ vision: { model: { provider: CODEX_CLI_PROVIDER, id: "text-reasoner" } } }).ok, false);
  const engine = piEngineForSpec({ provider: CODEX_CLI_PROVIDER, id: "text-reasoner" });
  assert.equal(engine.level, "high");
});

test("the Codex catalog stays unavailable when disabled or when no models were verified", () => {
  loadModels();
  assert.equal(modelCatalog().providers.find((provider) => provider.id === CODEX_CLI_PROVIDER)?.keyPresent, true);
  setCodexModels([]);
  assert.equal(modelCatalog().providers.find((provider) => provider.id === CODEX_CLI_PROVIDER)?.keyPresent, false);
  assert.equal(modelCatalog().models.some((entry) => entry.provider === CODEX_CLI_PROVIDER), false);
  assert.equal(validateModelsSettings({ strong: { model: { provider: CODEX_CLI_PROVIDER, id: "text-reasoner" } } }).ok, false);
  loadModels();
  setEnabled(false);
  assert.equal(modelCatalog().providers.find((provider) => provider.id === CODEX_CLI_PROVIDER)?.keyPresent, false);
  assert.equal(modelCatalog().models.some((entry) => entry.provider === CODEX_CLI_PROVIDER), false);
});

test("an unavailable Codex refresh clears previously discovered models", async () => {
  loadModels();
  await refreshCodexModels(async () => ({
    status: { state: "available", version: "0.171.0", minimumVersion: "0.171.0", protocolVersion: "codex-app-server/0.172.0" },
    models: [textModel],
  }));
  assert.deepEqual(modelCatalog().models.filter((entry) => entry.provider === CODEX_CLI_PROVIDER).map((entry) => entry.id), ["text-reasoner"]);

  await refreshCodexModels(async () => ({
    status: { state: "protocol-incompatible", version: "0.171.0", minimumVersion: "0.171.0", message: "fixture failure" },
    models: [],
  }));
  assert.equal(modelCatalog().models.some((entry) => entry.provider === CODEX_CLI_PROVIDER), false);
  assert.equal(modelCatalog().providers.find((provider) => provider.id === CODEX_CLI_PROVIDER)?.keyPresent, false);
});

test("the ordinary picker refresh stays independent of Codex runtime compatibility checks", async () => {
  const refreshed: string[] = [];
  await refreshModelCatalogConnections({
    chatGPT: async () => { refreshed.push("chatgpt"); },
    subscriptions: async () => { refreshed.push("subscriptions"); },
  });
  assert.deepEqual(refreshed.sort(), ["chatgpt", "subscriptions"]);
});

test("a saved Codex model is admitted only while its exact id remains active", () => {
  loadModels();
  assert.equal(codexModelAvailable(CODEX_CLI_PROVIDER, "text-reasoner"), true);
  setCodexModels([imageModel]);
  assert.equal(codexModelAvailable(CODEX_CLI_PROVIDER, "text-reasoner"), false);
  assert.equal(codexModelAvailable("openai", "text-reasoner"), true);
});

test("the shared Codex stale-model error follows the active catalog without gating other providers", () => {
  loadModels();
  assert.equal(codexModelUnavailableError(CODEX_CLI_PROVIDER, "text-reasoner"), undefined);
  const error = codexModelUnavailableError(CODEX_CLI_PROVIDER, "missing-model");
  assert.equal(error?.message, "The selected Codex model is unavailable. Run Check again and select an available model.");
  assert.equal(codexModelUnavailableError("openai", "missing-model"), undefined);
});

test("Check again admits the still-active saved model in its new cycle, then a failed check clears only the catalog", async () => {
  loadModels();
  const pin = { provider: CODEX_CLI_PROVIDER, id: "text-reasoner" };
  writeSettings({ ...(readSettings() ?? { version: 1 }), models: { strong: { model: pin } } });
  const session = createCodexCliStatusSession(setCodexModels);
  let finishProbe!: (result: { status: { state: "protocol-incompatible"; version: string; minimumVersion: string; message: string }; models: CodexAppModel[] }) => void;
  const checking = session.checkAgain(true, () => new Promise((resolve) => { finishProbe = resolve; }));

  const request = session.beginRequest();
  assert.equal(request.cycle, session.verificationCycle());
  assert.equal(codexModelAvailable(pin.provider, pin.id), true, "the prior active catalog remains usable while Check again runs");

  finishProbe({ status: { state: "protocol-incompatible", version: "0.172.0", minimumVersion: "0.171.0", message: "fixture failure" }, models: [] });
  await checking;
  assert.equal(codexModelAvailable(pin.provider, pin.id), false, "the failed check invalidates the active catalog");
  assert.deepEqual(readSettings()?.models?.strong?.model, pin, "the saved selection remains available for explicit recovery");
});

test("a thrown refresh clears the active catalog without changing saved pins", async () => {
  loadModels();
  const pin = { provider: CODEX_CLI_PROVIDER, id: "text-reasoner" };
  writeSettings({ ...(readSettings() ?? { version: 1 }), models: { strong: { model: pin } } });
  await assert.rejects(refreshCodexModels(async () => { throw new Error("fixture refresh failure"); }), /fixture refresh failure/);
  assert.equal(codexModelAvailable(pin.provider, pin.id), false);
  assert.deepEqual(readSettings()?.models?.strong?.model, pin);
});

test("an already-created engine refuses a newly started operation after its Codex model is removed", async () => {
  loadModels();
  const collection = piModels();
  const original = collection.getProvider(CODEX_CLI_PROVIDER)!;
  const faux = createFauxCore({});
  let dispatches = 0;
  faux.setResponses([() => fauxAssistantMessage("Must not dispatch")]);
  collection.setProvider(createCodexCliProvider((_model, context, options) => {
    dispatches++;
    return faux.streamSimple(faux.getModel(), context, options);
  }));
  try {
    const engine = piEngineForSpec({ provider: CODEX_CLI_PROVIDER, id: textModel.id });
    setCodexModels([imageModel]);
    const result = await engine.streamFn(engine.model, normalizeContext({ messages: [] }), {}).result();
    assert.equal(dispatches, 0, `stream should not reach the provider; got ${result.stopReason}: ${result.errorMessage ?? ""}`);
    assert.equal(result.stopReason, "error");
    assert.match(result.errorMessage ?? "", /Codex model is unavailable.*Check again/);
  } finally { collection.setProvider(original); }
});

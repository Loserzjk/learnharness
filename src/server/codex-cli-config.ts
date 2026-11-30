import { settingsStore } from "../store/settings.ts";
import { getCodexModels } from "../agent/codex-cli/provider.ts";
export function codexCliEnabled(): boolean { return settingsStore.readSettings()?.codexCli?.enabled === true; }
export function codexCliAvailable(): boolean { return codexCliEnabled() && getCodexModels().length > 0; }

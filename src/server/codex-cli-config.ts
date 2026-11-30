import { settingsStore } from "../store/settings.ts";
export function codexCliEnabled(): boolean { return settingsStore.readSettings()?.codexCli?.enabled === true; }
// Fail closed until App Server can isolate user MCP configuration and instructions.
export function codexCliAvailable(): boolean { return false; }

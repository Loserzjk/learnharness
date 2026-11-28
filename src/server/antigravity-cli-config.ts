import { getAntigravityBinary } from "../agent/antigravity-cli/binary.ts";
import { settingsStore } from "../store/settings.ts";

/** Fresh admission state, not a process-wide cache. */
export function antigravityCliEnabled(): boolean {
	return settingsStore.readSettings()?.antigravityCli?.enabled === true;
}

/** Installation/opt-in availability only, never authenticated readiness. */
export function antigravityCliAvailable(): boolean {
	return antigravityCliEnabled() && getAntigravityBinary() !== null;
}

/**
 * Lightweight server barrel for page/layout boot reads (theme and settings)
 * that must not pull the full agent/provider/document module graph into initial
 * route compilation.
 */
export { readSettings as readSettingsRecord } from "../store/settings.ts";
export { readThemeBoot, type ThemeBoot } from "./theme-boot.ts";

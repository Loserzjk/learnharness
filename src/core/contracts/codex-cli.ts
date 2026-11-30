export const CODEX_CLI_PROVIDER = "codex-cli";
export type CodexInstallationState = "not-found" | "meets-minimum" | "update-required" | "version-unchecked";
export interface CodexInstallationStatus { state: CodexInstallationState; version: string | null; minimumVersion: string; }

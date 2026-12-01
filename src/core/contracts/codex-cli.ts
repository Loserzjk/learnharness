export const CODEX_CLI_PROVIDER = "codex-cli";
export type CodexInstallationState = "disabled" | "not-found" | "version-unchecked" | "update-required" | "meets-minimum" | "protocol-incompatible" | "not-signed-in" | "available";
export interface CodexInstallationStatus {
	state: CodexInstallationState;
	version: string | null;
	minimumVersion: string;
	protocolVersion?: string;
	message?: string;
}

export type CodexProviderConnectivity = "unverified" | "verified";
export type CodexCliRuntimeStatus = CodexInstallationStatus & {
	providerConnectivity: CodexProviderConnectivity;
	lastRequestError: string | null;
	checking: boolean;
};

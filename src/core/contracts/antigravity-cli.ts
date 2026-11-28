export const ANTIGRAVITY_CLI_PROVIDER = "antigravity-cli";

/** Installation check only. Never an authentication, quota, or billing verdict. */
export interface AntigravityCliStatus {
	state: "not-found" | "available" | "version-unchecked";
	version: string | null;
}

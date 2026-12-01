# ADR 0001: Use Codex App Server for Custom Provider Integration

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

LearnHarness already runs Codex CLI through its app-server protocol. Users may configure Codex CLI to use a third-party Codex-compatible provider through CC Switch. CC Switch owns provider selection and credentials, while LearnHarness needs to discover the active Codex configuration without depending on CC Switch's private storage format.

A protocol-compatible app-server and a successful model catalog check prove that the Codex configuration is usable by LearnHarness, but they do not prove that a real inference request can reach the selected provider. An official Codex account is also not required for a custom provider when the app-server can expose the configured model catalog.

## Decision

1. Treat the Codex CLI app-server as the only integration boundary. LearnHarness does not read CC Switch's private database or private file format.
2. Accept any Codex custom provider that follows the Codex CLI custom-provider protocol, with CC Switch as the primary documented setup path.
3. Make **Check again** a non-inference check. It verifies the local CLI, app-server compatibility, complete `model/list` metadata, and LearnHarness runtime capabilities, but it does not send a test generation request.
4. Use the complete app-server model catalog as the authority. LearnHarness does not synthesize missing model capabilities from a configured default model.
5. Treat `account/read` as informational rather than as an availability gate. A null account, an unsupported method, or an account-read failure does not block a custom provider when the protocol and model catalog checks pass.
6. Do not require an official Codex account when the app-server protocol and model catalog are usable.
7. Expose two separate runtime states: Codex configuration recognition and Codex provider connectivity verification. A successful learning request marks connectivity verified as soon as the first valid provider response arrives.
8. Scope connectivity verification to the active Codex provider rather than to an individual model. A successful request through one model verifies that the current provider completed a real request; model-specific access or quota failures remain request-level errors.
9. Any real LearnHarness request using the current Codex provider can establish connectivity, including main learning turns, side chats, automatic follow-ups, and background calls.
10. Keep the last successful verification visible when a later learning request fails, while showing that request's failure separately. Verification is held in memory and resets after a LearnHarness restart.
11. Keep the verification state in the LearnHarness server session. A browser reload or settings-page remount reads the current state without starting a new probe.
12. Run the first configuration and model-catalog check automatically when the user enables Codex CLI. Later page loads only read the server state; a provider switch is refreshed manually with **Check again**.
13. Treat every **Check again** as the start of a new verification cycle and clear the previous connectivity verification before probing. Do not attempt to identify the exact CC Switch provider from private data or infer it from model IDs.
14. After a CC Switch provider change, the user manually clicks **Check again**. When the refreshed catalog no longer contains the selected model, keep the old selection visible as unavailable and require manual reselection.
15. If a learning request is started before a manual refresh, do not refresh the catalog automatically. Continue when the selected model remains usable; otherwise ask the user to run **Check again**.
16. The first valid provider event counts as connectivity evidence even when it is a text delta, reasoning delta, or tool call and the request later fails or is cancelled.
17. Disabling Codex CLI clears the current session's recognition state, connectivity verification, and active catalog while preserving saved model selections. Re-enabling starts a fresh automatic check.
18. Use explicit English settings labels: `Codex configuration recognized — models are available`, `Provider connectivity has not been verified yet`, and `Provider connectivity verified during this session`. A later request failure is shown separately without erasing the successful verification label.
19. Resolve the Codex configuration directory only through the LearnHarness process environment and Codex CLI defaults. Do not add a CC Switch-specific directory setting or inspect CC Switch private files; users with a custom directory set the same `CODEX_HOME` before starting LearnHarness.
20. Document the CC Switch setup as a version-stable conceptual workflow rather than depending on exact UI button names. The guide covers provider/API-key/model setup, the shared Windows user and `CODEX_HOME`, LearnHarness enablement, the first automatic check, and manual refresh after provider switches.
21. Expose the installation state and connectivity state independently: keep `state: "available"` for recognized Codex configuration and add `providerConnectivity: "unverified" | "verified"` plus `lastRequestError: string | null` for the session-level provider status.
22. Clear `lastRequestError` when a new provider request starts. A request that receives valid events or completes leaves it null; a later failure replaces it with the new cleaned error while preserving a prior verified connectivity state.
23. Store only a sanitized, actionable request error in `lastRequestError`. Never expose raw URLs, request bodies, credential fragments, or complete CLI diagnostics in the settings status.
24. If a refresh fails or returns no complete catalog, preserve the saved Codex model selection as `Unavailable`, clear the active catalog, and block new requests until a successful refresh and manual model selection. Never substitute another model or send a request with the stale selection.
25. A running Codex request is not interrupted by **Check again**. The refresh starts a new verification cycle; events from the older request cannot verify the new cycle.
26. If the LearnHarness server restarts while Codex CLI remains enabled, the first settings read automatically performs a new configuration and model-catalog check. Connectivity starts as unverified; a browser reload without a server restart only reads existing server state.
27. A user cancellation with no prior valid provider event records a sanitized `Request cancelled` error. It does not clear an earlier verified connectivity state; without earlier verification, the state remains unverified.
28. A new Codex request may start while **Check again** is running if its selected model remains in the active catalog. It belongs to the new verification cycle and can establish connectivity; a failed refresh still invalidates the active catalog afterward.
29. When the installation state is not available, return `providerConnectivity: "unverified"`. The UI presents the installation problem first and shows connectivity labels only for `state: "available"`; the public status shape stays stable.
30. Keep an in-memory `probeRequired` marker for the first status read after a server restart. The first settings read triggers one automatic probe when the marker is present; after that probe, browser reloads only read the existing status.
31. Starting **Check again** immediately clears `lastRequestError` and resets `providerConnectivity` to `"unverified"`. A later refresh failure reports the new configuration error separately.

## Consequences

- CC Switch changes take effect through the normal Codex CLI configuration path without a LearnHarness-specific connector.
- The settings page must distinguish Codex configuration recognition from provider connectivity verification.
- The model catalog remains conservative and avoids guessing capabilities.
- A user must manually refresh after switching providers, and the settings page cannot promise that a provider is currently reachable until a LearnHarness request returns a valid response.
- Tests must cover custom-provider account handling, the non-inference check, runtime verification transitions, restart reset, and stale model selections.

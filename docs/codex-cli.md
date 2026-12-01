# Codex CLI

LearnHarness can use an externally installed **Codex CLI app-server** as a model provider. Codex CLI owns authentication, account selection, routing, quota, model access, and billing. LearnHarness does not ask for or copy a LearnHarness API key into Codex.

## Set up

1. Install Codex CLI on the machine running the LearnHarness server. The server process must be able to discover a directly runnable executable; on Windows this means a native `codex.exe`, not only a shell shim.
2. In CC Switch or another Codex configuration tool, configure and enable a Codex-compatible provider, including its model and API key when required. Codex CLI owns the provider credentials and routing; LearnHarness does not copy them or inspect CC Switch's private files.
3. Run CC Switch, Codex CLI, and LearnHarness as the same Windows user. If you use a non-default Codex configuration directory, set the same `CODEX_HOME` for CC Switch, Codex CLI, and LearnHarness before starting them so all three processes observe the same active configuration. Otherwise Codex CLI's default home is used. Global configuration and global `AGENTS.md` files remain available to the provider.
4. Enable **Settings → Providers → External CLI → Codex CLI**, then choose **Check again**. LearnHarness checks executable discovery, the app-server handshake, complete model metadata, cancellation, disabled MCP servers, and the required sandbox. The check does not send a model request and does not require an official Codex account.
5. Select only models reported by the active app-server. Reasoning efforts and image input come from that model's metadata; LearnHarness does not infer them from the model name or configured defaults.

The request itself runs from a fresh temporary working directory. Project-local instructions and state are rejected. Each request uses a new ephemeral Codex thread and rebuilds context from the LearnHarness transcript. LearnHarness registers the current turn's dynamic tools, but **Codex native tools may also be used without LearnHarness tool authorization**. Tool access is therefore not limited to LearnHarness-declared tools. User-configured MCP servers remain disabled. Each thread must report the required read-only sandbox with network access disabled before its turn starts.

## Compatibility and fail-closed behavior

The protocol check is authoritative. A numeric `--version` result is retained for status display, but a version string alone does not prove compatibility. The provider requires the app-server `initialize`/`initialized` handshake, model metadata, ephemeral `thread/start`, dynamic tools, cancellation, global-only instruction sources, disabled configured MCP servers, and a per-thread read-only sandbox with network access disabled. If any required field or capability is missing, the provider remains unavailable and its models are removed from the catalog.

LearnHarness does not verify or promise an effective Codex tool allowlist. Codex may use its own built-in tools inside the reported sandbox, and these native calls do not go through LearnHarness tool authorization; therefore a learning turn is not limited to LearnHarness-declared tools. The sandbox and disabled-MCP checks reduce the available capabilities, but do not make Codex's tool surface equivalent to the Claude Code or Antigravity CLI integrations.

## Switching providers in CC Switch

After switching the enabled Codex provider in CC Switch, return to **Settings → Providers → External CLI → Codex CLI** and run **Check again**. LearnHarness uses the active app-server's complete model catalog; opening a model picker alone does not check the new Codex configuration.

A failed refresh, incompatible protocol, or incomplete model catalog clears the active Codex catalog. Your saved session, tier, and agent model selections remain stored. A saved Codex model absent from that catalog is shown as **Unavailable** and cannot start learning, side-chat, automatic follow-up, or background requests. LearnHarness never substitutes the first reported model or the configured default.

Successfully run **Check again**, then manually select an active model for each unavailable selection you want to use. A successful refresh by itself does not replace stale pins. While a check is running, a selected model still present in the active catalog may start a request in the new verification cycle; a later failed check still clears that catalog and prevents further requests.

## Troubleshooting

| Status or symptom | What to check |
| --- | --- |
| **Not found** | Check the server process `PATH` and native executable discovery. Restart the server after changing the environment. |
| **Version could not be checked** | Run `codex --version` as the LearnHarness OS user and repair the installation. The probe is bounded and does not reveal the executable path. |
| **Protocol incompatible** | Update Codex CLI, then run **Check again**. The status distinguishes startup, timeout, protocol, and tool-isolation failures without echoing raw CLI output. |
| **Custom provider or model absent** | Confirm the provider is enabled in CC Switch or the Codex configuration tool, that the processes share the same Windows user and `CODEX_HOME`, and that the active app-server returns complete model metadata. |
| **Unavailable saved model** | Successfully run **Check again** after a provider switch or refresh failure, then manually select an active model in the session or model settings. The saved pin is preserved until you replace it. |
| **Configuration recognized but requests fail** | Check Codex CLI's provider credentials, routing, quota, network, and model permissions outside LearnHarness. |
| **Authentication, quota, network, or model-access failure during a turn** | Check Codex CLI's native account, routing, quota, network, and model permissions outside LearnHarness. |
| **Images rejected** | Choose a model whose reported input modalities explicitly include `image`. |
| **CLI billing appears in LearnHarness** | Codex billing and entitlement are CLI-owned. LearnHarness records available token usage but does not show a zero-dollar price as free inference. |

To reproduce behavior deterministically, use the fake app-server tests under `tests/codex-cli-*.test.ts`. A live Codex account, quota, and response quality are optional manual smoke-test concerns, not automated test contracts.

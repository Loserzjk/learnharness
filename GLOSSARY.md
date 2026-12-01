# LearnHarness

Terms for LearnHarness model providers and their external configuration.

## Language

**Codex custom provider**:
A non-built-in inference provider configured for Codex CLI, including a third-party model service exposed through a Codex-compatible endpoint.
_Avoid_: relay provider

**Codex provider switch**:
Changing the active provider in Codex CLI through CC Switch or another Codex configuration tool.
_Avoid_: LearnHarness provider switch

**Codex configuration recognition**:
LearnHarness has confirmed that the Codex CLI app-server protocol is usable and has received a complete model catalog. This does not mean that an inference request has succeeded.

**Codex provider connectivity verification**:
A successful LearnHarness learning request through the currently selected Codex provider. This is a stronger state than Codex configuration recognition.

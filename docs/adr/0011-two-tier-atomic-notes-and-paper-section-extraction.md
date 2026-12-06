# ADR 0011: Two-Tier Atomic Notes and Paper Section Extraction Into the Knowledge Graph

- **Status:** Accepted (extends [ADR 0006](./0006-paper-section-threads.md) graph extraction coverage)
- **Date:** 2026-12-06

## Context

LearnHarness's existing knowledge graph extracts concise objective propositions (`name`, single-sentence `statement`, `aliases`, provenance) and directed reasoning chains (`premises -> conclusion`) from teaching prose and imported notes. Two gaps blocked using that graph directly for offline Obsidian review:

1. **Compact propositions are not full standalone review notes:** A single-sentence proposition is ideal for deduplication and logical chaining, yet learners reviewing offline without the original conversation often want intuition, conditions/formulas, common pitfalls from their own mistakes, and active-recall prompts—without forcing mandatory LLM calls or token spend on every sync.
2. **Sectioned paper sessions were invisible to graph extraction:** After ADR 0006 moved **论文精读** transcripts into per-section **精读分节** threads (`paper.sections`), the graph extraction trigger and pipeline continued reading only top-level `record.messages`, leaving sectioned paper deep-reading out of the knowledge graph and therefore out of **原子笔记**.

## Decision

1. **Two-tier progressive atomic notes anchored to graph propositions:** Derive every **原子笔记** directly from a knowledge graph proposition (including propositions backed by imported note sources so reasoning chains never break).
   - **Baseline tier (zero LLM calls, always offline-capable):** Deterministically assembled from the proposition statement, aliases, incoming/outgoing reasoning chains (`前提` / `推论` wikilinks), block-anchored provenance backlinks into **全程学习记录**, associated practice problem examples, and **薄弱点** signals.
   - **Deepened tier (strictly manual on-demand AI generation, locally persisted):** Triggered explicitly by the learner (per session, per folder, or across un-deepened propositions) with upfront scope/cost visibility, never silently during ordinary sync. Deepening synthesizes structured review sections—core intuition, formulas/boundary conditions, pitfalls/counterexamples grounded in the learner's recorded gaps, and 1–2 foldable self-check prompts—and persists the result under LearnHarness data keyed by proposition ID so subsequent offline syncs reuse it at zero cost. Default model resolution follows the `cheap` slot with an independent settings override.
2. **Extend knowledge graph extraction to cover `精读分节`:** Update coverage fingerprinting, extraction triggering, and extraction batching for sectioned `kind: "paper"` records to iterate across active **精读分节** threads (`overview`, outline sections, and `synthesis`) in reading order, recording section-aware provenance so extracted propositions trace back to the exact paper section and message block while keeping legacy single-stream paper sessions and practice-session exclusion unchanged.
3. **Practice insights link into atomic notes rather than polluting the proposition ledger:** Practice sessions remain excluded from writing new objective propositions into the graph; instead, practice problem outcomes, verdicts, and mistakes link as practical examples and **薄弱点** references into related **原子笔记** and **全程学习记录**.

## Considered Options

- **Generate an independent Zettelkasten note set via LLM on every Obsidian export:** Duplicates extraction, burns tokens on every export, fails offline, and drifts out of sync with LearnHarness's own knowledge graph.
- **Zero-LLM proposition export only (no optional deepening):** Keeps exports fast and free, but leaves offline learners with bare one-sentence claims that lack intuition, caveats, and self-test cues.
- **Automatically run AI deepening in the background on every extraction:** Surprises learners with unplanned token spend and couples sync latency to model availability.
- **Keep sectioned paper sessions out of the graph and run a paper-only atomic note extractor:** Fragments cross-paper and course-to-paper concept unification that the existing identity auditor already solves.

## Consequences

- Ordinary Obsidian sync and ZIP export remain 100% deterministic, fast, and usable without network access or configured model keys.
- LearnHarness gains a durable local store for AI-deepened atomic note supplements keyed by graph proposition ID, with independent invalidation/regeneration when a proposition gains substantial new provenance.
- Paper deep-reading sessions using **精读分节** now contribute propositions and reasoning chains to both LearnHarness's built-in knowledge graph and exported Obsidian **原子笔记** / **图谱白板**, with provenance preserving section identity for deep backlinking.

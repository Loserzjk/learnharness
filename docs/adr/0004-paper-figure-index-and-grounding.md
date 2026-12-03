# ADR 0004: Vision-Grounded Paper Figure Index and Runtime Mismatch Guard

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

In **论文精读** sessions, multi-panel scientific figures (e.g., `Fig. 1a`–`1e` in two-column journal PDFs) are cropped by MinerU into separate image files ordered by column reading flow rather than logical panel order, often with panel letters clipped onto adjacent images or captions split across columns. Neither `paper_outline`/`paper_read` nor the **论文阅读区** figure catalog previously held a verified mapping from extracted image files to canonical figure/panel identifiers, and `show_image` is fire-and-forget without returning the image to the agent. Consequently, the agent guessed panel identities from Markdown order (e.g., presenting `Fig. 1b` as `Fig. 1d`), while the **精读工作台** heuristic catalog mislabeled split panels and retained stale first-seen figure bindings on **定位锚点**.

## Decision

Establish a single, vision-grounded **图表索引** shared by both the `Paper` agent and the **精读工作台**, paired with deterministic runtime enforcement:

1. **Per-page visual grounding using full-page context:** For each page containing extracted images, ground all crops on that page in one vision-model call using the rendered **归档原件** PDF page (via existing headless `pdfjs-dist` + Skia rendering), the numbered extracted crops, and the page's Markdown/captions (degrading to crops + nearby text when no original PDF exists). Prefer the configured `vision` model slot, falling back to a vision-capable conversation/`strong` model.
2. **Paper-session-scoped automatic trigger with non-blocking concurrency:** Trigger automatic calibration only when entering **论文精读** for a paper lacking a **图表索引**—never automatically during unrelated batch MinerU **预解析任务**—so bulk folder pre-parsing does not incur surprise vision token costs while newly parsed papers, legacy **解析档案**, and external MinerU directories are all covered. Opening the **精读工作台** is non-blocking with background per-page calibration (single-flight deduplicated per archive); when `paper_read` or `show_image` accesses a figure page that has not finished yet, await only that page on demand.
3. **Archive-first persistence with clean external boundaries:** Store the **图表索引** inside managed **解析档案** directories as `figures.json` so it is self-contained, shared across sessions, and cleaned up on archive deletion or re-parse. For external `.md`/directory imports without a managed archive, persist the index on the session record to avoid writing files into user folders.
4. **Honest degradation & human override:** Explicitly classify every extracted image as `verified`, `uncertain`, `unverified`, or `decorative` (plus manual overrides). Never fabricate a `Fig. X` label from Markdown order when vision is unavailable or ambiguous, and never hard-block text reading. Preserve manual user corrections during full-paper re-calibration unless explicitly reset or overridden by a single-page re-calibration.
5. **Preserve `show_image` contract with deterministic mismatch interception:** Respecting [ADR 0003](./0003-paper-workbench-and-pane-projection.md), keep `show_image` as the canonical persisted tool contract for history and Markdown export, while allowing verified figure lookup and adding paper-mode runtime guards: reject conflicting explicit figure/panel claims (returning the verified path for the claimed label so the agent immediately self-corrects), allow valid subpanel inclusion within multi-panel crops (e.g., `5e` inside `5d–f`), warn gently when a parent figure label refers to a single subpanel, and require visual inspection via `read`/`paper_render_page` before showing unverified images when the active model supports vision.
6. **Index MinerU crops without PDF re-cropping:** Ground MinerU's extracted images as-is rather than building a second PDF figure segmentation/re-cropping engine; full composite layouts remain one click away via the **图表对照台** PDF page jump and parent-figure multi-panel loading.

## Considered Options

- **Runtime-only visual verification (no persisted index):** Avoids new archive files, but re-spends vision tokens and latency on every reading turn/session and cannot populate accurate labels in the **论文阅读区** figure catalog or **精排双语视图** ahead of reading.
- **Pure layout-geometry (`bbox`) heuristics without vision models:** Zero model cost, but fails whenever panel letters are baked into bitmaps, clipped onto neighboring crops, or separated from two-column split captions.
- **Run visual calibration inside every MinerU pre-parse job:** Simplifies pipeline sequencing, but silently burns vision LLM quota when users batch-preparse non-paper folders or `Teach`/`Practice` readings.
- **Auto-crop composite figures from the PDF alongside MinerU crops:** Provides whole-figure images, but introduces a fragile layout-detection pipeline and duplicates what the existing PDF page view already solves cleanly.

## Consequences

- Managed **解析档案** directories gain an optional `figures.json` artifact alongside `pages.json` and `meta.json`; archive deletion and `Re-parse` must clear or rebuild it cleanly, and cache readers must tolerate legacy archives without it.
- The **论文阅读区** document payload, **精排双语视图** inline image rendering,「全部图表」catalog, and **定位锚点** resolution all derive from the same **图表索引** (falling back to latest `show_image` in uncalibrated sessions rather than first-seen).
- `Paper` agent prompts and tools surface verified figure IDs, verification states, and visual summaries directly, shifting figure accuracy from best-effort prompting to code-enforced validation.

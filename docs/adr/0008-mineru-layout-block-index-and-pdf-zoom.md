# ADR 0008: MinerU Layout Block Index (`版面区块索引`) and Exact PDF Region Zoom (`原件区块定位`)

- **Status:** Accepted (amends [ADR 0005](./0005-paper-workbench-layout-and-pdf-sync.md) decision 4; extends [ADR 0002](./0002-mineru-parse-archive-layout.md) archive layout)
- **Date:** 2026-12-03

## Context

[ADR 0005](./0005-paper-workbench-layout-and-pdf-sync.md) shipped paragraph-level Markdown ↔ PDF sync via runtime `pdfjs-dist` `TextLayer` fuzzy text matching against page-only `pages.json` entries. Real-world use revealed three structural limitations:

1. **Fragile non-text and multi-column correspondence:** Display equations, tables, figures, captions, cross-column paragraphs, and OCR-divergent passages degrade to page-level jumps rather than pointing to exact regions on the PDF page.
2. **Missing zoom-to-region and direct prose click affordance:** Locating a block only scrolled at the current page-width scale, leaving small two-column body text, equations, and subfigures hard to read without manual zooming; clicking prose text in **双源对照视图** did not locate the PDF (only the tiny `¶N · p. M` badge did).
3. **PDF viewer performance & TextLayer CSS gaps:** `PaperPdfReader` eagerly re-rendered every page canvas simultaneously on any scale change (making dynamic zoom sluggish on long papers), lacked `ResizeObserver` for fit-width updates, and omitted `.textLayer` CSS / `--total-scale-factor` variables.

Meanwhile, local MinerU 4.2.3 (`docvortex.middle` v2.0) already emits exact normalized `[x0, y0, x1, y1]` top-left `bbox` coordinates, block `type`, `index`, `continues_prev` continuation flags, and page dimensions for every layout block—data that `mineru-bridge.py` previously discarded after rendering Markdown.

## Decision

Extend **解析档案** with a persisted MinerU **版面区块索引** (`blocks.json`) and upgrade **论文阅读区** with exact `bbox`-first **原件区块定位**, intelligent auto-zoom, reverse coordinate hit-testing, and windowed PDF rendering:

1. **Dual-path MinerU block extraction into `blocks.json`:** Extend `mineru-bridge.py` to persist `blocks.json` alongside `pages.json` inside newly created or re-parsed **解析档案** directories, filtering decorative header/footer/page-number noise blocks while indexing all reading-flow content blocks (headings, paragraphs, equations, tables, images, captions, lists, code, footnotes, references) with normalized `[x0, y0, x1, y1]` coordinates, block types, and page dimensions:
   - **Local `MinerUParser` path:** Extract blocks directly from `result.middle_json` while rendering each block's Markdown (exact 1:1 provenance).
   - **Local `doclib` server path:** Because `doclib`'s HTTP API only implements `format="markdown"`, read the same-machine `doclib` cached `docvortex.middle` JSONs via MinerU's `load_pages_from_done_batches` to produce an identical `blocks.json` (falling back gracefully to `pages.json`-only when local `doclib` cache is unreachable).
   - **Instant legacy archive upgrade & external MinerU compatibility:** Legacy **解析档案** without `blocks.json` continue working via `TextLayer` fallback with a one-click UI upgrade action; when the matching document's `MiddleJson` still resides in local `doclib` cache, upgrading backfills `blocks.json` immediately without re-running MinerU models. External MinerU output directories containing `*_middle.json` or `*_content_list.json` are also parsed into an in-memory **版面区块索引**.
2. **Multi-box logical paragraphs with lossless legacy `pN` preservation:**
   - For newly created **论文精读** sessions backed by `blocks.json`, `loadPaperDocument` constructs `p1..pN` directly from layout blocks, grouping `continues_prev` cross-column/cross-page continuations into a single logical `pN` carrying multiple `regions[]` boxes.
   - When an existing session with historical translations, excerpts, or `[¶N]` anchors upgrades its archive with `blocks.json`, project `bbox` regions non-destructively onto the existing `p1..pN` numbering so saved translations and anchors never drift.
3. **Exact `bbox` overlay, intelligent auto-zoom, and direct interaction:**
   - In **双源对照视图**, clicking any Markdown block body (excluding links/buttons/inline figure bars, guarded by empty text selection so `Cite`/`Ask` remains intact) or `¶N · p. M` triggers **原件区块定位**. In standalone **精排双语视图**, bare body clicks stay pure reading/selection while `¶N · p. M`, a hover locate button, or `Alt+click` opens **双源对照视图** (or **归档原件** PDF on narrow screens) and executes exact locate + zoom.
   - Render crisp percentage-positioned `bbox` overlays directly over the PDF page (highlighting all constituent boxes for cross-column/cross-page blocks, clearing on blank-area click) and auto-zoom smoothly so the primary box spans ~85% of available PDF viewport width (with viewport height guard, `1.0x–2.8x` clamp, and `<15%` deadband to avoid redundant redraws), scrolling the target box to upper-center (~1/3 viewport height).
   - Add a toolbar「自动放大」toggle (default ON), prominent「恢复适合页宽」button, `ResizeObserver`-driven fit-width responsiveness, and `Ctrl+wheel` zoom. Passive dual-scroll sync never alters zoom scale.
   - Upgrade right-pane `[¶N]` and `[Fig. X]` **定位锚点** (and **图表对照台**'s「查看原版 PDF 第 N 页」) to trigger exact `bbox` highlighting and auto-zoom when PDF is visible, and upgrade PDF → Markdown reverse locating to coordinate `(x, y)` hit-testing across all indexed block types (including equations, tables, and figures).
4. **Windowed PDF rendering & `TextLayer` CSS repair:** Upgrade `PaperPdfReader` to render only visible pages plus a `±2` page buffer via `IntersectionObserver` (preserving exact page skeleton heights for stable scroll offsets), making dynamic auto-zoom instantaneous on long papers. Fix the missing `.textLayer` CSS and `--total-scale-factor` variables so text selection (`Cite`/`Ask`) and legacy `TextLayer` fallback align accurately.

## Considered Options

- **Bypass `doclib` server and force direct local `MinerUParser` on every PDF:** Simplifies `middle_json` access, but loses `doclib`'s shared server daemon, model residency, and cross-session parse cache.
- **Re-index all `p1..pN` paragraphs directly when upgrading legacy archives with `blocks.json`:** Keeps one code path, but silently shifts paragraph indices under existing `Paper` sessions, misaligning saved translations, excerpts, and `[¶N]` anchors.
- **Pop up a floating PDF crop magnifier instead of zooming the PDF pane:** Avoids changing PDF viewer scale, but fragments inspection context compared to zooming directly inside **双源对照视图** where surrounding equations and columns remain navigable.
- **Keep eager all-page PDF canvas rendering:** Zero virtualization code, but causes severe UI stutter and HiDPI canvas memory spikes whenever auto-zoom changes scale on 20+ page papers.

## Consequences

- Managed **解析档案** directories gain an optional `blocks.json` artifact alongside `pages.json`, `meta.json`, and `figures.json`; archive validation, re-parse, and deletion treat it cleanly as an optional archive companion.
- `GET /api/chats/[id]/paper/document` extends paragraph and figure payloads with optional `regions[]` (`page`, normalized `bbox`, `blockType`, `blockIndex`) and an archive layout-index capability flag (`hasLayoutIndex` / `canUpgradeLayoutIndex`).
- `PaperPdfReader` gains a `bbox` overlay layer, coordinate reverse-lookup seam, auto-zoom calculator, `IntersectionObserver` windowed rendering, and corrected `TextLayer` styling while retaining `TextLayer` fuzzy matching as an honest fallback for archives lacking `blocks.json`.

# ADR 0005: Floating Figure Stage, Side-by-Side Bilingual Layout, and Dual-Source PDF Sync

- **Status:** Accepted (amends [ADR 0003](./0003-paper-workbench-and-pane-projection.md) decisions 1, 3, and 4)
- **Date:** 2026-12-03

## Context

Real-world usage of the **精读工作台** introduced in [ADR 0003](./0003-paper-workbench-and-pane-projection.md) surfaced three persistent reading-ergonomics bottlenecks:

1. **Top-pinned figure inspection cramps both figure and text:** Pinning **图表对照台** to the top split of the **论文阅读区** compresses vertical prose height while capping figure width at the left half-pane, making wide multi-panel figures uncomfortable to inspect alongside **精读拆解**.
2. **Stacked bilingual text slows rapid cross-checking:** Interleaving English and Chinese paragraphs vertically forces constant vertical eye travel instead of direct horizontal sentence-to-sentence scanning.
3. **Mutually exclusive Markdown and PDF views break cross-verification:** Switching between **精排双语视图** and the **归档原件** PDF hides one while viewing the other, and page-only jumps do not highlight the exact paragraph being examined.

## Decision

Evolve the **精读工作台** layout and navigation model strictly within `Paper` sessions while keeping `Teach`/`Practice`, persisted tool contracts (`paper_bilingual_excerpt`, `show_image`), Markdown export, and MinerU archive disk layouts unchanged:

1. **Single floating figure stage (`图表对照台`):** Replace the top-pinned figure split inside **论文阅读区** with a single draggable, eight-edge-resizable floating window scoped to **精读工作台** (reusing the `SideThread` floating-frame pattern so it can span across the pane divider, maximize to the workbench interior, remember geometry in `localStorage`, and collapse to a toolbar button without squeezing reading height). Keep the multi-subfigure strip, pan/zoom/reset, lock toggle, inline editing, and「查看原版 PDF 第 N 页」(which jumps to single-view **归档原件** PDF and auto-collapses the floating window to prevent occlusion). On new `show_image` turns, auto-open once on first figure appearance and follow automatically when open and unlocked; when the user has manually collapsed the window, surface only a toolbar badge instead of re-popping over prose. In `< 960px` narrow mode, open the floating stage over the active tab without switching away from `精读`. Coordinate click-to-front z-order with `SideThread`, stay below global modal dialogs, and collapse on `Escape` only when focus is inside the figure window.
2. **Side-by-side bilingual layout by default (`精排双语视图`):** Change the default bilingual presentation in standalone **精排双语视图** to paragraph-aligned side-by-side columns (original left, translation right) with a toolbar toggle back to stacked interleaving and automatic temporary fallback to stacked layout when the reading pane becomes too narrow (preserving the user's preferred layout). Keep a uniform two-column skeleton for untranslated paragraphs (subtle right-column placeholder with in-place「译此段」so translation never reflows column widths), span section headings and inline figure bars across both columns, allow local horizontal scrolling for wide equations/tables, and restore centered single-column measure in `仅原文`, `仅译文`, and same-language modes.
3. **Dual-source view (`双源对照视图`) with right-pane collapse:** Add a third reader mode (`精排正文 | 双源对照 | 原版 PDF`) placing **归档原件** PDF on the left and single-column **精排双语视图** (`上下双语 / 仅译文 / 仅原文`) on the right with a resizable divider (hidden on `< 960px` narrow layouts). Raise the main split upper bound to `80%` and add a session-scoped (non-persisted) one-click toggle to collapse/expand **精读对话区** so learners can devote full workbench width to **双源对照视图** without risking a "missing chat" state on reload.
4. **Paragraph-level bidirectional Markdown ↔ PDF sync via `pdfjs` TextLayer:** Match paragraphs within their known `pages.json` page against the rendered `pdfjs-dist` `TextLayer` so paragraph-level locating and persistent soft highlighting work immediately on all existing **解析档案** without requiring re-parsing or MinerU `bbox` persistence. Fall back honestly to page-level scrolling and header highlighting for pure math/image blocks or unmatched OCR text rather than fabricating inaccurate highlights. Support clicking paragraph page markers to jump to PDF (opening **双源对照视图** on desktop, **原版 PDF** on narrow screens), clicking PDF paragraphs in **双源对照视图** (guarded by collapsed text selection so `Cite`/`Ask` stays intact) and double-clicking or using a lightweight locator affordance in single-view PDF to jump to Markdown, upgrading right-pane **定位锚点** to sync both panes in **双源对照视图** and paragraph-highlight in **原版 PDF**, and providing a toggleable (default-on) non-fighting scroll sync in **双源对照视图**.

## Considered Options

- **Keep dual docked + floating figure modes:** Adds dual layout state (`stageHeightPercent`, `stageFullPane`, vertical divider) alongside floating window state; a single collapsible floating window already covers both compact reference and full-workbench inspection cleanly.
- **Allow multiple simultaneous floating figure windows:** Helps direct multi-figure side-by-side comparison, but adds z-order/placement clutter on laptop displays; multi-subfigure strip switching plus one-click original PDF page inspection remains cleaner.
- **Persist MinerU block `bbox` coordinates in `pages.json` before shipping PDF sync:** Yields tighter math/figure bounding boxes, but forces users to re-parse all existing archives and requires extending the `doclib` server bridge; `pdfjs` TextLayer matching works immediately on existing archives and remains forward-compatible with optional `bbox` enrichment later.
- **Auto-collapse **精读对话区** whenever entering **双源对照视图**:** Guarantees maximum paper width automatically, but interrupts learners on wide monitors who want to read PDF + Markdown alongside explanations; manual one-click right-pane collapse handles both screen sizes gracefully.

## Consequences

- `PaperFigureStage` moves from an in-flow top section inside the left pane to a workbench-scoped floating surface with persisted bounds, focus-scoped `Escape` handling, and shared z-order coordination with `SideThread`.
- `PaperPdfReader` gains a deterministic text-layer paragraph locator/highlighter seam (injectable/testable without real browser Canvas/Worker) plus click/double-click paragraph reverse-lookup hooks and bidirectional scroll-sync coordination.
- `PaperWorkbench` gains three view modes (`structured` / `dual` / `pdf`), session-scoped right-pane collapse, bilingual layout preference (`side-by-side` / `stacked`) with responsive fallback, and updated `localStorage` keys.
- Existing **解析档案** require zero migration or re-parsing; pure math/image blocks without matching text spans degrade transparently to page-level cues.

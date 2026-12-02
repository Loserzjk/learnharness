# ADR 0003: Paper Workbench Split Layout and Tool-Result Projection

- **Status:** Accepted
- **Date:** 2026-12-02

## Context

`Paper` (**论文精读**) sessions originally reused the single-column vertical transcript layout shared with `Teach` and `Practice`. Each turn stacked a full `paper_bilingual_excerpt` card (1–3 dense paragraphs in a 2-column box) and full-height `show_image` cards directly above the **精读拆解** prose, while zooming an image opened a session-wide backdrop overlay (`MermaidOverlay`) that obscured the explanation underneath.

In real paper reading—especially figure-heavy scientific papers where multi-panel figures are split into separate MinerU subpanel images—this layout forced constant vertical scrolling between the source text, figures, and explanation, made simultaneous figure-and-prose comparison impossible, and gave `Paper` sessions a cramped chat-card appearance.

## Decision

Introduce a dedicated two-pane **精读工作台** scoped strictly to `Paper` sessions while keeping `Teach` and `Practice` unchanged and preserving existing transcript contracts:

1. **Split editorial workbench (`52% / 48%` default, resizable & collapsible):** When the bound **主论文** archive is ready, render the **论文阅读区** on the left and the **精读对话区** (including the bottom composer, continue control, and **理解检验** dock) on the right, each scrolling independently. Below `960px` content width, switch to a two-tab `论文 | 精读` layout. Keep **带读路线** as an on-demand drawer rather than a permanent third column.
2. **Project existing tool outputs instead of replacing tool contracts:** Retain `paper_bilingual_excerpt` and `show_image` as canonical persisted tool calls so Markdown export (`/api/chats/[id]/markdown`) stays complete and historical `Paper` sessions work without migration. In the **精读对话区**, deduplicate them into compact clickable locator bars and thumbnail reference chips; project their translations and figure snapshots into the **论文阅读区** (**精排双语视图** and **图表对照台**).
3. **Dual full-paper reader modes with clear responsibility boundaries:** Render the full continuous **主论文** in the **论文阅读区** with one-click switching between **精排双语视图** (paragraph-interleaved original + translation with `双语 / 仅原文 / 仅译文` toggle for cross-language papers, progressive translations from reading turns plus on-demand per-paragraph/section translation via the `cheap` slot persisted on the session) and the **归档原件** PDF view (`pdfjs-dist` continuous pages, zoom, text selection, page-level jump). Fine-grained paragraph highlighting and inline translations live exclusively in **精排双语视图** rather than attempting fragile PDF bounding-box overlays.
4. **In-pane pinned figure stage (`图表对照台`):** Pin active figures in a resizable, collapsible top split inside the **论文阅读区** (with pan/zoom, full-left-pane expansion, multi-subfigure switcher strip, full-paper figure catalog, and one-click jump to the corresponding original PDF page) so figures remain visible beside the right-hand explanation without modal obstruction.
5. **Explicit anchoring with non-fighting sync:** Support clickable inline **定位锚点** (`[¶12]`, `[Fig. 1d]`) in new turns plus graceful auto-matching of shown figure names in historical sessions. Auto-follow left-pane positioning on turn progression or locator click, immediately pause auto-follow when the learner scrolls or locks the left pane manually, and offer a one-click return affordance.
6. **Non-squeezing side questions & full-paper selection:** Enable text selection (`Cite` / `Ask`) across both panes, including unread paragraphs in the **论文阅读区** (resolving back to their paper paragraph anchor). Open `Ask` (`SideThread`) as a floating draggable popover by default, and dock it inside the right **精读对话区** footprint when expanded rather than squeezing a third column against the **论文阅读区**.

## Considered Options

- **Keep the single-column transcript and only polish cards / add a floating PiP image window:** Simpler structurally, but fails to solve continuous full-paper orientation alongside explanations and leaves floating windows constantly occluding either text or prose.
- **Permanent three-column workbench (Outline + Paper + Explanation):** Keeps **带读路线** visible at all times, but starves horizontal reading width on standard laptop screens and collides with `SideThread` docking.
- **Replace `paper_bilingual_excerpt` / `show_image` with new state-only tools:** Would break backward compatibility with existing `Paper` sessions and complicate full-fidelity Markdown session exports.
- **Pre-translate the entire paper on session open:** Provides instant full-paper Chinese coverage, but adds high upfront latency and token cost before the learner even begins reading.

## Consequences

- `Paper` mode requires read-only server endpoints to serve the bound session's parsed document index (`paragraphs`, `sections`, figure catalog), MinerU extracted image files, archived PDF bytes, and on-demand translation requests, all scoped strictly to the session's authorized **解析档案**.
- Session persistence for `Paper` chats gains optional on-demand paragraph translation storage (keyed by paragraph id) that merges cleanly with `paper_bilingual_excerpt` results without duplicating transcript prose.
- Citation and `SideThread` resolution must support paper-paragraph provenance in addition to transcript `messageId` provenance so citations from unread paper passages round-trip back into the **论文阅读区**.
- `Paper` agent prompts must adopt concise inline **定位锚点** conventions while continuing to call `paper_bilingual_excerpt` and `show_image` as the durable source of truth.

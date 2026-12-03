# ADR 0007: Unified Visual Engine Subsystem and On-Demand Offline Interactive Kits

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

LearnHarness originally implemented teaching visuals and interactive demos as two disconnected subagent pipelines (`visual-maker.ts` and `demo-builder.ts`) exposed only to `Teach` and `Paper` sessions:

1. **`visual` (static SVG) was slow and fragile:** Even simple flowcharts or function plots forced the `vision` model to hand-author raw `<svg>` coordinates and run multiple write → rasterize (`@resvg/resvg-js`) → visually inspect → edit loops. Its startup precheck also mistakenly required Chrome/Electron availability despite using native `resvg`, and inline `VisualCard` omitted `messageId`, preventing UI toggle persistence.
2. **`demo` (interactive HTML) was unreliable and visually unverified:** Running on the `cheap` slot by default, the builder hand-wrote raw HTML/CSS/JS boilerplate from scratch and relied on external CDN scripts that failed offline or stalled. Headless Chromium verification (`runDemo`) waited a fixed `2000ms` settle timer, checked only JS/network errors without layout/blank checks, and `DemoFrame` lacked fullscreen expansion (cramping demos inside the narrow right pane of **精读工作台**).
3. **Plugin API boundaries could not absorb them:** LearnHarness plugins cannot override built-in tool names (`visual`, `demo`) and lack access to host `resvg`, the Electron `--browser-service` sandbox, and persisted `artifact-ui` state.

## Decision

Introduce a dedicated core subsystem—**可视化引擎** (`src/visual-engine/` + `components/visual-engine/`)—that unifies generation, offline kit packaging, verification, and rendering for both **教学图解** and **交互图解** across `Teach`, `Practice`, and **论文精读** (`Paper`) sessions while preserving backward compatibility with historical transcripts:

1. **Core subsystem with preserved dual tool contracts:** Keep `visual` (**教学图解**) and `demo` (**交互图解**) as distinct agent-facing tools (preserving intent separation, historical transcripts, settings toggles, and `visual`'s learner-image / PDF-page annotation modes) while routing both through the unified **可视化引擎** and extending availability to `Practice` (subject to existing no-spoiler practice rules).
2. **Three-tier generation and verification routing:**
   - **Declarative fast path (preferred for **教学图解**, 1-call target):** Let the model emit concise structured specs compiled deterministically on the host via local layout/charting engines with millisecond schema/render validation and automatic self-heal retry only on failure. `VisualResult` retains backward-compatible `svg` alongside optional structured `spec` (ELK/coordinate plots compile to crisp vector SVG; ECharts figures retain lightweight hover tooltips with SVG/PNG export).
   - **Freehand SVG & image/PDF annotation path:** Reserve raw SVG authoring + `@resvg/resvg-js` verify-by-looking loops for freeform spatial geometry and learner-image/PDF annotation, removing the spurious Chrome/Electron precheck.
   - **Kit-backed interactive path (**交互图解**):** Provide models a curated local component shell and APIs so they author compact domain logic instead of CSS/control boilerplate. Replace the fixed `2000ms` headless wait with event-driven ready detection plus fast blank/zero-height/overflow/runtime checks; expose an optional (default-off) vision screenshot review toggle for speed-vs-fidelity control.
3. **Offline-first local kit suite with on-demand inline injection:** Bundle the initial suite locally inside the app—**ELK.js** (+ existing **Mermaid**) for auto-laid-out architecture/flow diagrams, **ECharts** + lightweight SVG/Canvas2D math/coordinate primitives for scientific charts and functions, local **KaTeX** for native math labels, and **LH Visual Kit** (unified sliders, toggles, steppers, play controls, and native LearnHarness light/dark theme palette sync). Persist only compact specs/code plus a `kits` manifest in `data/chats/*.json` (never duplicating bundled library payloads into chat history); inject only declared kits inline at `srcDoc` render time and when exporting self-contained offline `.html` files.
4. **Strict offline sandbox, delivery cadence, and ergonomics:** Keep **教学图解** synchronous/inline (fixing persisted card UI state and Markdown session export) and **交互图解** asynchronous/background with live progress cards, adding fullscreen/wide modal expansion and state reset to interactive cards. Enforce strict no-external-network CSP and headless request blocking by default so models cannot silently depend on remote CDNs.
5. **Independent role configuration and slot defaults:** Keep LearnHarness's three global slots (`strong` / `cheap` / `vision`), group `visualMaker` and `demoBuilder` under a dedicated **可视化引擎** settings section with per-role model/thinking overrides, keep `visualMaker` defaulting to `vision`, and move `demoBuilder`'s default slot from `cheap` to `strong` so interactive builds succeed cleanly on the first attempt.

## Considered Options

- **Build the visual engine as a `core-plugin`:** Cleanly isolated, but blocked by Plugin API reservations on `visual`/`demo`, lack of host `resvg`/`--browser-service` hooks, and inability to share `artifact-ui` persistence.
- **Collapse `visual` and `demo` into a single new `visualize` tool:** Simplifies the tool list to one entry, but blurs static-vs-interactive intent for agents, duplicates settings toggles, and strands legacy tool contracts.
- **Serve local kits over HTTP routes (e.g. `/api/visual-kit/*.js`) inside the iframe:** Avoids string assembly at render time, but breaks `sandbox="allow-scripts"` opaque-origin isolation or requires a separate bundler path for offline `.html` downloads and `file://` opening.
- **Always run mandatory vision-model screenshot review on every declarative chart and interactive demo:** Maximizes visual verification coverage, but reintroduces multi-turn multimodal latency that defeats the speed objective.

## Consequences

- `src/visual-engine/` becomes the single owner of declarative compilers, kit manifests/bundles, prompt contracts, and verification gates; legacy `visual-maker.ts` and `demo-builder.ts` either live inside or delegate through it.
- Persisted `VisualResult` and `DemoResult` gain optional forward-compatible fields (`spec`, `kits`, theme metadata) while historical records with raw `svg`/`html` continue rendering cleanly without migration.
- Headless demo verification rejects external `http:`/`https:` script/asset fetches by default, immediately steering the builder back to declared offline kits.
- Session Markdown export (`/api/chats/[id]/markdown`) must be extended to represent **教学图解** and **交互图解** cleanly instead of emitting generic placeholder lines.

# ADR 0002: Human-Named Self-Contained MinerU Parse Archives

- **Status:** Accepted
- **Date:** 2026-12-02

## Context

LearnHarness originally stored MinerU preprocessing outputs as opaque content-addressed directories under `data/mineru-cache/<sha256>_<tier>/` containing `markdown.md`, `pages.json`, `images/`, and `meta.json`. For local files, `meta.json` recorded only external `sourcePaths` pointers; browser uploads were parsed from a temporary directory and deleted immediately afterward.

This layout breaks down once users treat parsed papers as first-class assets they open directly in the OS file manager and rely on across long-lived **论文精读** sessions: 64-character hex folder names and `markdown.md` are unreadable in Explorer/Finder, moving or deleting an external PDF breaks `paper_render_page` visual checks and `Re-parse`, and uploaded PDFs have no preserved source PDF at all.

## Decision

Keep `mineru-cache/` as the storage root, but evolve each newly generated entry into a human-named, self-contained **解析档案** (Parse Archive) while preserving `(sha256, tier)` as the logical deduplication identity:

1. **Naming & internal layout:** Name each new archive folder, its main Markdown file, and its **归档原件** (archived original source file) after the paper's heuristically extracted title (filtering common journal/preprint header noise and sanitizing cross-platform illegal characters with a safe length cap), falling back to the original filename stem when no reliable title exists or for non-PDF inputs.
2. **Collision disambiguation:** Use the clean `<name>/` directory by default. Disambiguate only on conflict: append ` (<tier>)` for the same document parsed at another tier, or ` (<6-char sha256>)` for distinct documents sharing a name. Keep files inside the directory cleanly named `<name>.md` and `<name>.<ext>`, with `meta.json` recording the logical `sha256`, `tier`, `markdownFile`, `originalFile`, and `origin`.
3. **Self-contained original archival:** Always copy the original source file into the archive directory for both local paths and browser uploads. LearnHarness (`paper_render_page`, `pdf_reader`, `Re-parse`) prefers the **归档原件** and falls back to external `sourcePaths` only for legacy hash directories lacking one. Multiple tiers of the same source keep independent copies so deleting one archive never breaks another.
4. **Logical identity & legacy compatibility:** Retain `<sha256>_<tier>` as the logical `cacheKey` resolved via `meta.json` metadata rather than assuming `dirName === cacheKey`. Existing legacy `<sha256>_<tier>/` directories remain readable with zero migration on normal cache hits; running `Re-parse` / `Force re-parse` upgrades them into paper-named archives and removes the legacy directory, while paper sessions automatically re-resolve stale `markdownPath` values by `cacheKey`.
5. **Restricted file-access authorization:** Extend the MinerU cache authorization guard (`fs-shared.ts`) to authorize the archive's named Markdown file and **归档原件**, and allow archives explicitly marked as browser-uploaded (`origin: "upload"`) within `mineru-cache/` while keeping all sensitive-path and boundary protections enforced.

## Considered Options

- **Keep `<sha256>_<tier>/` folders and only rename `markdown.md`:** Avoids lookup indirection, but leaves the opened Explorer/Finder folder unreadable and forces users to hunt through hex directories.
- **Create a separate `mineru-archives/` root or batch-migrate existing hash directories on startup:** Either fragments storage into two roots or rewrites disk paths out from under existing chat records before they are touched.
- **Deduplicate original PDFs across tiers via hardlinks or a shared blob store:** Saves disk space when parsing the same PDF at multiple tiers, at the cost of cross-directory coupling and platform/copying edge cases when users move or share an archive folder.

## Consequences

- Disk lookup can no longer assume `path.join(cacheRoot, cacheKey)` directly; cache discovery and authorization resolve archive directories through metadata/index lookup with self-healing directory scans.
- Disk usage increases by roughly one copy of each parsed source file per archive (and per tier if the same file is parsed under multiple tiers).
- Deleting a **解析档案** also removes its **归档原件** (which may be the sole copy for browser-uploaded files), so the UI requires explicit confirmation before deletion.
- Opening an archive folder from desktop or local browser mode must validate requests against registered archive identities or bound paper sessions rather than accepting arbitrary filesystem paths.

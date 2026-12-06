# ADR 0010: Obsidian Non-Destructive Incremental Sync Protocol and Folder Ownership

- **Status:** Accepted
- **Date:** 2026-12-06

## Context

LearnHarness learners want to export their full learning records, atomic notes, and knowledge graph into a local Obsidian Vault for offline review across desktop and mobile devices. A naive one-shot Markdown dump or overwriting mirror fails two real-world constraints: learners annotate and reorganize exported notes in Obsidian while offline, and learners actively organize sessions into nested folders inside LearnHarness (renaming, nesting, and moving sessions across folders).

## Decision

1. **First-class built-in sync with Vault-primary incremental writes plus ZIP portability:** Implement **Obsidian 同步库** sync directly inside LearnHarness rather than as a read-only plugin, so the exporter has complete access to **全程学习记录** across teaching, practice, and **论文精读** (**精读分节**, side chats, plans, image snapshots, **可视化引擎** offline kits, and **解析档案**). Pair direct local Vault sync with a self-contained offline ZIP package using the exact same layout.
2. **Managed-region ownership with hash conflict protection and zero silent deletion:** Every synced Markdown file carries a stable frontmatter identity (`lh_id`), merges user-added frontmatter keys, and separates a LearnHarness-owned **托管区** from a preserved bottom user-notes zone. Before rewriting a **托管区**, sync verifies its content hash against the last synced snapshot: if the user edited inside the **托管区**, sync skips that file and reports a conflict (offering explicit keep-local or force-refresh resolution) rather than silently overwriting. Deleting a session or proposition in LearnHarness never physically deletes Vault files; sync only reports or marks archival status.
3. **LearnHarness folder-first directory tree with a unified atomic-note pool:** Mirror the user's LearnHarness nested folder hierarchy as the primary directory structure for **全程学习记录**, per-folder **主题索引**, and per-folder **图谱白板** (omitting empty folders), while placing all **原子笔记** in a single flat shared directory and attaching them to folders via YAML properties, **主题索引**, and **图谱白板**.
4. **Dual-side move intent tracking via a local sync manifest:** Persist each synced item's `lh_id`, last synced Vault path, content hash, and last synced LearnHarness folder identity in LearnHarness's local sync manifest. When LearnHarness's folder assignment or name changes since the last sync, sync relocates the mirrored directory or learning record (preserving non-managed files inside) and refreshes affected indexes and canvases. When LearnHarness's folder assignment has not changed but the user moved or renamed the note within the **Obsidian 同步库**, sync locates it by `lh_id` and updates it in place without moving it back.
5. **Regenerated visual canvases:** Auto-generated `.canvas` **图谱白板** files are rebuilt cleanly on sync from current graph layout coordinates and reasoning chains rather than attempting fragile partial JSON merges; users who want manual canvas layouts duplicate the board outside the managed canvas targets.

## Considered Options

- **Overwrite-only Vault mirror:** Simple to implement, but destroys offline annotations and forces learners to treat exported notes as read-only.
- **Full bidirectional Markdown-to-LearnHarness sync:** Adds fragile Markdown parsing, conflict resolution against immutable native chat records, and high corruption risk for little benefit over one-way sync with protected user zones.
- **Type-first parallel directory trees (`indexes/`, `records/`, `graphs/`):** Splits one study topic across three separate directory hierarchies and conflicts with how learners actively organize sessions into nested folders in LearnHarness.
- **Placing atomic notes inside their birth folder:** Causes ownership ambiguity and path churn whenever a proposition is shared across multiple courses, papers, and folders.
- **Standalone ZIP-only export:** Prevents repeatable incremental updates and breaks ongoing Obsidian annotation workflows.

## Consequences

- LearnHarness maintains a local sync manifest and per-Vault settings (Vault root path, managed subfolder name, optional PDF inclusion, optional auto-sync toggle defaulting to off, and model override for deepening).
- Once a Vault uses `lh_id` frontmatter, **托管区** delimiters, and the folder-first + unified atomic-note layout, future changes to the layout or markers require explicit backward-compatible migration.
- Cross-device offline review works cleanly over Git, iCloud, Syncthing, or Obsidian Sync because all embedded images, **教学图解**, and standalone offline **交互图解** HTML assets are materialized locally inside the Vault using zero third-party Obsidian plugins.

# ADR 0009: Independent Paper Readers with Explicit Click-to-Locate

- **Status:** Accepted (amends ADR 0005 decision 4; preserves ADR 0008 region location)
- **Date:** 2026-12-04

## Context

In the Paper dual-source view, scrolling Markdown actively moved the PDF, and
scrolling the PDF actively moved Markdown. Scroll-source ownership and cooldown
guards reduced feedback loops but still coupled ordinary reading in the two
panes. The previous regression test explicitly required this default-on behavior.

A one-page, one-paragraph component reproduction fails in both directions. The
same reproduction passes when the previous synchronization preference is false.
This identifies the bidirectional scroll listeners as the cause. The user approved
replacing automatic synchronization with independent scrolling and explicit
Markdown-to-PDF location.

## Decision

1. The Markdown and PDF panes in dual-source view scroll independently. Remove
   automatic bidirectional scroll listeners, synchronization targets, the toolbar
   toggle, and reads/writes of its old localStorage preference. Saved true values
   must not restore synchronization.
2. Markdown remains the primary reading surface. Existing paragraph body clicks
   in dual view, page badges, and explicit locator actions locate and highlight
   the corresponding PDF region or text. Ordinary standalone structured reading
   keeps its existing explicit badge, locator and Alt-click behavior.
3. Preserve selection guards, explicit citation navigation, and explicit
   PDF-to-Markdown navigation. Preserve region autozoom, manual pan/zoom, text
   matching, honest page fallback, and cancellation of pending location when the
   user manually navigates the PDF.
4. Regressions exercise the real mounted workbench and reader components, with
   document loading, PDF drawing and geometry supplied by deterministic fixtures.
   Cover both directions, legacy preferences, view remounting, explicit clicks,
   selections, and delayed scroll feedback.

## Consequences

Ordinary scrolling cannot move the opposite reader. Clicking a locator is the
explicit navigation boundary. Existing archives and session data need no
migration. Historical scroll preferences are ignored. Other Paper workbench,
Teach and Practice behavior is unchanged.

#!/usr/bin/env python3
"""LearnHarness local MinerU bridge.

Reads a JSON request from stdin (or --request <path>), runs local MinerU
(`doclib` server first with optional on-demand `mineru server start`, falling
back to direct `MinerUParser`), materializes `markdown.md`, `pages.json`, and
`images/*` into `stagingDir`, verifies image integrity, and writes a single
JSON result line to stdout.
"""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import logging
import math
import os
import re
import shutil
import sys
import time
from pathlib import Path
from typing import Any

# Save real stdout for the final JSON envelope; send any noisy third-party prints to stderr.
_REAL_STDOUT = sys.stdout
sys.stdout = sys.stderr

_DOC_IMAGE_LOCATOR_RE = re.compile(
    r"doc:[0-9a-fA-F]+/tier:(?:flash|basic|standard|advanced)/page:[^/\s)\"'>]+/block:[1-9][0-9]*(?:/char:(?:0|[1-9][0-9]*))?"
)
_LOCAL_IMAGE_REF_RE = re.compile(r"!\[[^\]]*\]\((images/[^)\s]+)\)|<img\b[^>]*\bsrc\s*=\s*[\"'](images/[^\"']+)[\"']", re.IGNORECASE)
_PAGE_MARKER_RE = re.compile(r"^<!--\s*page\s+(\d+)(?:\s+of\s+\d+)?\s*-->$")
_DOCLIB_TRANSIENT_ERRORS = {
    "service_unavailable",
    "parse_server_unavailable",
    "tier_mismatch",
    "engine_unavailable",
    "remote_timeout",
    "remote_unreachable",
    "parse_failed",
    "internal_error",
}
_MATH_CHARS = set("∫∑∏√∂∇∞≈≠≤≥±×÷∈∉⊂⊃∪∩∧∨¬∀∃∅")
# doclib's ensure_parse/list_parses does not report intermediate per-page progress within a
# single whole-document submission, so >5 page PDFs are submitted in 5-page batches to emit
# real page-level progress updates while keeping short PDFs and non-PDFs as a single batch.
_DOCLIB_BATCH_SIZE = 5


def _emit_progress(
    stage: str,
    label: str,
    *,
    percent: int | None = None,
    completed: int | None = None,
    total: int | None = None,
    unit: str | None = None,
    detail: str | None = None,
) -> None:
    payload: dict[str, Any] = {
        "type": "progress",
        "stage": stage,
        "label": label,
    }
    if percent is not None:
        payload["percent"] = max(0, min(100, int(percent)))
    if completed is not None:
        payload["completed"] = int(completed)
    if total is not None:
        payload["total"] = int(total)
    if unit is not None:
        payload["unit"] = unit
    if detail:
        payload["detail"] = detail
    _REAL_STDOUT.write(json.dumps(payload, ensure_ascii=False) + "\n")
    _REAL_STDOUT.flush()


class BridgeFailure(Exception):
    def __init__(self, code: str, message: str, *, page_count: int | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.page_count = page_count


def compute_math_density(text: str) -> float:
    if not text:
        return 0.0
    math_chars = 0
    for ch in text:
        cp = ord(ch)
        if (
            (0x2200 <= cp <= 0x22FF)
            or (0x2100 <= cp <= 0x214F)
            or (0x2190 <= cp <= 0x21FF)
            or (0x27C0 <= cp <= 0x27EF)
            or (0x2980 <= cp <= 0x29FF)
            or (0x2A00 <= cp <= 0x2AFF)
            or (0x0370 <= cp <= 0x03FF)
            or (0x1D400 <= cp <= 0x1D7FF)
            or ch in _MATH_CHARS
        ):
            math_chars += 1
    return round(math_chars / max(len(text), 1), 4)


def _extract_image_refs(markdown_text: str) -> list[str]:
    refs: list[str] = []
    seen: set[str] = set()
    for match in _LOCAL_IMAGE_REF_RE.finditer(markdown_text):
        rel = match.group(1) or match.group(2)
        if rel and rel not in seen:
            seen.add(rel)
            refs.append(rel)
    return refs


def _preflight_pdf(source_path: Path, max_pages: int | None) -> int:
    from docvortex.document.pdf import PDFDocument
    from pypdfium2 import PdfiumError
    from pypdfium2 import raw as pdfium_raw

    try:
        source_bytes = source_path.read_bytes()
    except OSError as exc:
        raise BridgeFailure("unreadable", str(exc)) from exc
    if not source_bytes:
        raise BridgeFailure("unreadable", "file is empty")
    try:
        with PDFDocument(source_bytes) as pdf_doc:
            page_count = int(pdf_doc.page_count)
    except PdfiumError as exc:
        if exc.err_code == pdfium_raw.FPDF_ERR_PASSWORD:
            raise BridgeFailure("encrypted", "PDF is password-protected.") from exc
        if exc.err_code == pdfium_raw.FPDF_ERR_FORMAT:
            raise BridgeFailure("corrupt", "Could not open this PDF.") from exc
        raise BridgeFailure("corrupt", str(exc)) from exc
    if max_pages is not None and page_count > max_pages:
        raise BridgeFailure(
            "too_long",
            f"Too long. Max {max_pages:,} pages.",
            page_count=page_count,
        )
    return page_count


def _connect_doclib(auto_start: bool) -> Any:
    from mineru.doclib.client import DoclibClient
    from mineru.errors import MineruError, ServerNotRunningError

    def _try_ping(timeout: int = 5) -> Any | None:
        client = DoclibClient(timeout=timeout)
        try:
            client.get_server_status()
            return client
        except MineruError as exc:
            client.close()
            if exc.code in {"invalid_doclib_token", "doclib_upgrade_required"}:
                raise
            if isinstance(exc, ServerNotRunningError):
                return None
            return None
        except Exception:
            client.close()
            return None

    client = _try_ping(timeout=5)
    if client is not None:
        return client
    if not auto_start:
        return None
    from mineru.cli.commands.server import _start

    _start()
    return _try_ping(timeout=15)


def _split_doclib_pages(raw_chunks: list[str], total_pages: int | None) -> dict[int, list[str]]:
    pages_parts: dict[int, list[str]] = {}
    current_page = 1
    for chunk in raw_chunks:
        lines = chunk.splitlines()
        buffer: list[str] = []
        for line in lines:
            match = _PAGE_MARKER_RE.match(line.strip())
            if match:
                if buffer:
                    pages_parts.setdefault(current_page, []).append("\n".join(buffer).strip())
                    buffer = []
                current_page = int(match.group(1))
                pages_parts.setdefault(current_page, [])
            else:
                buffer.append(line)
        if buffer:
            pages_parts.setdefault(current_page, []).append("\n".join(buffer).strip())
    if total_pages is not None and total_pages > 0:
        for p in range(1, total_pages + 1):
            pages_parts.setdefault(p, [])
    return pages_parts


def _poll_doclib_parse(client: Any, wait_ids: list[str]) -> None:
    deadline = time.monotonic() + 900.0
    pending_ids = list(wait_ids)
    while pending_ids:
        if time.monotonic() > deadline:
            raise RuntimeError("Timed out waiting for MinerU server parse task.")
        listed = client.list_parses(ids=pending_ids, limit=max(len(pending_ids), 50))
        next_pending: list[str] = []
        for info in listed.parses:
            if info.status == "failed":
                code = info.error_code or "parse_failed"
                msg = info.error_msg or f"MinerU parse failed ({code})"
                if code in {"file_encrypted", "file_corrupted", "file_type_unsupported"}:
                    mapped = "encrypted" if code == "file_encrypted" else "corrupt" if code == "file_corrupted" else "unsupported"
                    raise BridgeFailure(mapped, msg)
                raise RuntimeError(f"{code}: {msg}")
            if info.status != "done":
                next_pending.append(info.id)
        if not next_pending:
            break
        pending_ids = next_pending
        time.sleep(0.4)


def _run_via_doclib(
    source_path: Path,
    staging_dir: Path,
    *,
    effective_tier: str,
    ext: str,
    auto_start_server: bool,
    max_pages: int | None,
    preflight_page_count: int | None = None,
) -> tuple[list[dict[str, Any]], set[str]]:
    from mineru.doclib.types import ParseRequest
    from mineru.errors import MineruError

    _emit_progress(
        "connecting",
        "Connecting to MinerU server" if not auto_start_server else "Connecting to MinerU server (auto-start enabled)",
    )
    client = _connect_doclib(auto_start_server)
    if client is None:
        raise RuntimeError("MinerU local server is not running.")

    try:
        sha256_id: str | None = None
        if ext == "pdf" and preflight_page_count is not None and preflight_page_count > _DOCLIB_BATCH_SIZE:
            _emit_progress(
                "parsing",
                f"Parsing 0/{preflight_page_count} pages (0%)",
                percent=0,
                completed=0,
                total=preflight_page_count,
                unit="pages",
            )
            for batch_start in range(1, preflight_page_count + 1, _DOCLIB_BATCH_SIZE):
                batch_end = min(batch_start + _DOCLIB_BATCH_SIZE - 1, preflight_page_count)
                req = ParseRequest(
                    path=str(source_path),
                    tier=effective_tier,  # type: ignore[arg-type]
                    page_range=f"{batch_start}-{batch_end}",
                )
                parse_resp = client.ensure_parse(req)
                sha256_id = parse_resp.sha256
                _poll_doclib_parse(client, list(parse_resp.wait_parse_ids or []))
                pct = round(batch_end * 100 / preflight_page_count)
                _emit_progress(
                    "parsing",
                    f"Parsing {batch_end}/{preflight_page_count} pages ({pct}%)",
                    percent=pct,
                    completed=batch_end,
                    total=preflight_page_count,
                    unit="pages",
                )
        else:
            if preflight_page_count is not None:
                _emit_progress(
                    "parsing",
                    f"Parsing {preflight_page_count} pages",
                    percent=0,
                    completed=0,
                    total=preflight_page_count,
                    unit="pages",
                )
            else:
                _emit_progress("parsing", "Parsing document")
            req = ParseRequest(
                path=str(source_path),
                tier=effective_tier,  # type: ignore[arg-type]
                page_range="all" if ext == "pdf" else None,
            )
            parse_resp = client.ensure_parse(req)
            sha256_id = parse_resp.sha256
            _poll_doclib_parse(client, list(parse_resp.wait_parse_ids or []))
            if preflight_page_count is not None:
                _emit_progress(
                    "parsing",
                    f"Parsing {preflight_page_count}/{preflight_page_count} pages (100%)",
                    percent=100,
                    completed=preflight_page_count,
                    total=preflight_page_count,
                    unit="pages",
                )

        assert sha256_id is not None
        doc_info = client.get_doc(sha256_id)
        page_count = doc_info.page_count
        if max_pages is not None and page_count is not None and page_count > max_pages:
            raise BridgeFailure(
                "too_long",
                f"Too long. Max {max_pages:,} pages.",
                page_count=int(page_count),
            )

        paginated = page_count is not None and page_count > 1
        next_page_range: str | None = f"1-{min(page_count, 20)}" if paginated else None
        next_after: str | None = None
        visited: set[tuple[str | None, str | None]] = set()
        raw_chunks: list[str] = []

        while True:
            key = (next_page_range, next_after)
            if key in visited:
                break
            visited.add(key)
            if page_count:
                range_end = page_count
                if next_page_range and "-" in next_page_range:
                    try:
                        range_end = min(page_count, int(next_page_range.split("-", 1)[1]))
                    except ValueError:
                        range_end = page_count
                _emit_progress(
                    "fetching",
                    f"Fetching Markdown ({range_end}/{page_count} pages)",
                    percent=round(range_end * 100 / page_count),
                    completed=range_end,
                    total=page_count,
                    unit="pages",
                )
            else:
                _emit_progress("fetching", "Fetching parsed Markdown")
            content_resp = client.get_doc_content(
                sha256_id,
                tier=effective_tier,  # type: ignore[arg-type]
                page_range=next_page_range,
                after=next_after,
                limit=100_000,
                format="markdown",
                no_marker=False,
            )
            if content_resp.content:
                raw_chunks.append(content_resp.content)
            nxt = content_resp.next_request
            if nxt is None:
                break
            next_page_range = nxt.page_range
            next_after = nxt.after

        split_pages = _split_doclib_pages(raw_chunks, page_count)
        if not split_pages:
            raise RuntimeError("MinerU server returned no page content.")

        images_dir = staging_dir / "images"
        images_dir.mkdir(parents=True, exist_ok=True)
        written_images: set[str] = set()
        locator_to_rel: dict[str, str] = {}

        unique_locators: list[str] = []
        seen_locators: set[str] = set()
        joined_by_page: dict[int, str] = {}
        for page_no in sorted(split_pages):
            joined = "\n\n".join(part for part in split_pages[page_no] if part).strip()
            joined_by_page[page_no] = joined
            for m in _DOC_IMAGE_LOCATOR_RE.finditer(joined):
                loc = m.group(0)
                if loc not in seen_locators:
                    seen_locators.add(loc)
                    unique_locators.append(loc)

        def _materialize_locator(locator: str) -> str:
            if locator in locator_to_rel:
                return locator_to_rel[locator]
            asset_resp = client.read_content(locator, format="image", image_format="png")
            asset = asset_resp.asset
            if asset is None or not asset.path:
                raise RuntimeError(f"Missing image asset for locator {locator}")
            src_asset = Path(asset.path)
            if not src_asset.is_file() or src_asset.stat().st_size == 0:
                raise RuntimeError(f"Empty image asset for locator {locator}")
            page_match = re.search(r"/page:([^/]+)/block:(\d+)", locator)
            p_slug = re.sub(r"[^0-9A-Za-z_-]", "_", page_match.group(1)) if page_match else "0"
            b_slug = page_match.group(2) if page_match else str(len(locator_to_rel) + 1)
            rel_name = f"images/page_{p_slug}_block_{b_slug}.png"
            dest = staging_dir / rel_name
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src_asset, dest)
            written_images.add(rel_name)
            locator_to_rel[locator] = rel_name
            return rel_name

        total_images = len(unique_locators)
        for idx, loc in enumerate(unique_locators, start=1):
            _materialize_locator(loc)
            _emit_progress(
                "images",
                f"Extracting images {idx}/{total_images}",
                percent=round(idx * 100 / total_images),
                completed=idx,
                total=total_images,
                unit="images",
            )

        page_entries: list[dict[str, Any]] = []
        for page_no in sorted(split_pages):
            joined = joined_by_page[page_no]
            rewritten = _DOC_IMAGE_LOCATOR_RE.sub(lambda m: locator_to_rel[m.group(0)], joined)
            page_images = _extract_image_refs(rewritten)
            page_entries.append(
                {
                    "page": page_no,
                    "markdown": rewritten,
                    "textLength": len(rewritten),
                    "imageCount": len(page_images),
                    "mathDensity": compute_math_density(rewritten),
                    "images": page_images,
                }
            )
        # The HTTP protocol is Markdown-only. The optional same-machine cache provides
        # the exact MiddleJson without any extra parse or daemon protocol changes.
        try:
            cached_pages = _load_doclib_layout_pages(sha256_id, effective_tier, page_count)
            if cached_pages:
                def image_renderer_for_page(page_no: int) -> Any:
                    def render_image(block: Any) -> str:
                        locator = f"doc:{sha256_id}/tier:{effective_tier}/page:{page_no}/block:{int(block.index) + 1}"
                        return f"![]({_materialize_locator(locator)})"
                    return render_image
                indexed_pages = _render_layout_pages(cached_pages, source_path, staging_dir, ext, image_renderer_for_page=image_renderer_for_page)
                if (staging_dir / "blocks.json").is_file():
                    page_entries = indexed_pages
        except Exception as exc:
            (staging_dir / "blocks.json").unlink(missing_ok=True)
            print(f"Optional doclib layout cache unavailable: {exc}", file=sys.stderr)
        return page_entries, written_images
    except BridgeFailure:
        raise
    except MineruError as exc:
        if exc.code in {"file_encrypted", "file_corrupted", "file_type_unsupported"}:
            mapped = "encrypted" if exc.code == "file_encrypted" else "corrupt" if exc.code == "file_corrupted" else "unsupported"
            raise BridgeFailure(mapped, exc.message) from exc
        if exc.code in _DOCLIB_TRANSIENT_ERRORS or True:
            raise RuntimeError(f"{exc.code}: {exc.message}") from exc
    finally:
        client.close()


_WINDOW_PROGRESS_RE = re.compile(r"\b(?:window|chunk)\s+(\d+)\s*(?:/|of)\s*(\d+)\b", re.IGNORECASE)
_PAGE_RANGE_PROGRESS_RE = re.compile(r"\bpages?\s+\d+\s*[-–]\s*(\d+)\s*(?:/|of)\s*(\d+)\b", re.IGNORECASE)
_STAGE_KEYWORDS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\brender(?:ing)?\b", re.IGNORECASE), "Rendering"),
    (re.compile(r"\blayout\b", re.IGNORECASE), "Layout analysis"),
    (re.compile(r"\bocr\b", re.IGNORECASE), "OCR"),
    (re.compile(r"\b(?:formula|mfr|mfd)\b", re.IGNORECASE), "Formula recognition"),
    (re.compile(r"\btable\b", re.IGNORECASE), "Table recognition"),
    (re.compile(r"\bvlm\b", re.IGNORECASE), "VLM"),
]


class _StderrTee(io.TextIOBase):
    def __init__(self, target: Any, on_line: Any) -> None:
        self._target = target
        self._on_line = on_line
        self._buf = ""

    def write(self, s: str) -> int:
        written = self._target.write(s)
        self._buf += s
        while "\n" in self._buf:
            line, self._buf = self._buf.split("\n", 1)
            self._on_line(line)
        return written if isinstance(written, int) else len(s)

    def flush(self) -> None:
        self._target.flush()

    def isatty(self) -> bool:
        return bool(getattr(self._target, "isatty", lambda: False)())

    @property
    def encoding(self) -> str:
        return getattr(self._target, "encoding", "utf-8")


@contextlib.contextmanager
def _capture_local_parser_logs(preflight_page_count: int | None) -> Any:
    state: dict[str, Any] = {"percent": None, "last_key": None}

    def _handle_line(raw_line: str) -> None:
        line = raw_line.strip()
        if not line:
            return
        detail: str | None = None
        for pattern, label in _STAGE_KEYWORDS:
            if pattern.search(line):
                detail = label
                break

        win_match = _WINDOW_PROGRESS_RE.search(line)
        page_match = _PAGE_RANGE_PROGRESS_RE.search(line)
        pct: int | None = state["percent"]
        completed: int | None = None
        total: int | None = None
        unit: str | None = None

        if page_match:
            completed = int(page_match.group(1))
            total = int(page_match.group(2))
            unit = "pages"
            if total > 0:
                pct = max(0, min(100, round(completed * 100 / total)))
        elif win_match:
            win_cur = int(win_match.group(1))
            win_tot = int(win_match.group(2))
            if win_tot > 0:
                pct = max(0, min(100, round(win_cur * 100 / win_tot)))
                if preflight_page_count:
                    total = preflight_page_count
                    completed = min(preflight_page_count, round(preflight_page_count * win_cur / win_tot))
                    unit = "pages"

        if detail is None and win_match is None and page_match is None:
            return

        state["percent"] = pct
        dedup_key = (detail, pct, completed, total)
        if dedup_key == state["last_key"]:
            return
        state["last_key"] = dedup_key

        if completed is not None and total is not None and pct is not None:
            msg = f"Parsing {completed}/{total} pages ({pct}%)"
        elif pct is not None:
            msg = f"Parsing locally ({pct}%)"
        elif preflight_page_count is not None:
            msg = f"Parsing {preflight_page_count} pages locally"
        else:
            msg = "Parsing locally"

        _emit_progress(
            "parsing",
            msg,
            percent=pct,
            completed=completed,
            total=total,
            unit=unit,
            detail=detail,
        )

    class _BridgeLogHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            try:
                _handle_line(self.format(record))
            except Exception:
                pass

    orig_stderr = sys.stderr
    orig_stdout = sys.stdout
    tee = _StderrTee(orig_stderr, _handle_line)
    handler = _BridgeLogHandler()
    root_logger = logging.getLogger()
    root_logger.addHandler(handler)
    sys.stderr = tee  # type: ignore[assignment]
    if orig_stdout is orig_stderr:
        sys.stdout = tee  # type: ignore[assignment]
    try:
        yield
    finally:
        if tee._buf.strip():
            _handle_line(tee._buf)
        root_logger.removeHandler(handler)
        sys.stderr = orig_stderr
        sys.stdout = orig_stdout


_NOISE_BLOCK_TYPES = {"header", "footer", "page_number"}
_BLOCK_TYPES = {
    "doc_title": "heading", "paragraph_title": "heading", "title": "heading",
    "text": "paragraph", "ref_text": "reference", "list": "list", "index": "list",
    "equation": "equation", "interline_equation": "equation",
    "image": "image", "image_body": "image", "chart": "image", "chart_body": "image",
    "table": "table", "table_body": "table", "code": "code", "code_body": "code",
    "algorithm_body": "code", "page_footnote": "footnote",
    "image_caption": "caption", "table_caption": "caption", "chart_caption": "caption", "code_caption": "caption",
    "image_footnote": "footnote", "table_footnote": "footnote", "chart_footnote": "footnote", "code_footnote": "footnote",
}


def _load_doclib_layout_pages(sha256: str, tier: str, page_count: int | None) -> list[Any]:
    import sqlite3
    from mineru.config import get_config
    from mineru.doclib.core import load_pages_from_done_batches

    cfg = get_config().doclib
    db_path = Path(cfg.sqlite.path).expanduser().resolve()
    # mode=ro must never create an empty DB or mutate a user's doclib store.
    with sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True) as db:
        db.row_factory = sqlite3.Row
        rows = [dict(row) for row in db.execute(
            "SELECT page_range, done_at FROM parses WHERE sha256=? AND tier=? AND status='done' ORDER BY done_at DESC",
            (sha256, tier),
        )]
    if not rows or not page_count or page_count < 1:
        return []
    expected = set(range(1, page_count + 1))
    pages = load_pages_from_done_batches(str(Path(cfg.data_dir).expanduser()), sha256, tier, rows, requested_page_numbers=expected)
    # A partial or stale cache is not a precise whole-document index.
    if {int(page.page_idx) + 1 for page in pages} != expected:
        return []
    return pages


def _layout_region(block: Any, page_no: int, fallback_index: int) -> dict[str, Any] | None:
    bbox = getattr(block, "bbox", None)
    if not (isinstance(bbox, (list, tuple)) and len(bbox) == 4
            and all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) and 0 <= v <= 1 for v in bbox)
            and bbox[0] < bbox[2] and bbox[1] < bbox[3]):
        return None
    block_type = str(getattr(block, "type", ""))
    index = getattr(block, "index", None)
    return {"page": page_no, "bbox": list(bbox), "blockType": _BLOCK_TYPES.get(block_type, block_type),
            "blockIndex": index if isinstance(index, int) and index >= 0 else fallback_index}


def _render_layout_pages(pages: Any, source_path: Path, staging_dir: Path, ext: str, *, image_renderer_for_page: Any = None,
                         write_index: bool = True, index_out: list[Any] | None = None) -> list[dict[str, Any]]:
    """One export pipeline for local MiddleJson and locally cached doclib pages."""
    from docvortex.options import LatexDelimitersConfig
    from docvortex.render.markdown import render_single_block
    from docvortex.document.pdf import PDFDocument

    page_entries: list[dict[str, Any]] = []
    dimensions: list[dict[str, Any]] = []
    blocks: list[dict[str, Any]] = []
    can_index = ext == "pdf"
    pdf_doc = PDFDocument(source_path.read_bytes()) if can_index else None
    try:
        for page in pages:
            page_no = int(page.page_idx) + 1
            if pdf_doc is not None:
                try:
                    width, height = pdf_doc.page_size(int(page.page_idx))
                    if not (math.isfinite(width) and math.isfinite(height) and width > 0 and height > 0):
                        raise ValueError("Invalid visual page dimensions")
                    dimensions.append({"page": page_no, "width": width, "height": height})
                except (AttributeError, ValueError, IndexError):
                    can_index = False
            parts: list[str] = []
            image_renderer = image_renderer_for_page(page_no) if image_renderer_for_page is not None else None
            for fallback_index, block in enumerate(page.blocks):
                if str(getattr(block, "type", "")) in _NOISE_BLOCK_TYPES:
                    continue
                kwargs = {"delimiters": LatexDelimitersConfig(), "asset_base_url": ""}
                if image_renderer is not None:
                    kwargs["image_renderer"] = image_renderer
                rendered = render_single_block(block, **kwargs)
                if not rendered or not rendered.strip():
                    continue
                rendered = rendered.strip()
                parts.append(rendered)
                region = _layout_region(block, page_no, fallback_index)
                if region is None:
                    can_index = False
                    continue
                region["markdown"] = rendered
                if getattr(block, "continues_prev", False):
                    region["continuesPrev"] = True
                images = _extract_image_refs(rendered)
                if images:
                    region["images"] = images
                children: list[dict[str, Any]] = []
                pending = list(getattr(block, "content", []) or []) if isinstance(getattr(block, "content", None), list) else []
                while pending:
                    child = pending.pop(0)
                    child_region = _layout_region(child, page_no, region["blockIndex"])
                    if child_region is not None:
                        children.append(child_region)
                    if isinstance(getattr(child, "content", None), list):
                        pending.extend(child.content)
                if children:
                    region["children"] = children
                blocks.append(region)
            page_md = "\n\n".join(parts).strip()
            images = _extract_image_refs(page_md)
            page_entries.append({"page": page_no, "markdown": page_md, "textLength": len(page_md),
                                 "imageCount": len(images), "mathDensity": compute_math_density(page_md), "images": images})
    finally:
        if pdf_doc is not None:
            pdf_doc.close()
    if can_index and blocks and len(dimensions) == len(page_entries):
        index = {"version": 1, "pages": dimensions, "blocks": blocks}
        if index_out is not None:
            index_out.append(index)
        if write_index:
            (staging_dir / "blocks.json").write_text(json.dumps(index, ensure_ascii=False, indent=2), encoding="utf-8")
    return page_entries


def _cache_layout_request(req: dict[str, Any]) -> dict[str, Any]:
    """Read-only probe / layout-only publication. Never connects to or starts a parser."""
    import hashlib
    import tempfile

    result = {"ok": True, "backend": "doclib", "tier": req.get("tier", "standard"),
              "pageCount": 0, "imageFiles": [], "layoutAvailable": False}
    try:
        source = Path(req["sourcePath"])
        root = Path(req["stagingDir"]).resolve()
        sha256 = req.get("sha256", "")
        if source.suffix.lower() != ".pdf" or hashlib.sha256(source.read_bytes()).hexdigest() != sha256:
            return result
        pages = _load_doclib_layout_pages(sha256, req["tier"], req.get("expectedPageCount"))
        if not pages:
            return result
        from docvortex.document.pdf import PDFDocument
        with PDFDocument(source.read_bytes()) as pdf:
            if pdf.page_count != req.get("expectedPageCount"):
                return result
        existing = json.loads((root / "pages.json").read_text(encoding="utf-8"))
        images_by_page = {p["page"]: list(p.get("images", _extract_image_refs(p.get("markdown", "")))) for p in existing["pages"]}

        def image_renderer_for_page(page_no: int) -> Any:
            remaining = list(images_by_page.get(page_no, []))
            by_index: dict[int, str] = {}

            def render_image(block: Any) -> str:
                block_index = int(block.index)
                if block_index in by_index:
                    return f"![]({by_index[block_index]})"
                named = f"images/page_{page_no}_block_{block_index + 1}.png"
                rel = named if named in remaining else remaining[0] if remaining else None
                if not rel:
                    raise ValueError("Cached layout image cannot be linked to the archive")
                asset = (root / rel).resolve()
                asset.relative_to(root)
                if not asset.is_file() or asset.stat().st_size == 0:
                    raise ValueError("Archived image unavailable")
                remaining.remove(rel)
                by_index[block_index] = rel
                return f"![]({rel})"
            return render_image

        indexes: list[Any] = []
        _render_layout_pages(pages, source, root, "pdf", image_renderer_for_page=image_renderer_for_page,
                             write_index=False, index_out=indexes)
        if not indexes:
            return result
        if req["mode"] == "materialize-layout":
            # Atomic companion-only publication leaves Markdown, pages and original intact.
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=root, prefix=".blocks-", suffix=".tmp", delete=False) as stream:
                temporary = Path(stream.name)
                json.dump(indexes[0], stream, ensure_ascii=False, indent=2)
            try:
                os.replace(temporary, root / "blocks.json")
            finally:
                temporary.unlink(missing_ok=True)
        result.update(layoutAvailable=True, pageCount=len(pages))
    except Exception as exc:
        print(f"Optional cached layout unavailable: {exc}", file=sys.stderr)
    return result


def _run_via_local_parser(
    source_path: Path,
    staging_dir: Path,
    *,
    effective_tier: str,
    ext: str,
    page_range: str | None,
    preflight_page_count: int | None = None,
) -> tuple[list[dict[str, Any]], set[str]]:
    from docvortex.assets import parse_image_data_uri_strict
    from docvortex.document.pdf import PDFDocument
    from docvortex.export import materialize_middle, validate_materialized_assets
    from docvortex.schema import ChartBodyBlock, ImageBodyBlock
    from mineru.errors import InvalidRequestError
    from mineru.filetypes import HTML_EXTENSIONS, IMAGE_EXTENSIONS
    from mineru.parser.mineru_parser import MinerUParser

    _emit_progress(
        "parsing",
        f"Parsing {preflight_page_count} pages locally" if preflight_page_count is not None else "Parsing locally",
        total=preflight_page_count,
        unit="pages" if preflight_page_count is not None else None,
    )

    try:
        parser = MinerUParser(tier=effective_tier)  # type: ignore[arg-type]
        with _capture_local_parser_logs(preflight_page_count):
            result = parser.parse(source_path, page_range=page_range or "")
    except InvalidRequestError as exc:
        if exc.code == "file_encrypted":
            raise BridgeFailure("encrypted", exc.message) from exc
        if exc.code == "file_corrupted":
            raise BridgeFailure("corrupt", exc.message) from exc
        if exc.code == "file_type_unsupported":
            raise BridgeFailure("unsupported", exc.message) from exc
        raise BridgeFailure("failed", exc.message) from exc

    pdf_doc: PDFDocument | None = None
    try:
        if ext == "pdf":
            pdf_doc = PDFDocument(source_path.read_bytes())
        elif ext in IMAGE_EXTENSIONS:
            pdf_doc = PDFDocument.from_image(source_path.read_bytes())

        def _image_resolver(block: Any, page_idx: int) -> tuple[bytes, str] | None:
            b64 = getattr(block, "image_base64", None)
            if isinstance(b64, str) and b64:
                return parse_image_data_uri_strict(b64)
            if pdf_doc is None:
                return None
            # Render cropped PDF figure/chart blocks, or fallback visual blocks lacking structured content.
            has_text_content = isinstance(getattr(block, "content", None), str) and bool(block.content.strip())
            if not isinstance(block, (ImageBodyBlock, ChartBodyBlock)) and has_text_content:
                return None
            bbox = getattr(block, "bbox", None)
            if (
                isinstance(bbox, (tuple, list))
                and len(bbox) == 4
                and all(isinstance(v, (int, float)) and math.isfinite(v) for v in bbox)
                and bbox[0] < bbox[2]
                and bbox[1] < bbox[3]
            ):
                artifact = pdf_doc.render_image(page_idx, bbox=tuple(bbox), image_format="png")
                return artifact.data, artifact.extension
            return None

        html_root = source_path.parent.resolve()
        def _asset_resolver(rel_path: str) -> bytes:
            candidate = (html_root / rel_path).resolve()
            candidate.relative_to(html_root)
            return candidate.read_bytes()

        middle_json, assets = materialize_middle(
            result.middle_json,
            image_resolver=_image_resolver if pdf_doc is not None else None,
            asset_resolver=_asset_resolver if ext in HTML_EXTENSIONS else None,
        )
        validate_materialized_assets(middle_json, assets)
    finally:
        if pdf_doc is not None:
            pdf_doc.close()

    written_images: set[str] = set()
    staging_root = staging_dir.resolve()
    sorted_assets = sorted(assets.items())
    total_assets = len(sorted_assets)
    for idx, (rel_path, payload) in enumerate(sorted_assets, start=1):
        target = (staging_root / rel_path).resolve()
        target.relative_to(staging_root)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(payload)
        written_images.add(rel_path)
        _emit_progress(
            "images",
            f"Extracting images {idx}/{total_assets}",
            percent=round(idx * 100 / total_assets),
            completed=idx,
            total=total_assets,
            unit="images",
        )

    page_entries = _render_layout_pages(middle_json.pages, source_path, staging_dir, ext)
    return page_entries, written_images


def _verify_and_write_outputs(
    staging_dir: Path,
    page_entries: list[dict[str, Any]],
    written_images: set[str],
) -> tuple[int, list[str]]:
    staging_root = staging_dir.resolve()
    for entry in page_entries:
        for rel in entry["images"]:
            candidate = (staging_root / rel).resolve()
            candidate.relative_to(staging_root)
            if not candidate.is_file() or candidate.stat().st_size == 0:
                raise BridgeFailure("incomplete_assets", f"Missing or empty extracted image: {rel}")

    markdown_sections = [
        f"--- Page {entry['page']} ---\n\n{entry['markdown']}".rstrip()
        for entry in page_entries
    ]
    markdown_text = "\n\n".join(markdown_sections).strip()
    if markdown_text:
        markdown_text += "\n"

    for rel in _extract_image_refs(markdown_text):
        candidate = (staging_root / rel).resolve()
        candidate.relative_to(staging_root)
        if not candidate.is_file() or candidate.stat().st_size == 0:
            raise BridgeFailure("incomplete_assets", f"Missing or empty Markdown image reference: {rel}")

    page_count = len(page_entries)
    (staging_dir / "markdown.md").write_text(markdown_text, encoding="utf-8")
    (staging_dir / "pages.json").write_text(
        json.dumps({"pageCount": page_count, "pages": page_entries}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return page_count, sorted(written_images)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", help="Optional path to JSON request file")
    args = parser.parse_args()

    try:
        raw_req = Path(args.request).read_text(encoding="utf-8") if args.request else sys.stdin.read()
        req = json.loads(raw_req)
    except Exception as exc:
        _REAL_STDOUT.write(json.dumps({"ok": False, "code": "invalid_request", "error": str(exc)}) + "\n")
        return 0

    if req.get("mode") in {"probe-layout", "materialize-layout"}:
        _REAL_STDOUT.write(json.dumps(_cache_layout_request(req), ensure_ascii=False) + "\n")
        return 0

    try:
        from mineru.filetypes import PARSEABLE_EXTENSIONS, batch_effective_parse_tier, normalize_parse_extension

        source_path = Path(str(req["sourcePath"]))
        staging_dir = Path(str(req["stagingDir"]))
        requested_tier = str(req.get("tier") or "standard")
        page_range = req.get("pageRange")
        prefer_server = bool(req.get("preferServer", True))
        auto_start_server = bool(req.get("autoStartServer", True))
        max_pages = req.get("maxPages")
        max_pages_int = int(max_pages) if max_pages is not None else None

        if not source_path.is_file():
            raise BridgeFailure("not_found", f"Source file not found: {source_path}")
        ext = normalize_parse_extension(source_path)
        if ext not in PARSEABLE_EXTENSIONS:
            raise BridgeFailure("unsupported", f"Unsupported MinerU extension: .{ext or '(none)'}")

        effective_tier = batch_effective_parse_tier(requested_tier, source_path)  # type: ignore[arg-type]
        preflight_page_count: int | None = None
        if ext == "pdf":
            preflight_page_count = _preflight_pdf(source_path, max_pages_int)
            _emit_progress(
                "preflight",
                f"Preflight: {preflight_page_count} pages",
                total=preflight_page_count,
                unit="pages",
            )

        staging_dir.mkdir(parents=True, exist_ok=True)
        notices: list[str] = []
        backend = "local"
        page_entries: list[dict[str, Any]] | None = None
        written_images: set[str] = set()

        if prefer_server and not page_range:
            try:
                page_entries, written_images = _run_via_doclib(
                    source_path,
                    staging_dir,
                    effective_tier=effective_tier,
                    ext=ext,
                    auto_start_server=auto_start_server,
                    max_pages=max_pages_int,
                    preflight_page_count=preflight_page_count,
                )
                backend = "doclib"
            except BridgeFailure:
                raise
            except Exception as exc:
                notices.append(f"MinerU server unavailable ({exc}); used direct local parser.")
                # Clean any partial staging artifacts before falling back cleanly.
                if (staging_dir / "images").exists():
                    shutil.rmtree(staging_dir / "images", ignore_errors=True)

        if page_entries is None:
            page_entries, written_images = _run_via_local_parser(
                source_path,
                staging_dir,
                effective_tier=effective_tier,
                ext=ext,
                page_range=page_range,
                preflight_page_count=preflight_page_count,
            )
            backend = "local"

        if max_pages_int is not None and len(page_entries) > max_pages_int:
            raise BridgeFailure(
                "too_long",
                f"Too long. Max {max_pages_int:,} pages.",
                page_count=len(page_entries),
            )

        _emit_progress("finalizing", "Writing and verifying outputs")
        page_count, image_files = _verify_and_write_outputs(staging_dir, page_entries, written_images)
        _REAL_STDOUT.write(
            json.dumps(
                {
                    "ok": True,
                    "backend": backend,
                    "tier": effective_tier,
                    "pageCount": page_count,
                    "imageFiles": image_files,
                    "notices": notices,
                },
                ensure_ascii=False,
            )
            + "\n"
        )
        _REAL_STDOUT.flush()
        return 0
    except BridgeFailure as exc:
        payload: dict[str, Any] = {"ok": False, "code": exc.code, "error": str(exc)}
        if exc.page_count is not None:
            payload["pageCount"] = exc.page_count
        _REAL_STDOUT.write(json.dumps(payload, ensure_ascii=False) + "\n")
        _REAL_STDOUT.flush()
        return 0
    except BaseException as exc:
        if isinstance(exc, KeyboardInterrupt):
            raise
        _REAL_STDOUT.write(json.dumps({"ok": False, "code": "failed", "error": str(exc) or type(exc).__name__}, ensure_ascii=False) + "\n")
        _REAL_STDOUT.flush()
        return 0


if __name__ == "__main__":
    raise SystemExit(main())

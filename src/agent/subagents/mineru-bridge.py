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
import io
import json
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


def _run_via_doclib(
    source_path: Path,
    staging_dir: Path,
    *,
    effective_tier: str,
    ext: str,
    auto_start_server: bool,
    max_pages: int | None,
) -> tuple[list[dict[str, Any]], set[str]]:
    from mineru.doclib.types import ParseRequest
    from mineru.errors import MineruError

    client = _connect_doclib(auto_start_server)
    if client is None:
        raise RuntimeError("MinerU local server is not running.")

    try:
        req = ParseRequest(
            path=str(source_path),
            tier=effective_tier,  # type: ignore[arg-type]
            page_range="all" if ext == "pdf" else None,
        )
        parse_resp = client.ensure_parse(req)
        wait_ids = list(parse_resp.wait_parse_ids or [])
        deadline = time.monotonic() + 900.0
        while wait_ids:
            if time.monotonic() > deadline:
                raise RuntimeError("Timed out waiting for MinerU server parse task.")
            listed = client.list_parses(ids=wait_ids, limit=max(len(wait_ids), 50))
            pending = []
            for info in listed.parses:
                if info.status == "failed":
                    code = info.error_code or "parse_failed"
                    msg = info.error_msg or f"MinerU parse failed ({code})"
                    if code in {"file_encrypted", "file_corrupted", "file_type_unsupported"}:
                        mapped = "encrypted" if code == "file_encrypted" else "corrupt" if code == "file_corrupted" else "unsupported"
                        raise BridgeFailure(mapped, msg)
                    raise RuntimeError(f"{code}: {msg}")
                if info.status != "done":
                    pending.append(info.id)
            if not pending:
                break
            wait_ids = pending
            time.sleep(0.4)

        doc_info = client.get_doc(parse_resp.sha256)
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
            content_resp = client.get_doc_content(
                parse_resp.sha256,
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

        page_entries: list[dict[str, Any]] = []
        for page_no in sorted(split_pages):
            joined = "\n\n".join(part for part in split_pages[page_no] if part).strip()
            rewritten = _DOC_IMAGE_LOCATOR_RE.sub(lambda m: _materialize_locator(m.group(0)), joined)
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


def _run_via_local_parser(
    source_path: Path,
    staging_dir: Path,
    *,
    effective_tier: str,
    ext: str,
    page_range: str | None,
) -> tuple[list[dict[str, Any]], set[str]]:
    from docvortex.assets import parse_image_data_uri_strict
    from docvortex.document.pdf import PDFDocument
    from docvortex.export import materialize_middle, validate_materialized_assets
    from docvortex.options import LatexDelimitersConfig
    from docvortex.render.markdown import render_single_block
    from docvortex.schema import ChartBodyBlock, ImageBodyBlock
    from mineru.errors import InvalidRequestError
    from mineru.filetypes import HTML_EXTENSIONS, IMAGE_EXTENSIONS
    from mineru.parser.mineru_parser import MinerUParser

    try:
        parser = MinerUParser(tier=effective_tier)  # type: ignore[arg-type]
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
    for rel_path, payload in sorted(assets.items()):
        target = (staging_root / rel_path).resolve()
        target.relative_to(staging_root)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(payload)
        written_images.add(rel_path)

    delimiters = LatexDelimitersConfig()
    page_entries: list[dict[str, Any]] = []
    for page in middle_json.pages:
        parts: list[str] = []
        for block in page.blocks:
            rendered = render_single_block(block, delimiters=delimiters, asset_base_url="")
            if rendered and rendered.strip():
                parts.append(rendered.strip())
        page_md = "\n\n".join(parts).strip()
        page_images = _extract_image_refs(page_md)
        page_entries.append(
            {
                "page": int(page.page_idx) + 1,
                "markdown": page_md,
                "textLength": len(page_md),
                "imageCount": len(page_images),
                "mathDensity": compute_math_density(page_md),
                "images": page_images,
            }
        )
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
        if ext == "pdf":
            _preflight_pdf(source_path, max_pages_int)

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
            )
            backend = "local"

        if max_pages_int is not None and len(page_entries) > max_pages_int:
            raise BridgeFailure(
                "too_long",
                f"Too long. Max {max_pages_int:,} pages.",
                page_count=len(page_entries),
            )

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
        return 0
    except BridgeFailure as exc:
        payload: dict[str, Any] = {"ok": False, "code": exc.code, "error": str(exc)}
        if exc.page_count is not None:
            payload["pageCount"] = exc.page_count
        _REAL_STDOUT.write(json.dumps(payload, ensure_ascii=False) + "\n")
        return 0
    except Exception as exc:
        _REAL_STDOUT.write(json.dumps({"ok": False, "code": "failed", "error": str(exc)}, ensure_ascii=False) + "\n")
        return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Isolated SDK boundary for the real bridge entry point; no model/server is used."""
import json
import hashlib
import io
import os
import runpy
import sys
import sqlite3
import types
from pathlib import Path


def module(name, **values):
    result = types.ModuleType(name)
    result.__dict__.update(values)
    sys.modules[name] = result
    return result


class Obj:
    def __init__(self, **values):
        self.__dict__.update(values)


def block(kind, index, text, bbox, **extra):
    return Obj(type=kind, index=index, text=text, bbox=bbox, **extra)


pages = [Obj(page_idx=0, blocks=[
    block("header", 0, "Journal", [0.1, 0, 0.9, 0.03]),
    block("doc_title", 1, "# Paper", [0.1, 0.05, 0.9, 0.1]),
    block("text", 2, "The paragraph begins", [0.1, 0.7, 0.45, 0.8]),
    block("text", 3, "and continues.", [0.55, 0.1, 0.9, 0.2], continues_prev=True),
    block("equation", 4, "$$x^2$$", [0.55, 0.3, 0.9, 0.4]),
    block("table", 5, "| A | B |\n|---|---|\n| 1 | 2 |", [0.1, 0.4, 0.45, 0.6]),
    block("image", 6, "![Figure](images/figure.png)", [0.55, 0.5, 0.9, 0.7], content=[
        block("image_body", 6, "", [0.55, 0.5, 0.9, 0.7]),
        block("image_caption", 7, "Fig. 1. Example", [0.55, 0.72, 0.9, 0.78]),
    ]),
    block("footer", 8, "Copyright", [0.1, 0.94, 0.9, 0.97]),
    block("page_number", 9, "1", [0.4, 0.97, 0.6, 1]),
])]


class PDFDocument:
    page_count = 1
    def __init__(self, data): pass
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def close(self): pass
    def page_size(self, index): return (600, 800)


class MineruError(Exception): pass
class MinerUParser:
    def __init__(self, **kwargs): pass
    def parse(self, *args, **kwargs):
        if request.get("mode"):
            raise AssertionError("Cache-only requests must never run models")
        return Obj(middle_json=Obj(pages=pages))


module("docvortex")
module("docvortex.assets", parse_image_data_uri_strict=lambda value: (b"png", "png"))
module("docvortex.document")
module("docvortex.document.pdf", PDFDocument=PDFDocument)
module("docvortex.export", materialize_middle=lambda middle, **kwargs: (middle, {"images/figure.png": b"png"}), validate_materialized_assets=lambda *args: None)
module("docvortex.options", LatexDelimitersConfig=lambda: Obj())
module("docvortex.render")
module("docvortex.render.markdown", render_single_block=lambda block, **kwargs: kwargs["image_renderer"](block) if block.type == "image" and kwargs.get("image_renderer") else block.text)
module("docvortex.schema", ChartBodyBlock=type("ChartBodyBlock", (), {}), ImageBodyBlock=type("ImageBodyBlock", (), {}))
module("mineru")
module("mineru.errors", MineruError=MineruError, InvalidRequestError=MineruError, ServerNotRunningError=MineruError)
module("mineru.filetypes", PARSEABLE_EXTENSIONS={"pdf"}, HTML_EXTENSIONS=set(), IMAGE_EXTENSIONS=set(), normalize_parse_extension=lambda p: "pdf", batch_effective_parse_tier=lambda tier, p: tier)
module("mineru.parser")
module("mineru.parser.mineru_parser", MinerUParser=MinerUParser)
module("pypdfium2", PdfiumError=type("PdfiumError", (Exception,), {}), raw=Obj(FPDF_ERR_PASSWORD=4, FPDF_ERR_FORMAT=3))

request = json.load(sys.stdin)
sys.stdin = io.StringIO(json.dumps(request))
source = Path(request["sourcePath"])
if source.name == "multi-image.pdf":
    pages[0].blocks.insert(7, block("image", 7, "![Second](images/second.png)", [0.1, 0.82, 0.45, 0.92]))
sha = hashlib.sha256(source.read_bytes()).hexdigest()
db_path = source.parent / "cache.db"
with sqlite3.connect(db_path) as db:
    db.execute("CREATE TABLE IF NOT EXISTS parses (sha256 TEXT, tier TEXT, status TEXT, page_range TEXT, done_at INTEGER)")
    db.execute("DELETE FROM parses")
    if "missing" not in source.name:
        db.execute("INSERT INTO parses VALUES (?, 'standard', 'done', '1', 1)", (sha,))

class DoclibClient:
    def __init__(self, **kwargs): pass
    def close(self): pass
    def get_server_status(self): return Obj()
    def ensure_parse(self, req): return Obj(sha256=sha, wait_parse_ids=[])
    def get_doc(self, sha): return Obj(page_count=1)
    def get_doc_content(self, *args, **kwargs):
        return Obj(content="<!-- page 1 -->\nLegacy fallback text", next_request=None)
    def read_content(self, *args, **kwargs):
        image_path = source.parent / "fixture.png"
        image_path.write_bytes(b"png")
        return Obj(asset=Obj(path=str(image_path)))

module("mineru.doclib")
module("mineru.doclib.client", DoclibClient=DoclibClient)
module("mineru.doclib.types", ParseRequest=lambda **kwargs: Obj(**kwargs))
module("mineru.config", get_config=lambda: Obj(doclib=Obj(data_dir=str(source.parent), sqlite=Obj(path=str(db_path)))))
module("mineru.doclib.core", load_pages_from_done_batches=lambda data_dir, sha, tier, rows, **kwargs: pages if rows else [])

runpy.run_path(str(Path(__file__).resolve().parents[2] / "src/agent/subagents/mineru-bridge.py"), run_name="__main__")

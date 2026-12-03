"""Exercise registered tools in disposable stdio workspaces and record production-fixture results."""
import argparse
import asyncio
import base64
from contextlib import closing
from datetime import timedelta
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
from threading import Thread
from time import perf_counter

from core import ROOT, Workspace
from deployment import session
from fixtures import create
from quality import execute_case
from quality_scores import connect, json_text
from registry import DOMAINS, EXTRA_DOMAINS, build


TIMEOUT = timedelta(seconds=60)
BLOCKED = {
    "codex.send_message": "requires_live_delivery_authority",
    "github.auth_status": "requires_account_session",
    "github.repo_view": "requires_github_remote",
    "github.pr_list": "requires_github_remote",
    "github.issue_list": "requires_github_remote",
    "github.run_list": "requires_github_remote",
    "ollama.generate": "requires_non_luna_inference_runtime",
    "ops.tls_cert_info": "requires_separate_tls_service",
    "audio_ai.transcribe": "requires_installed_speech_model",
}
REQUIRES = {
    "pdf.info": "PyPDF2", "pdf.split": "PyPDF2", "pdf.merge": "PyPDF2", "pdf.extract_text": "pdfminer",
    "docx.extract_text": "docx", "docx.create": "docx", "docx.to_markdown": "mammoth",
    "pptx.inspect": "pptx", "pptx.create": "pptx", "svg.render_png": "resvg_py", "qr.generate": "qrcode",
    "ocr.read_image": "rapidocr_onnxruntime",
    "font.inspect": "fontTools", "auth.password_hash": "bcrypt",
}


def record(root, key, scenario, status, passed, **evidence):
    row = {"key": key, "scope": "real_stdio", "scenario": scenario, "status": status, "passed": passed, **evidence}
    with (root / "mcp-results.ndjson").open("a", encoding="utf-8") as file:
        file.write(json_text(row) + "\n")


def extra_files(root):
    def put(name, data):
        (root / name).write_text(data, encoding="utf-8")

    put("glossary.json", '{"opening":"intro"}')
    put("README.md", "# Toolkit\n\n## Use\nRun the check.\n")
    put("README.zh.md", "# 工具包\n\n## 使用\n运行检查。\n")
    put("01.md", "# Part A\n\nOne row.\n")
    put("02.md", "# Part B\n\nTwo rows.\n")
    put("styles.css", ":root { --test-size: 6px; --accent: #123456; } .notice { color: var(--accent); }")
    put("icon.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="blue"/></svg>')
    put("page.html", "<html lang='en'><head><title>Sample</title></head><body><h1>Local sample</h1><p>Check 73</p>"
        "<table><tr><th>Key</th></tr><tr><td>73</td></tr></table></body></html>")
    put("package.json", '{"name":"test-sample","dependencies":{"fixture":"1.0.0"}}')
    put("tsconfig.json", '{"compilerOptions":{"strict":true,"target":"ES2022"}}')
    put("en.json", '{"title":"Fixture","item":"Entry"}')
    put("zh.json", '{"title":"合成样本","item":"条目"}')
    put("openapi.json", '{"openapi":"3.0.0","info":{"title":"Fixture","version":"1.0"},"paths":{"/items":'
        '{"get":{"operationId":"listItems","responses":{"200":{"description":"OK"}}}}}}')
    prior = (root / "openapi.json").read_text(encoding="utf-8")
    put("v1.json", prior)
    put("v2.json", prior.replace("/items", "/records").replace("listItems", "listRecords"))
    put(".env.example", "FIXTURE_MODE=test\nLABEL=Example\n")
    put(".env", "FIXTURE_MODE=test\n")
    put("query.sql", "SELECT id FROM synthetic_records WHERE id = 22;\n")
    put("records.json", '[{"id":22,"name":"Synthetic"}]\n')
    put("access.log", '127.0.0.1 - - [01/Dec/2026:12:00:00 +0000] "GET /fixture HTTP/1.1" 200 17\n')
    with closing(sqlite3.connect(root / "sample.sqlite")) as db:
        db.execute("CREATE TABLE IF NOT EXISTS fixture (id INTEGER PRIMARY KEY)")
        db.commit()
    (root / "chapters").mkdir(exist_ok=True)
    shutil.copyfile(root / "tiles.png", root / "hero.png")
    try:
        from PIL import Image, ImageDraw, ImageFont
        sample = Image.new("RGB", (400, 92), "white")
        font_path = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts/arial.ttf"
        font = ImageFont.truetype(str(font_path), 46) if font_path.is_file() else ImageFont.load_default()
        ImageDraw.Draw(sample).text((12, 12), "Fixture 73", fill="black", font=font)
        sample.save(root / "ocr.png")
        if font_path.is_file():
            shutil.copyfile(font_path, root / "font.ttf")
    except (OSError, ImportError):
        pass
    if importlib.util.find_spec("docx"):
        from docx import Document
        document = Document()
        document.add_heading("Fixture heading", 0)
        document.add_paragraph("Check 73")
        document.save(root / "sample.docx")
    if importlib.util.find_spec("pptx"):
        from pptx import Presentation
        deck = Presentation()
        slide = deck.slides.add_slide(deck.slide_layouts[0])
        slide.shapes.title.text = "Fixture title"
        deck.save(root / "sample.pptx")
    for name, phrase in (("sample.pdf", "Fixture 73"), ("a.pdf", "First fixture"), ("b.pdf", "Second fixture")):
        pdf(root / name, phrase)


def pdf(path, phrase):
    stream = f"BT /F1 18 Tf 52 92 Td ({phrase}) Tj ET".encode("ascii")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 260 140] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream",
    ]
    data = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for index, obj in enumerate(objects, 1):
        offsets.append(len(data))
        data.extend(b"%d 0 obj\n" % index + obj + b"\nendobj\n")
    at = len(data)
    data.extend(b"xref\n0 6\n0000000000 65535 f \n")
    for offset in offsets[1:]:
        data.extend(b"%010d 00000 n \n" % offset)
    data.extend(b"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % at)
    path.write_bytes(data)


class LoopbackFixture(BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"<html><body><h1>Local synthetic fixture</h1><p>Check 73</p></body></html>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        return


def test_arguments(tool, url):
    name = tool.id
    args = dict(tool.example)
    if name in ("net.download_aria2", "web.fetch_text", "web.http_request"):
        args["url"] = url
    if name == "ops.port_check":
        args["port"] = int(url.split(":")[-1].strip("/"))
    return args


async def builtins(output, active):
    base = output / "stdio-fixtures"
    create(base, full=True)
    extra_files(base)
    endpoint = ThreadingHTTPServer(("127.0.0.1", 0), LoopbackFixture)
    thread = Thread(target=endpoint.serve_forever, daemon=True)
    thread.start()
    url = f"http://127.0.0.1:{endpoint.server_address[1]}/"
    concurrency = asyncio.Semaphore(5)

    async def one_domain(domain):
        async with concurrency:
            workspace = output / ("service-" + domain)
            shutil.copytree(base, workspace)
            server = f"hub_{domain}"
            specs = [(f"{server}:{t.id}", t) for t in build(domain).tools.values() if f"{server}:{t.id}" in active]
            checked = set()
            try:
                spec = {"command": sys.executable, "args": ["-B", "-X", "utf8", str(ROOT / "serve.py"),
                           "--domain", domain, "--workspace", str(workspace)]}
                async with session(spec) as client:
                    definitions = {tool.name: tool for tool in (await client.list_tools()).tools}
                    for key, tool in specs:
                        name = tool.id
                        required = REQUIRES.get(name)
                        reason = BLOCKED.get(name)
                        if required and importlib.util.find_spec(required) is None:
                            reason = "missing_dependency_" + required
                        if name == "ocr.read_image" and not (workspace / "ocr.png").is_file():
                            reason = "missing_ocr_fixture"
                        if name == "font.inspect" and not (workspace / "font.ttf").is_file():
                            reason = "missing_font_fixture"
                        if name == "net.download_aria2" and not (shutil.which("aria2c") or shutil.which("aria2")):
                            reason = "missing_aria2"
                        published = definitions.get(name)
                        if reason:
                            record(output, key, "registered-output-v1", reason, None)
                        elif published is None or published.inputSchema != tool.schema:
                            record(output, key, "registered-output-v1", "live_contract_changed", None)
                        else:
                            row = await execute_case(client, key, tool, test_arguments(tool, url), tool.expect, Workspace(workspace))
                            failure = row["evidence"].get("error")
                            terminal = not isinstance(failure, str)
                            passed = row["status"] == "passed" if terminal else None
                            label = "passed" if passed else "outcome_mismatch" if terminal else "fixture_or_service_error"
                            record(output, key, "registered-output-v1", label, passed, oracle="registered_acceptance",
                                   reply_kb=row["kb"], elapsed_ms=row["elapsed"],
                                   reply_sha256=row["evidence"].get("reply_sha256"),
                                   spilled="spill" in row["evidence"], reply_error=row["evidence"].get("reply", "")[:160] if not passed else None)
                        checked.add(key)
            except Exception as error:
                for key, _ in specs:
                    if key not in checked:
                        record(output, key, "registered-output-v1", "stdio_start_or_fixture_failed", None, error_type=type(error).__name__)
            print(json_text({"server": server, "recorded": len(specs)}), flush=True)

    try:
        await asyncio.gather(*(one_domain(domain) for domain in (*DOMAINS, *EXTRA_DOMAINS)))
    finally:
        endpoint.shutdown()
        endpoint.server_close()
        thread.join(timeout=2)


async def call(output, client, server, name, args, verify):
    key = f"{server}:{name}"
    started = perf_counter()
    try:
        result = await client.call_tool(name, args, read_timeout_seconds=TIMEOUT)
        text = "".join(part.text for part in result.content if part.type == "text")
        passed = verify(result, text) if not result.isError else False
        record(output, key, "isolated-service-v1", "passed" if passed else "outcome_mismatch", bool(passed),
               oracle="fixture_artifact_or_content", elapsed_ms=round((perf_counter() - started) * 1000, 3),
               reply_kb=len(text.encode("utf-8")) / 1000, reply_sha256=sha256(text.encode("utf-8")).hexdigest())
        return result
    except (OSError, ValueError, KeyError, TimeoutError):
        record(output, key, "isolated-service-v1", "fixture_or_service_error", None)


async def filesystem(output, node, package, active, workspace="service-filesystem"):
    root = output / workspace
    root.mkdir()
    (root / "source.txt").write_bytes("Alpha Ω\nCheck 73\n".encode("utf-8"))
    (root / "other.txt").write_bytes(b"Other 12\n")
    (root / "edit.txt").write_bytes(b"before check\n")
    (root / "move.txt").write_bytes(b"move checksum\n")
    from PIL import Image
    Image.new("RGB", (3, 2), "blue").save(root / "pixel.png")
    full = lambda name: str(root / name)
    spec = {"command": str(node), "args": [str(package / "dist/index.js"), str(root)], "cwd": str(root)}
    tests = [
        ("read_text_file", {"path": full("source.txt")}, lambda _, text: text == "Alpha Ω\nCheck 73\n"),
        ("read_media_file", {"path": full("pixel.png")}, lambda r, _: any(
            item.type == "image" and base64.b64decode(item.data) == (root / "pixel.png").read_bytes() for item in r.content)),
        ("read_multiple_files", {"paths": [full("source.txt"), full("other.txt")]},
            lambda _, text: "Alpha Ω" in text and "Other 12" in text),
        ("write_file", {"path": full("write.txt"), "content": "Written fixture"}, lambda *_: (root / "write.txt").read_text() == "Written fixture"),
        ("append_file", {"path": full("write.txt"), "content": "\nAdded"}, lambda *_: (root / "write.txt").read_text() == "Written fixture\nAdded"),
        ("edit_file", {"path": full("edit.txt"), "edits": [{"oldText": "before", "newText": "after"}]},
            lambda *_: (root / "edit.txt").read_text().strip() == "after check"),
        ("create_directory", {"path": full("child")}, lambda *_: (root / "child").is_dir()),
        ("list_directory", {"path": str(root)}, lambda _, t: "source.txt" in t and "child" in t),
        ("list_directory_with_sizes", {"path": str(root), "sortBy": "name"}, lambda _, t: "source.txt" in t and "Total" in t),
        ("directory_tree", {"path": str(root)}, lambda _, t: "source.txt" in t and "child" in t),
        ("move_file", {"source": full("move.txt"), "destination": full("child/moved.txt")},
            lambda *_: not (root / "move.txt").exists() and (root / "child/moved.txt").read_bytes() == b"move checksum\n"),
        ("copy_file", {"source": full("source.txt"), "destination": full("child/copied.txt")},
            lambda *_: (root / "child/copied.txt").read_bytes() == (root / "source.txt").read_bytes()),
        ("search_files", {"path": str(root), "pattern": "**/*.txt"}, lambda _, t: "source.txt" in t and "copied.txt" in t),
        ("get_file_info", {"path": full("source.txt")}, lambda _, t: str((root / "source.txt").stat().st_size) in t and "size" in t.lower()),
        ("list_allowed_directories", {}, lambda _, t: str(root).replace("\\", "/").casefold() in t.replace("\\", "/").casefold()),
    ]
    async with session(spec) as client:
        definitions = {tool.name for tool in (await client.list_tools()).tools}
        for name, args, verify in tests:
            if f"filesystem:{name}" not in active:
                continue
            if name in definitions:
                await call(output, client, "filesystem", name, args, verify)
            else:
                record(output, f"filesystem:{name}", "isolated-service-v1", "tool_missing_from_live_catalogue", None)


async def memory(output, node, package, active, workspace="service-memory"):
    root = output / workspace
    root.mkdir()
    storage = root / "memory.jsonl"
    spec = {"command": str(node), "args": [str(package / "dist/index.js")], "cwd": str(root),
            "env": {"MEMORY_FILE_PATH": str(storage)}}
    first = {"name": "Sample A", "entityType": "fixture", "observations": ["initial-73"]}
    second = {"name": "Sample B", "entityType": "fixture", "observations": []}
    relation = {"from": "Sample A", "to": "Sample B", "relationType": "checks"}
    disk = lambda: storage.read_text(encoding="utf-8")
    tests = [
        ("create_entities", {"entities": [first, second]}, lambda *_: "initial-73" in disk() and "Sample B" in disk()),
        ("create_relations", {"relations": [relation]}, lambda *_: "checks" in disk()),
        ("add_observations", {"observations": [{"entityName": "Sample A", "contents": ["new-22"]}]}, lambda *_: "new-22" in disk()),
        ("read_graph", {}, lambda _, t: all(s in t for s in ("Sample A", "Sample B", "checks", "new-22"))),
        ("search_nodes", {"query": "new-22"}, lambda _, t: "Sample A" in t and "new-22" in t),
        ("open_nodes", {"names": ["Sample B"]}, lambda _, t: [row["name"] for row in json.loads(t)["entities"]] == ["Sample B"]),
        ("delete_observations", {"deletions": [{"entityName": "Sample A", "observations": ["new-22"]}]},
            lambda *_: "new-22" not in disk() and "initial-73" in disk()),
        ("delete_relations", {"relations": [relation]}, lambda *_: "checks" not in disk() and "Sample B" in disk()),
        ("delete_entities", {"entityNames": ["Sample B"]}, lambda *_: "Sample B" not in disk() and "Sample A" in disk()),
    ]
    async with session(spec) as client:
        for name, args, verify in tests:
            if f"memory:{name}" in active:
                await call(output, client, "memory", name, args, verify)


async def run(output, node, packages, fs_package):
    with closing(connect(output / "tool-quality.sqlite")) as db:
        active = {row[0] for row in db.execute("SELECT tool_key FROM full_targets WHERE origin='mcp'")}
    results = await asyncio.gather(builtins(output, active), filesystem(output, node, fs_package, active),
                                   memory(output, node, packages / "server-memory", active), return_exceptions=True)
    for result in results:
        if isinstance(result, BaseException):
            print(json_text({"suite_error": type(result).__name__, "detail": str(result)[:300]}), file=sys.stderr)
    print("Local MCP fixture pass finished.", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--node", required=True, type=Path)
    parser.add_argument("--runtime", required=True, type=Path)
    parser.add_argument("--filesystem", required=True, type=Path)
    args = parser.parse_args()
    asyncio.run(run(args.output.resolve(strict=True), args.node.resolve(strict=True),
                    args.runtime.resolve(strict=True), args.filesystem.resolve(strict=True)))

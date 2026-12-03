"""Compare web tools on the same disposable, loopback-only page and data."""
import argparse
import asyncio
import base64
from contextlib import asynccontextmanager, closing, contextmanager
from datetime import timedelta
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
import json
from pathlib import Path
import re
from threading import Thread
from time import perf_counter

from PIL import Image
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.types import ListRootsResult, Root
from deployment import session
from quality_full_examples import package_spec
from quality_full_mcp import record
from quality_scores import connect, json_text


PAGE = b"""<!doctype html><html lang="en"><meta charset="utf-8"><title>Fixture Delivery</title>
<style>button, input, select { margin:4px } #submit { color:rgb(29,52,88); } #source, #drop { padding:20px; }</style>
<main><h1>Fixture Delivery 73</h1><article><p>Independent audit sample text, reference seventy-three.</p></article>
<label>Batch name <input id="batch" type="text"></label>
<label>Accepted <input id="confirm" type="checkbox"></label>
<label>Preset <select id="preset"><option value="wide">Wide</option><option value="tall">Tall</option></select></label>
<label>Upload fixture <input id="upload" type="file"></label>
<button id="submit">Inspect</button><button id="dialog">Open dialog</button><button id="pull">Read receipt</button>
<a href="/other">Other page</a><div id="source" draggable="true">Drag sample</div><div id="drop">Drop sample here</div>
<output id="status">Standing by</output></main><script src="/page.js"></script></html>"""
SCRIPT = b"""const field = (id) => document.getElementById(id);
const show = (text) => field('status').textContent = text;
console.log('fixture-console-73');
field('submit').onclick = () => show('accepted: ' + field('batch').value);
field('submit').onmouseenter = () => show('hovered 73');
field('dialog').onclick = () => show('dialog-result: ' + prompt('Fixture prompt', 'pending'));
field('batch').onkeydown = (e) => { if (e.key === 'Enter') show('enter 73'); };
field('upload').onchange = () => show('uploaded: ' + field('upload').files[0].name);
field('source').ondragstart = (e) => e.dataTransfer.setData('text/plain', 'drag 73');
field('drop').ondragover = (e) => e.preventDefault();
field('drop').ondrop = (e) => { e.preventDefault(); show(e.dataTransfer.getData('text/plain')); };
field('pull').onclick = async () => show('receipt: ' + (await (await fetch('/receipt.json')).json()).batch);
"""


@contextmanager
def website():
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            pages = {
                "/": ("text/html", PAGE),
                "/page.js": ("text/javascript", SCRIPT),
                "/other": ("text/html", b"<!doctype html><title>Other page</title><h1>Other fixture 51</h1>"),
                "/receipt.json": ("application/json", b'{"batch":73,"state":"accepted"}'),
                "/plain.txt": ("text/plain", b"Alpha, beta, fixture 73\n"),
                "/favicon.ico": ("image/x-icon", b""),
            }
            content_type, body = pages.get(self.path, ("text/plain", b"missing"))
            self.send_response(200 if self.path in pages else 404)
            self.send_header("Content-Type", content_type + "; charset=utf-8" if content_type.startswith("text/") else content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join(timeout=2)


def response_text(response):
    return "\n".join(part.text for part in response.content if part.type == "text")


def contains(phrase):
    return lambda text, _: phrase in text


def png(path, size=None):
    if not path.is_file():
        return False
    with Image.open(path) as image:
        image.verify()
        return image.format == "PNG" and (size is None or image.size == size)


@asynccontextmanager
async def rooted_session(spec, root):
    async def list_roots(_context):
        return ListRootsResult(roots=[Root(uri=root.as_uri(), name="Synthetic Web Fixture")])

    async with stdio_client(StdioServerParameters(**spec)) as (incoming, outgoing):
        async with ClientSession(incoming, outgoing, list_roots_callback=list_roots) as client:
            await client.initialize()
            yield client


class Suite:
    def __init__(self, output, client, name, catalog, variant):
        self.output = output
        self.client = client
        self.name = name
        self.catalog = catalog
        self.variant = variant
        self.live = {}

    async def initialize(self):
        self.live = {item.name: item.inputSchema for item in (await self.client.list_tools()).tools}

    async def raw(self, name, args):
        return await self.client.call_tool(name, args, read_timeout_seconds=timedelta(seconds=32))

    async def run(self, name, args, expect, case=None):
        if name not in self.catalog:
            return ""
        key = f"{self.name}:{name}"
        scenario = (case or name) + f"-fixture-{self.variant}"
        if name not in self.live:
            record(self.output, key, scenario, "tool_missing_from_live_catalogue", None)
            return ""
        started = perf_counter()
        try:
            response = await self.raw(name, args)
            text = response_text(response)
            passed = not response.isError and bool(expect(text, response))
            expected = self.catalog[name]
            contract_shape = lambda schema: (set(schema.get("required", [])), set(schema.get("properties", {})))
            aligned = contract_shape(expected) == contract_shape(self.live[name])
            verdict = "passed" if passed else "fixture_result_unconfirmed" if response.isError else "outcome_mismatch"
            if response.isError and "Blocked Target URL: private address" in text:
                verdict = "loopback_rejected_by_policy"
            if not aligned:
                verdict += "_contract_changed"
            inline = sum(len(part.data) for part in response.content if part.type in ("image", "audio"))
            record(self.output, key, scenario, verdict, passed if aligned and not response.isError else None,
                   acceptance_met=passed, contract_shape_matched=aligned, elapsed_ms=round((perf_counter()-started)*1000, 3),
                   reply_kb=(len(text.encode("utf-8")) + inline)/1000, inline_binary_kb=inline/1000,
                   reply_sha256=sha256(text.encode("utf-8")).hexdigest(),
                   oracle="independent_fixture", sample=text[:260] if not passed else None)
            return text if not response.isError else ""
        except Exception as error:
            record(self.output, key, scenario, "fixture_or_service_error", None, error_type=type(error).__name__)
            return ""


async def play(output, node, package, chrome, url, catalog, variant):
    root = output / f"service-playwright-{variant}"
    root.mkdir(exist_ok=True)
    sample = root / "upload-fixture.txt"
    sample.write_text(f"Synthetic browser file {variant}\n", encoding="utf-8")
    shot = root / "independent-preview.png"
    label = f"North {variant}"
    spec = package_spec(node, package, root)
    spec["args"] += ["--isolated", "--headless", "--allowed-origins", url, "--output-dir", str(root),
                    "--executable-path", str(chrome), "--caps", "network,devtools", "--timeout-action", "5000"]
    async with session(spec) as client:
        suite = Suite(output, client, "playwright", catalog, variant)
        await suite.initialize()

        async def action(name, args, expect, case=None):
            return await suite.run("browser_" + name, args, expect, case)

        async def value(expression):
            result = await suite.raw("browser_evaluate", {"function": "() => " + expression})
            return response_text(result) if not result.isError else ""

        async def confirmed(name, args, expression, expected, case=None):
            text = await action(name, args, lambda *_: True, case)
            if text and expected not in await value(expression):
                record(output, "playwright:browser_" + name, (case or "browser_" + name) + f"-fixture-{variant}",
                       "outcome_mismatch", False, oracle="independent_page_state")

        if not await action("navigate", {"url": url}, contains("Page Title: Fixture Delivery"), "navigate-common"):
            return
        await action("snapshot", {}, contains("Fixture Delivery 73"), "snapshot-common")
        await action("find", {"text": "Independent audit"}, contains("Independent audit"))
        await action("evaluate", {"function": "() => document.querySelector('h1').textContent"}, contains("Fixture Delivery 73"), "evaluate-common")
        await action("console_messages", {"level": "info"}, contains("fixture-console-73"), "console-common")
        await confirmed("resize", {"width": 800, "height": 600}, "innerWidth", "800", "resize-common")
        await confirmed("type", {"target": "#batch", "text": label}, "document.querySelector('#batch').value", label, "type-common")
        await confirmed("hover", {"target": "#submit"}, "document.querySelector('#status').textContent", "hovered 73", "hover-common")
        await confirmed("click", {"target": "#submit"}, "document.querySelector('#status').textContent", "accepted: " + label, "click-common")
        await confirmed("fill_form", {"fields": [{"name": "Accepted", "type": "checkbox", "target": "#confirm", "value": "true"}]},
                        "document.querySelector('#confirm').checked", "true", "fill-form-common")
        await confirmed("select_option", {"target": "#preset", "values": ["tall"]}, "document.querySelector('#preset').value", "tall")
        await suite.raw("browser_click", {"target": "#batch"})
        await confirmed("press_key", {"key": "Enter"}, "document.querySelector('#status').textContent", "enter 73", "press-common")
        await suite.raw("browser_click", {"target": "#dialog"})
        await confirmed("handle_dialog", {"accept": True, "promptText": "settled 73"}, "document.querySelector('#status').textContent", "settled 73", "dialog-common")
        await suite.raw("browser_click", {"target": "#upload"})
        await confirmed("file_upload", {"paths": [str(sample)]}, "document.querySelector('#status').textContent", sample.name, "upload-common")
        await confirmed("drag", {"startTarget": "#source", "endTarget": "#drop"}, "document.querySelector('#status').textContent", "drag 73", "drag-common")
        await confirmed("drop", {"target": "#drop", "data": {"text/plain": "manual drop 73"}}, "document.querySelector('#status').textContent", "manual drop 73")
        await suite.raw("browser_click", {"target": "#pull"})
        await action("wait_for", {"text": "receipt: 73"}, contains("receipt: 73"), "wait-common")
        network = await action("network_requests", {"static": False, "filter": "receipt.json"}, contains("receipt.json"), "network-common")
        request = re.search(r"\[(\d+)\][^\n]*receipt\.json", network)
        if request:
            await action("network_request", {"index": int(request.group(1)), "part": "response-body"}, contains("accepted"), "network-result-common")
        await confirmed("emulate_media", {"colorScheme": "dark"}, "matchMedia('(prefers-color-scheme: dark)').matches", "true", "media-common")
        await action("run_code_unsafe", {"code": "async (page) => await page.title()"}, contains("Fixture Delivery"))
        await action("take_screenshot", {"filename": str(shot), "type": "png", "scale": "css"}, lambda *_: png(shot, (800, 600)), "screenshot-common")
        await action("tabs", {"action": "new", "url": url + "/other"}, contains("Other page"), "new-page-common")
        await suite.raw("browser_navigate", {"url": url})
        await action("navigate_back", {}, contains("Page Title: Other page"), "back-common")
        await action("close", {}, contains("No open tabs"))


async def devtools(output, node, package, chrome, url, catalog, variant):
    root = output / f"service-devtools-{variant}"
    root.mkdir(exist_ok=True)
    sample = root / "upload-fixture.txt"
    sample.write_text(f"Synthetic browser file {variant}\n", encoding="utf-8")
    shot = root / "independent-preview.png"
    heap = root / "page.heapsnapshot"
    trace = root / "trace.json"
    spec = package_spec(node, package, root)
    spec["args"] += ["--headless", "--isolated", "--executablePath", str(chrome), "--no-usage-statistics",
                     "--no-performance-crux", "--chromeArg=--disable-background-networking"]
    async with rooted_session(spec, root) as client:
        suite = Suite(output, client, "chrome-devtools", catalog, variant)
        await suite.initialize()
        if not await suite.run("new_page", {"url": url, "background": True}, contains(url), "new-page-common"):
            return
        pages = await suite.run("list_pages", {}, contains(url))
        active = re.search(r"(?m)^\s*(\d+)\s*[:.]\s*(?:[^\n]*?\()?" + re.escape(url), pages)
        if not active:
            print(json_text({"fixture_pages": pages[:500]}), flush=True)
            return
        page = int(active.group(1))

        async def action(name, args, expect, case=None):
            return await suite.run(name, {"pageId": page, **args}, expect, case)

        async def raw(name, args):
            return await suite.raw(name, {"pageId": page, **args})

        async def value(expression):
            return response_text(await raw("evaluate_script", {"function": "() => " + expression}))

        async def confirmed(name, args, expression, expected, case=None):
            text = await action(name, args, lambda *_: True, case)
            if text and expected not in await value(expression):
                record(output, "chrome-devtools:" + name, (case or name) + f"-fixture-{variant}",
                       "outcome_mismatch", False, oracle="independent_page_state")

        async def snapshot():
            return response_text(await raw("take_snapshot", {}))

        async def element(name):
            text = await snapshot()
            match = re.search(r"uid=([^\s]+)[^\n]*\"" + re.escape(name) + r"\"", text)
            return match.group(1) if match else None

        await action("take_snapshot", {}, contains("Fixture Delivery 73"), "snapshot-common")
        await action("evaluate_script", {"function": "() => document.querySelector('h1').textContent"}, contains("Fixture Delivery 73"), "evaluate-common")
        console = await action("list_console_messages", {}, contains("fixture-console-73"), "console-common")
        message = re.search(r"msgid=(\d+)[^\n]*fixture-console-73", console)
        if message:
            await action("get_console_message", {"msgid": int(message.group(1))}, contains("fixture-console-73"))
        await action("select_page", {"bringToFront": False}, lambda text, _: "selected" in text.lower())
        await confirmed("resize_page", {"width": 800, "height": 600}, "innerWidth", "800", "resize-common")
        await confirmed("emulate", {"colorScheme": "dark", "viewport": "800x600x1"}, "matchMedia('(prefers-color-scheme: dark)').matches", "true", "media-common")

        def screen(_text, response):
            for part in response.content:
                if part.type == "image" and part.mimeType == "image/png":
                    data = base64.b64decode(part.data)
                    with Image.open(BytesIO(data)) as image:
                        image.verify()
                        if image.size != (800, 600):
                            return False
                    shot.write_bytes(data)
                    return True
            return False

        await action("take_screenshot", {"format": "png"}, screen, "screenshot-common")
        batch = await element("Batch name")
        if batch:
            value_check = "document.querySelector('#batch').value"
            await confirmed("fill", {"uid": batch, "value": f"North {variant}"}, value_check, f"North {variant}", "fill-common")
            await raw("click", {"uid": batch})
            await confirmed("type_text", {"text": " stage"}, value_check, "stage", "type-common")
            await action("press_key", {"key": "Enter", "includeSnapshot": True}, contains("enter 73"), "press-common")
        checkbox = await element("Accepted")
        if checkbox:
            await confirmed("fill_form", {"elements": [{"uid": checkbox, "value": "true"}]},
                            "document.querySelector('#confirm').checked", "true", "fill-form-common")
        submit = await element("Inspect")
        if submit:
            await action("hover", {"uid": submit, "includeSnapshot": True}, contains("hovered 73"), "hover-common")
            await action("click", {"uid": submit, "includeSnapshot": True}, contains("accepted:"), "click-common")
            await action("get_css_styles", {"uid": submit, "computedProperties": ["color"]}, contains("rgb(29, 52, 88)"))
        dialog = await element("Open dialog")
        if dialog:
            await raw("click", {"uid": dialog})
            await confirmed("handle_dialog", {"action": "accept", "promptText": "settled 73"}, "document.querySelector('#status').textContent", "settled 73", "dialog-common")
        upload = await element("Upload fixture")
        if upload:
            await action("upload_file", {"uid": upload, "filePaths": [str(sample)], "includeSnapshot": True}, contains(sample.name), "upload-common")
        source, destination = await element("Drag sample"), await element("Drop sample here")
        if source and destination:
            await action("drag", {"from_uid": source, "to_uid": destination, "includeSnapshot": True}, contains("drag 73"), "drag-common")
        pull = await element("Read receipt")
        if pull:
            await raw("click", {"uid": pull})
            await action("wait_for", {"text": ["receipt: 73"], "timeout": 3000}, contains("receipt: 73"), "wait-common")
            network = await action("list_network_requests", {}, contains("receipt.json"), "network-common")
            request = re.search(r"reqid=(\d+)[^\n]*receipt\.json", network)
            if request:
                await action("get_network_request", {"reqid": int(request.group(1))}, contains("accepted"), "network-result-common")
        if variant == 1:
            await action("set_logpoints", {"logpoints": ["/page.js:3 'fixture-logpoint-73'"]},
                         lambda text, _: "logpoint" in text.lower() and "error" not in text.lower())
            if await action("performance_start_trace", {"reload": False}, lambda text, _: "tracing" in text.lower()):
                await value("document.title")
                await action("performance_stop_trace", {"filePath": str(trace)},
                             lambda text, _: trace.is_file() and trace.stat().st_size > 500 and "trace" in text.lower())
            await action("take_heapsnapshot", {"filePath": str(heap)}, lambda *_: heap.is_file() and heap.stat().st_size > 2000)
        await action("navigate_page", {"type": "url", "url": url + "/other"}, contains("/other"), "navigate-common")
        await action("navigate_page", {"type": "back"}, lambda text, _: url in text and "/other" not in text, "back-common")
        await action("close_page", {}, lambda text, _: url not in text and "page" in text.lower())


async def other(output, node, package, name, url, catalog, variant):
    root = output / ("service-" + name)
    root.mkdir(exist_ok=True)
    async with session(package_spec(node, package, root)) as client:
        suite = Suite(output, client, name, catalog, variant)
        await suite.initialize()
        if name == "mermaid":
            diagram = "flowchart LR\nInput --> Receipt"
            await suite.run("generate_mermaid_diagram", {"mermaid": diagram, "outputType": "mermaid"}, contains("Input --> Receipt"), "diagram-source")
            await suite.run("generate_mermaid_diagram", {"mermaid": diagram, "outputType": "svg"},
                            lambda text, _: "<svg" in text and "Receipt" in text, "diagram-svg")
        else:
            checks = [
                ("fetch_html", "/", "<h1>Fixture Delivery 73</h1>"),
                ("fetch_markdown", "/", "# Fixture Delivery 73"),
                ("fetch_readable", "/", "Independent audit sample text"),
                ("fetch_txt", "/plain.txt", "Alpha, beta, fixture 73"),
                ("fetch_json", "/receipt.json", '"accepted"'),
            ]
            for tool, route, content in checks:
                await suite.run(tool, {"url": url + route}, contains(content))
            public = "https://example.com/"
            for tool, marker in (("fetch_html", "<title>Example Domain</title>"), ("fetch_markdown", "Example Domain"),
                                 ("fetch_readable", "Example Domain"), ("fetch_txt", "Example Domain")):
                await suite.run(tool, {"url": public}, contains(marker), "public-page")
            await suite.run("fetch_json", {"url": "https://api.github.com/repos/modelcontextprotocol/modelcontextprotocol"},
                            contains('"full_name"'), "public-json")
            if "fetch_youtube_transcript" in catalog:
                record(output, "fetch:fetch_youtube_transcript", "loopback-fixture", "requires_youtube_sample", None)


async def run(output, node, packages, chrome, variant, selected):
    snapshot = json.loads((Path(__file__).parent / "mcp-snapshot.json").read_text(encoding="utf-8"))
    with closing(connect(output / "tool-quality.sqlite")) as db:
        active = {row[0] for row in db.execute("SELECT tool_key FROM full_targets WHERE origin='mcp'")}

    def catalog(name):
        return {tool["name"]: tool["inputSchema"] for tool in snapshot["servers"][name]["tools"]
                if name + ":" + tool["name"] in active}

    with website() as site:
        trials = {
            "playwright": lambda: play(output, node, packages / "@playwright/mcp", chrome, site, catalog("playwright"), variant),
            "chrome-devtools": lambda: devtools(output, node, packages / "chrome-devtools-mcp", chrome, site, catalog("chrome-devtools"), variant),
            "fetch": lambda: other(output, node, packages / "mcp-fetch-server", "fetch", site, catalog("fetch"), variant),
            "mermaid": lambda: other(output, node, packages / "mcp-mermaid", "mermaid", site, catalog("mermaid"), variant),
        }
        for name, result in zip(selected, await asyncio.gather(*(trials[n]() for n in selected), return_exceptions=True)):
            if isinstance(result, BaseException):
                print(json_text({"suite": name, "error": type(result).__name__, "detail": str(result)[:250]}), flush=True)
            else:
                print(json_text({"suite": name, "variant": variant, "complete": True}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("node", type=Path)
    parser.add_argument("packages", type=Path)
    parser.add_argument("chrome", type=Path)
    parser.add_argument("--variant", type=int, default=1)
    parser.add_argument("--suite", choices=("playwright", "chrome-devtools", "fetch", "mermaid"), action="append")
    args = parser.parse_args()
    asyncio.run(run(*(p.resolve(strict=True) for p in (args.output, args.node, args.packages, args.chrome)),
                    args.variant, args.suite or ["playwright", "chrome-devtools", "fetch", "mermaid"]))

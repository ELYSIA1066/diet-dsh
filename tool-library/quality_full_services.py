"""Run local graphics and service tools on isolated, synthetic inputs."""
import argparse
import asyncio
from contextlib import closing
import json
import os
from pathlib import Path
import re
import socket
import subprocess
from urllib.request import urlopen
from uuid import uuid4

from PIL import Image
from deployment import session
from quality_full_examples import package_spec
from quality_full_mcp import record
from quality_full_web import Suite, contains
from quality_scores import connect, json_text


def charts():
    categories = [{"category": "North", "value": 22}, {"category": "South", "value": 34}]
    series = [{"time": "Q1", "value": 22}, {"time": "Q2", "value": 34}]
    dimensions = [{"name": "Accuracy", "value": 70}, {"name": "Speed", "value": 55}, {"name": "Memory", "value": 84}]
    tree = {"name": "Totals", "value": 56, "children": [{"name": "North", "value": 22}, {"name": "South", "value": 34}]}
    return {
        "area": series, "line": series, "bar": categories, "pie": categories, "radar": dimensions,
        "scatter": [{"x": 1, "y": 73}, {"x": 2, "y": 51}],
        "sankey": [{"source": "Intake", "target": "Ready", "value": 16}, {"source": "Intake", "target": "Hold", "value": 5}],
        "funnel": categories, "gauge": dimensions[:1], "treemap": tree["children"], "sunburst": [tree],
        "heatmap": [{"x": "Mon", "y": "AM", "value": 12}, {"x": "Tue", "y": "PM", "value": 18}],
        "candlestick": [{"date": day, "open": 15, "high": 22, "low": 13, "close": 18, "volume": 73}
                        for day in ("2026-01-01", "2026-01-02")],
        "boxplot": [{"category": label, "value": n} for label in ("North", "South") for n in (1, 3, 5, 7, 9)],
        "graph": {"nodes": [{"id": "a", "name": "North"}, {"id": "b", "name": "South"}],
                   "edges": [{"source": "a", "target": "b"}]},
        "parallel": [{"name": "North", "values": [22, 34]}, {"name": "South", "values": [45, 26]}],
        "tree": tree,
    }


async def echarts(output, node, package, catalog):
    root = output / "service-echarts"
    root.mkdir(exist_ok=True)
    async with session(package_spec(node, package, root)) as client:
        suite = Suite(output, client, "echarts", catalog, 1)
        await suite.initialize()

        def svg(text, response):
            texts = [text]
            for part in response.content:
                if part.type == "resource" and getattr(part.resource, "text", None):
                    texts.append(part.resource.text)
            data = "".join(texts)
            return "<svg" in data and "Fixture 73" in data and ("path" in data or "rect" in data)

        for kind, data in charts().items():
            args = {"data": data, "title": "Fixture 73", "width": 480, "height": 360, "outputType": "svg"}
            if kind == "parallel":
                args["dimensions"] = ["Stock", "Price"]
            await suite.run("generate_" + kind + "_chart", args, svg)
        options = {"title": {"text": "Fixture 73"}, "xAxis": {"type": "category", "data": ["North", "South"]},
                   "yAxis": {"type": "value"}, "series": [{"data": [22, 34], "type": "bar"}]}
        await suite.run("generate_echarts", {"echartsOption": json_text(options), "width": 480, "height": 360,
                                            "outputType": "svg"}, svg)


async def schema(output, node, package, catalog):
    root = output / "service-schemasketch"
    root.mkdir(exist_ok=True)
    # Syntax validation and the guide run entirely within the installed package.
    spec = package_spec(node, package, root, {"SCHEMASKETCH_API_BASE": "http://127.0.0.1:1"})
    async with session(spec) as client:
        suite = Suite(output, client, "schemasketch", catalog, 1)
        await suite.initialize()
        await suite.run("get_dbml_syntax_guide", {}, lambda text, _: "Table " in text and "Ref:" in text)
        code = "Table batch {\n  id int [pk]\n}\nTable file {\n  id int [pk]\n  batch_id int\n}\nRef: file.batch_id > batch.id\n"
        await suite.run("validate_dbml", {"dbml_source": code}, lambda text, _: '"syntax_errors":[]' in re.sub(r"\s", "", text)
                        and "batch_id" in text and '"refs"' in text, "valid-foreign-key")
        bad = code.replace("batch.id\n", "batch.unknown\n")
        await suite.run("validate_dbml", {"dbml_source": bad}, lambda text, _: "unknown" in text and
                        '"warnings":[]' not in re.sub(r"\s", "", text), "dangling-foreign-key")


async def docker(output, node, package, catalog):
    root = output / "service-docker"
    root.mkdir(exist_ok=True)
    container = "dsh-tool-audit-" + uuid4().hex[:12]
    start = await asyncio.create_subprocess_exec("docker", "run", "-d", "--pull=never", "--rm", "--network=none", "--read-only",
        "--name", container, "node:24-bookworm-slim", "sleep", "120", stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    _stdout, _stderr = await asyncio.wait_for(start.communicate(), timeout=18)
    if start.returncode != 0:
        record(output, "docker:run_command", "isolated_container", "isolated_docker_fixture_unavailable", None)
        return
    try:
        spec = package_spec(node, package, root, {"ALLOWED_CONTAINERS": "audit:" + container, "DEFAULT_SERVICE": "audit"})
        async with session(spec) as client:
            suite = Suite(output, client, "docker", catalog, 1)
            await suite.initialize()
            await suite.run("run_command", {"service": "audit", "command": "printf '%s\\n' 'Counter 73'"},
                            lambda text, _: "Counter 73" in text and "Exit code: 0" in text)
    finally:
        stopped = await asyncio.create_subprocess_exec("docker", "stop", "-t", "0", container, stdout=asyncio.subprocess.DEVNULL,
                                                    stderr=asyncio.subprocess.DEVNULL,
                                                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        await asyncio.wait_for(stopped.wait(), timeout=12)


def endpoint_ready(url):
    try:
        with urlopen(url + "/object_info/EmptyImage", timeout=1) as reply:
            return "EmptyImage" in json.load(reply)
    except OSError:
        return False


async def comfy(output, comfy_root, wrapper, catalog, *, fixture=None, variant=1):
    root = fixture or output / "service-comfy"
    root.mkdir(exist_ok=fixture is None)
    for name in ("output", "home", "input", "tmp", "user"):
        (root / name).mkdir(exist_ok=True)
    with socket.socket() as reservation:
        reservation.bind(("127.0.0.1", 0))
        port = reservation.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    env = {"USERPROFILE": str(root / "home"), "APPDATA": str(root / "home"), "LOCALAPPDATA": str(root / "home"),
           "PYTHONIOENCODING": "utf-8", "COMFY_LOCAL_URL": url, "COMFYUI_URL": url,
           "COMFY_BIN": str(wrapper / ".venv/Scripts/comfy.exe"), "NO_TELEMETRY": "1", "DO_NOT_TRACK": "1",
           "XDG_CONFIG_HOME": str(root / "home"), "XDG_DATA_HOME": str(root / "home"), "TEMP": str(root / "tmp")}
    with (root / "backend.log").open("wb") as diagnostic:
        backend = await asyncio.create_subprocess_exec(str(comfy_root / ".venv/Scripts/python.exe"), "-B", str(comfy_root / "main.py"),
            "--base-directory", str(root), "--listen", "127.0.0.1", "--port", str(port), "--cpu", "--disable-auto-launch",
            "--offline", "--disable-all-custom-nodes", cwd=root, env=os.environ | env, stdout=diagnostic, stderr=diagnostic,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    try:
        for _ in range(37):
            if await asyncio.to_thread(endpoint_ready, url):
                break
            if backend.returncode is not None:
                raise RuntimeError("Local CPU ComfyUI failed to initialize")
            await asyncio.sleep(0.7)
        else:
            raise RuntimeError("Local CPU ComfyUI did not expose the built-in fixture node")
        spec = {"command": str(wrapper / ".venv/Scripts/python.exe"), "args": ["-B", "-m", "comfy_mcp.server"], "cwd": str(root), "env": env}
        api = root / "synthetic.json"
        width, height = 32 + 32 * variant, 64
        api.write_text(json_text({"1": {"class_type": "EmptyImage", "inputs": {"width": width, "height": height, "batch_size": 1, "color": 0x123456}},
            "2": {"class_type": "SaveImage", "inputs": {"images": ["1", 0], "filename_prefix": "audit_fixture"}}}), encoding="utf-8")
        ui = root / "notes.json"
        ui.write_text(json_text({"version": 0.4, "last_node_id": 1, "last_link_id": 0, "links": [],
            "nodes": [{"id": 1, "type": "Note", "widgets_values": ["Synthetic Fixture note 73"]}]}), encoding="utf-8")
        async with session(spec) as client:
            suite = Suite(output, client, "comfyui", catalog, variant)
            await suite.initialize()
            await suite.run("discover", {"schemas_only": True}, lambda text, _:
                            '"command_schemas"' in text and '"comfy env"' in text and '"comfy run"' in text)
            await suite.run("which", {}, contains("comfy"))
            await suite.run("list_workflow_notes", {"workflow_path": str(ui)}, contains("Synthetic Fixture note 73"))
            await suite.run("list_workflow_slots", {"workflow_path": str(ui)}, contains("slots"))
            await suite.run("nodes", {"action": "get", "name": "EmptyImage"}, lambda text, _:
                            all(field in text for field in ("EmptyImage", "width", "height", "batch_size", "IMAGE")), "live-empty-image-schema")
            await suite.run("validate_workflow", {"workflow_path": str(api)},
                            lambda text, _: '"valid":true' in re.sub(r"\s", "", text))

            def pixels(_text, _response):
                samples = sorted((root / "output").glob("audit_fixture_*.png"))
                if not samples:
                    return False
                with Image.open(samples[-1]) as image:
                    return image.size == (width, height) and image.convert("RGB").getpixel((10, 10)) == (18, 52, 86)

            await suite.run("run_workflow", {"workflow_path": str(api), "timeout_seconds": 20, "confirm_spend": False, "wait": True},
                            pixels, "cpu-pixel-output")
            await suite.run("system_stats", {}, lambda text, _: "ram" in text.lower() and "cpu" in text.lower())
            if fixture is not None:
                await comfy_artifacts(suite, root, url, variant)
    finally:
        if backend.returncode is None:
            backend.terminate()
            await backend.wait()


async def comfy_artifacts(suite, root, url, variant):
    def same_target(text, _reply):
        info = json.loads(text)
        server = info.get("server") or {}
        return server.get("running") is True and server.get("url", "").rstrip("/") == url

    await suite.run("server_info", {}, same_target, "isolated-running-server")
    images = sorted((root / "output").glob("audit_fixture_*.png"))
    if images:
        reference = images[-1]
        with urlopen(url + "/history", timeout=2) as reply:
            history = json.load(reply)
        prompt_id = next((key for key, run in history.items() if any(
            img.get("filename") == reference.name for node in run.get("outputs", {}).values() for img in node.get("images", []))), None)
        if prompt_id:
            await suite.run("job", {"action": "status", "prompt_id": prompt_id}, lambda text, _:
                            reference.name in text and re.search(r'"status"\s*:\s*"(?:completed|success|succeeded)"', text), "completed-image-job")
            copied = root / "readback"

            def byte_identical_copy(_text, _reply):
                files = list(copied.glob("*.png"))
                return len(files) == 1 and files[0].read_bytes() == reference.read_bytes()

            await suite.run("fetch_outputs", {"prompt_id": prompt_id, "out_dir": str(copied)}, byte_identical_copy, "persisted-output-copy")
        source = root / f"upload-sample-{variant}.png"
        source.write_bytes(reference.read_bytes())
        imported = root / "input" / source.name
        await suite.run("upload_file", {"paths": [str(source)]}, lambda _, _reply:
                        imported.is_file() and imported.read_bytes() == source.read_bytes(), "isolated-input-pixels")

    document = root / "editable.json"
    initial_width = 128 + 32 * variant
    widgets = [initial_width, 64, 1]
    node = {"id": 1, "type": "EmptyLatentImage", "pos": [10, 10], "size": [280, 104], "flags": {}, "order": 0,
            "mode": 0, "inputs": [], "outputs": [{"name": "LATENT", "type": "LATENT", "links": []}],
            "properties": {"Node name for S&R": "EmptyLatentImage"}, "widgets_values": widgets}
    document.write_text(json_text({"version": 0.4, "last_node_id": 1, "last_link_id": 0, "links": [], "nodes": [node]}), encoding="utf-8")

    def widgets_in(path):
        return json.loads(path.read_text(encoding="utf-8"))["nodes"][0]["widgets_values"]

    await suite.run("list_workflow_slots", {"workflow_path": str(document)}, lambda text, _:
                    all(address in text for address in ('1.width', '1.height', '1.batch_size')) and str(initial_width) in text, "editable-size-slots")
    new_width = initial_width + 32
    await suite.run("set_workflow_slot", {"workflow_path": str(document), "overrides": [{"address": "1.width", "value": new_width}], "stdout": False},
                    lambda _, _reply: widgets_in(document) == [new_width, 64, 1], "persisted-width-change")
    variants = root / "variants"
    variants.mkdir()
    baseline = document.read_bytes()

    def variant_artifacts(_text, _reply):
        actual = sorted(tuple(widgets_in(file)) for file in variants.glob("*.json"))
        return document.read_bytes() == baseline and actual == [(192, 80, 1), (256, 112, 1)]

    await suite.run("vary_workflow", {"workflow_path": str(document), "out_dir": str(variants), "slots": [
                    {"address": "1.width", "values": [192, 256]}, {"address": "1.height", "values": [80, 112]}]},
                    variant_artifacts, "two-saved-workflow-variants")


async def run(output, node, packages, browser_packages, comfy_root, wrapper, *, comfy_fixtures=None):
    snapshot = json.loads((Path(__file__).parent / "mcp-snapshot.json").read_text(encoding="utf-8"))["servers"]
    with closing(connect(output / "tool-quality.sqlite")) as db:
        active = {row[0] for row in db.execute("SELECT tool_key FROM full_targets WHERE origin='mcp'")}

    def catalog(name):
        return {r["name"]: r["inputSchema"] for r in snapshot[name]["tools"] if f"{name}:{r['name']}" in active}

    if comfy_fixtures is not None:
        for variant in (1, 2):
            await comfy(output, comfy_root, wrapper, catalog("comfyui"), fixture=comfy_fixtures / f"cpu-{variant}", variant=variant)
            print(json_text({"suite": "comfyui", "variant": variant, "complete": True}), flush=True)
        return

    jobs = {
        "docker": docker(output, node, packages / "mcp-server-docker", catalog("docker")),
        "echarts": echarts(output, node, packages / "mcp-echarts", catalog("echarts")),
        "schemasketch": schema(output, node, browser_packages / "schemasketch-mcp-server", catalog("schemasketch")),
        "comfyui": comfy(output, comfy_root, wrapper, catalog("comfyui")),
    }
    for name, result in zip(jobs, await asyncio.gather(*jobs.values(), return_exceptions=True)):
        if isinstance(result, BaseException):
            print(json_text({"suite": name, "error": type(result).__name__, "detail": str(result)[:175]}), flush=True)
        else:
            print(json_text({"suite": name, "complete": True}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for param in ("output", "node", "packages", "browser_packages", "comfy_root", "wrapper"):
        parser.add_argument(param, type=Path)
    parser.add_argument("--comfy-fixtures", type=Path)
    args = parser.parse_args()
    params = vars(args)
    fixture = params.pop("comfy_fixtures")
    if fixture is not None:
        fixture = fixture.resolve()
        fixture.mkdir(parents=True)
    asyncio.run(run(*(path.resolve(strict=True) for path in params.values()), comfy_fixtures=fixture))

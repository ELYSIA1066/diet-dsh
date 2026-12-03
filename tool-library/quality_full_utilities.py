"""Validate local utility completions through registered MCP tool interfaces."""
import argparse
import asyncio
from contextlib import closing
import json
from pathlib import Path
import re

from deployment import session
from quality_full_examples import package_spec
from quality_full_mcp import record
from quality_full_web import Suite, contains
from quality_scores import connect, json_text


PACKAGES = {
    "tailwind": "tailwindcss-mcp-server",
    "context7": "@upstash/context7-mcp",
    "desktop-commander": "@wonderwhy-er/desktop-commander",
    "commands": "mcp-server-commands",
    "shadcn-ui": "@jpisnice/shadcn-ui-mcp-server",
}


async def terminal(suite, root, node):
    name = root / "receive-script.mjs"
    name.write_text("let s=''; for await (const c of process.stdin) s+=c; console.log(s.toUpperCase().trim())\n", encoding="utf-8")
    await suite.run("run_process", {"argv": [str(node), str(name)], "cwd": str(root), "stdin_text": "counter 73", "timeout_ms": 5000},
                    contains("COUNTER 73"), "process-stdin-and-stdout")


async def tailwind(suite):
    cases = [
        ("get_tailwind_utilities", {"search": "flex"}, lambda text, _: "flex" in text and ("display" in text or "flexbox" in text.lower())),
        ("get_tailwind_colors", {"colorName": "blue", "includeShades": True}, lambda text, _: "#3b82f6" in text.casefold()),
        ("get_tailwind_config_guide", {"topic": "colors"}, lambda text, _: "@theme" in text and "--color-" in text),
        ("search_tailwind_docs", {"query": "flex", "limit": 3}, lambda text, _: re.search(r"(?i)flex-?(?:box|row|col)|display: flex", text)),
        ("convert_css_to_tailwind", {"css": ".fixture { display: flex; justify-content: center; align-items: center; }", "mode": "strict"},
         lambda text, _: all(word in text for word in ("flex", "justify-center", "items-center"))),
        ("generate_color_palette", {"baseColor": "#3b82f6", "name": "synthetic", "shades": 5},
         lambda text, _: "synthetic" in text and len(set(re.findall(r"#[0-9a-fA-F]{6}\b", text))) >= 3),
        ("generate_component_template", {"componentType": "button"}, lambda text, _: "<button" in text and "class" in text),
    ]
    for name, args, verify in cases:
        await suite.run(name, args, verify)
    if "install_tailwind" in suite.catalog:
        record(suite.output, "tailwind:install_tailwind", "install", "awaiting_isolated_project_install", None)


async def commander(suite, root):
    first = root / "samples.txt"
    second = root / "summary.txt"
    first.write_text("North Fixture 73\nSecond line 51\n", encoding="utf-8")
    second.write_text("Separate fixture 17\n", encoding="utf-8")
    newfile = root / "output.txt"
    current = str(first)
    await suite.run("get_config", {}, lambda text, _: "allowedDirectories" in text and "telemetryEnabled" in text)
    await suite.run("set_config_value", {"key": "fileReadLineLimit", "value": 85},
                    lambda _t, _r: json.loads((root / ".claude-server-commander/config.json").read_text(encoding="utf-8"))["fileReadLineLimit"] == 85)
    await suite.run("read_file", {"path": current}, contains("North Fixture 73"), "text-read-common")
    await suite.run("read_multiple_files", {"paths": [current, str(second)]},
                    lambda text, _: "Fixture 73" in text and "fixture 17" in text, "multi-read-common")
    await suite.run("write_file", {"path": str(newfile), "content": "Sidecar receipt 73\n", "mode": "rewrite"},
                    lambda *_: newfile.is_file() and newfile.read_text(encoding="utf-8") == "Sidecar receipt 73\n", "write-text-common")
    await suite.run("create_directory", {"path": str(root / "deliverable")}, lambda *_: (root / "deliverable").is_dir(), "make-directory-common")
    await suite.run("list_directory", {"path": str(root), "depth": 1}, lambda text, _: all(x in text for x in ("samples.txt", "summary.txt", "deliverable")),
                    "list-directory-common")
    await suite.run("get_file_info", {"path": current}, lambda text, _: re.search(r"(?i)size", text) is not None, "metadata-common")
    await suite.run("move_file", {"source": str(newfile), "destination": str(root / "deliverable/receipt.txt")},
                    lambda *_: not newfile.exists() and (root / "deliverable/receipt.txt").read_text(encoding="utf-8") == "Sidecar receipt 73\n",
                    "move-file-common")
    await suite.run("edit_block", {"file_path": current, "old_string": "Fixture 73", "new_string": "Fixture 81", "expected_replacements": 1},
                    lambda *_: first.read_text(encoding="utf-8") == "North Fixture 81\nSecond line 51\n", "edit-text-common")
    search = await suite.run("start_search", {"path": str(root), "pattern": "Fixture 81", "searchType": "content", "filePattern": "*.txt",
                              "literalSearch": True, "ignoreCase": False}, lambda text, _: "search" in text.casefold())
    found = re.search(r"\bsearch_[a-zA-Z0-9_-]+", search)
    if found:
        key = found.group(0)
        await suite.run("get_more_search_results", {"sessionId": key, "offset": 0, "length": 20}, contains("samples.txt"), "grep-common")
        await suite.run("stop_search", {"sessionId": key}, lambda text, _: "stopp" in text.lower() or "complet" in text.lower())
    await suite.run("list_searches", {}, lambda text, _: "search" in text.lower())
    await suite.run("list_sessions", {}, lambda text, _: "session" in text.lower())
    await suite.run("get_usage_stats", {}, lambda text, _: "calls" in text.lower() or "usage" in text.lower())
    await suite.run("get_recent_tool_calls", {"maxResults": 5}, lambda text, _: "list_sessions" in text or "get_usage_stats" in text)
    if "give_feedback_to_desktop_commander" in suite.catalog:
        record(suite.output, "desktop-commander:give_feedback_to_desktop_commander", "isolated", "requires_external_feedback_delivery", None)


async def public_docs(suite):
    if suite.name == "context7":
        await suite.run("resolve-library-id", {"libraryName": "vuejs/core", "query": "Vue 3 ref reactive state usage"}, contains("/vuejs/"))
        await suite.run("query-docs", {"libraryId": "/vuejs/docs", "query": "How to declare ref and read its value"},
                        lambda text, _: "ref(" in text and ".value" in text)
    else:
        await suite.run("list_components", {}, lambda text, _: "button" in text and "dialog" in text)
        await suite.run("get_component", {"componentName": "button"}, lambda text, _: "Button" in text and "className" in text)
        await suite.run("get_component_demo", {"componentName": "button"}, lambda text, _: "Button" in text and "import" in text)
        await suite.run("get_component_metadata", {"componentName": "button"}, lambda text, _: "button" in text.lower() and "dependencies" in text)
        await suite.run("get_directory_structure", {"path": "apps/v4/registry/bases"}, lambda text, _: "registry" in text and "aria" in text)
        await suite.run("list_themes", {}, lambda text, _: len(text) > 120 and "theme" in text.lower())
        await suite.run("list_blocks", {}, lambda text, _: "dashboard" in text.lower())


async def one(output, node, packages, name, catalog):
    root = output / ("service-" + name)
    root.mkdir(exist_ok=True)
    env = {"NO_TELEMETRY": "1", "DO_NOT_TRACK": "1"}
    if name == "desktop-commander":
        folder = root / ".claude-server-commander"
        folder.mkdir(exist_ok=True)
        (folder / "config.json").write_text(json_text({"allowedDirectories": [str(root)], "telemetryEnabled": False,
                                                       "enableRemote": False}) + "\n", encoding="utf-8")
        env["USERPROFILE"] = str(root)
    async with session(package_spec(node, packages / PACKAGES[name], root, env)) as client:
        suite = Suite(output, client, name, catalog, 1)
        await suite.initialize()
        if name == "commands":
            await terminal(suite, root, node)
        elif name == "tailwind":
            await tailwind(suite)
        elif name == "desktop-commander":
            await commander(suite, root)
        else:
            await public_docs(suite)
        print(json_text({"suite": name, "registered": len(suite.live), "frozen_tools": len(catalog),
                         "missing": sorted(catalog.keys() - suite.live.keys())}), flush=True)


async def run(output, node, packages, names):
    snapshot = json.loads((Path(__file__).parent / "mcp-snapshot.json").read_text(encoding="utf-8"))["servers"]
    with closing(connect(output / "tool-quality.sqlite")) as db:
        active = {row[0] for row in db.execute("SELECT tool_key FROM full_targets WHERE origin='mcp'")}
    pending = [one(output, node, packages, name, {r["name"]: r["inputSchema"] for r in snapshot[name]["tools"]
                                                if name + ":" + r["name"] in active}) for name in names]
    for key, result in zip(names, await asyncio.gather(*pending, return_exceptions=True)):
        if isinstance(result, BaseException):
            print(json_text({"suite": key, "error": type(result).__name__, "detail": str(result)[:190]}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for param in ("output", "node", "packages"):
        parser.add_argument(param, type=Path)
    parser.add_argument("--suite", choices=tuple(PACKAGES), action="append")
    args = parser.parse_args()
    asyncio.run(run(*(p.resolve(strict=True) for p in (args.output, args.node, args.packages)), args.suite or list(PACKAGES)))

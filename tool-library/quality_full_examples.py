"""Exercise approved public MCP examples on fresh fixtures and verify real outputs."""
import argparse
import asyncio
import base64
from contextlib import asynccontextmanager, closing
from datetime import timedelta
from gzip import decompress
import json
from pathlib import Path
import re

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from deployment import session
from quality_full_mcp import call, filesystem, memory, record
from quality_scores import connect, json_text


def package_spec(node, package, root, env=None):
    manifest = json.loads((package / "package.json").read_text(encoding="utf-8"))
    binary = manifest["bin"]
    executable = binary if isinstance(binary, str) else next(iter(binary.values()))
    file = (package / executable).resolve(strict=True)
    if not file.is_relative_to(package):
        raise ValueError("Runtime binary must be inside its package")
    return {"command": str(node), "args": [str(file)], "cwd": str(root), "env": env or {}}


def payload(reply, text):
    known = getattr(reply, "structuredContent", None)
    if isinstance(known, dict):
        return known
    try:
        return json.loads(text)
    except ValueError:
        return {}


@asynccontextmanager
async def notified(spec, received):
    async def handler(message):
        method = getattr(getattr(message, "root", None), "method", None)
        if method:
            received.append(method)
    async with stdio_client(StdioServerParameters(**spec)) as (incoming, outgoing):
        async with ClientSession(incoming, outgoing, message_handler=handler) as client:
            await client.initialize()
            yield client


async def everything(output, node, package, active):
    root = output / "service-everything"
    root.mkdir()
    spec = package_spec(node, package, root, {"DSH_AUDIT_FIXTURE": "example-marker-73"})
    notifications = []
    async with notified(spec, notifications) as client:
        definitions = {row.name for row in (await client.list_tools()).tools}
        prefix = "everything:"
        # Each verifier refers to positive fixture behavior or a concrete notification/output.
        def tagged_png(response, _text):
            return any(part.type == "image" and base64.b64decode(part.data).startswith(b"\x89PNG")
                       for part in response.content)

        def archive(response, _text):
            for part in response.content:
                if part.type == "resource" and getattr(part.resource, "blob", None):
                    return decompress(base64.b64decode(part.resource.blob)) == b"Fixture 73"
            return False

        checks = [
            ("echo", {"message": "Synthetic marker 73"}, lambda _, t: "Synthetic marker 73" in t),
            ("get-sum", {"a": 17, "b": 9}, lambda _, t: re.search(r"\b26\b", t) is not None),
            ("get-annotated-message", {"messageType": "success", "includeImage": False},
             lambda r, t: bool(r.content) and "success" in t.casefold() and any(getattr(x, "annotations", None) for x in r.content)),
            ("get-env", {}, lambda _, t: "DSH_AUDIT_FIXTURE" in t and "example-marker-73" in t),
            ("get-header-params", {"region": "us-east-1", "repeat": 1}, lambda _, t: "us-east-1" in t),
            ("get-resource-links", {"count": 2}, lambda r, _: sum(p.type == "resource_link" for p in r.content) == 2),
            ("get-resource-reference", {"resourceType": "Text", "resourceId": 1},
             lambda r, _: any(p.type == "resource" and bool(getattr(p.resource, "text", None)) for p in r.content)),
            ("get-structured-content", {"location": "Chicago"}, lambda r, t: set(payload(r, t)) >= {"temperature", "conditions", "humidity"}),
            ("get-tiny-image", {}, tagged_png),
            ("gzip-file-as-resource", {"name": "fixture.txt", "data": "data:text/plain;base64,Rml4dHVyZSA3Mw==", "outputType": "resource"}, archive),
            ("trigger-list-changed", {"list": "tools"}, lambda _r, t: "tools" in t.casefold()),
            ("trigger-log-messages", {}, lambda _r, t: "log" in t.casefold()),
            ("trigger-long-running-operation", {"duration": 1, "steps": 2},
             lambda _r, t: "complete" in t.casefold() and "2" in t),
            ("toggle-simulated-logging", {}, lambda _r, t: "logging" in t.casefold()),
            ("toggle-subscriber-updates", {}, lambda _r, t: "subscrib" in t.casefold()),
        ]
        for name, args, verify in checks:
            if prefix + name in active:
                if name in definitions:
                    await call(output, client, "everything", name, args, verify)
                else:
                    record(output, prefix + name, "isolated-service-v1", "tool_missing_from_live_catalogue", None)
        # Resource updates require a valid resource URI from this very session.
        name = "trigger-resource-update"
        if prefix + name in active and name in definitions:
            resources = (await client.list_resources()).resources
            if resources:
                resource = str(resources[0].uri)
                await client.subscribe_resource(resources[0].uri)
                before = notifications.count("notifications/resources/updated")
                await call(output, client, "everything", name, {"uri": resource},
                           lambda *_: notifications.count("notifications/resources/updated") > before)
            else:
                record(output, prefix + name, "isolated-service-v1", "resource_fixture_unavailable", None)


async def thinking(output, node, package, server, active):
    root = output / ("service-" + server)
    root.mkdir()
    async with session(package_spec(node, package, root)) as client:
        granted = {item.name for item in (await client.list_tools()).tools}
        if server == "sequential-thinking":
            name = "sequentialthinking"
            args = {"thought": "Validate a neutral work sample, result 73.", "thoughtNumber": 1,
                    "totalThoughts": 1, "nextThoughtNeeded": False}
            if name in granted and f"{server}:{name}" in active:
                await call(output, client, server, name, args,
                           lambda r, t: payload(r, t).get("thoughtNumber") == 1 and
                           payload(r, t).get("nextThoughtNeeded") is False)
        else:
            name = "sequentialthinking_tools"
            args = {"session_id": "synthetic-session", "thought": "Benchmark artifact marker 73.",
                    "thought_number": 1, "total_thoughts": 1, "next_thought_needed": False}
            for name, values, verify in [
                (name, args, lambda _, t: "73" in t or "thought" in t.casefold()),
                ("get_thinking_history", {"session_id": "synthetic-session"}, lambda _, t: "73" in t),
                ("clear_thinking_history", {"session_id": "synthetic-session"}, lambda _, t: "clear" in t.casefold()),
            ]:
                if name in granted and f"{server}:{name}" in active:
                    await call(output, client, server, name, values, verify)


async def run(output, node, official, third_party, fs_package):
    with closing(connect(output / "tool-quality.sqlite")) as db:
        active = {row[0] for row in db.execute("SELECT tool_key FROM full_targets WHERE origin='mcp'")}
    trials = [
        filesystem(output, node, fs_package, active, "service-filesystem-recheck"),
        memory(output, node, official / "server-memory", active, "service-memory-recheck"),
        everything(output, node, official / "server-everything", active),
        thinking(output, node, official / "server-sequential-thinking", "sequential-thinking", active),
        thinking(output, node, third_party / "mcp-sequentialthinking-tools", "seqthinking-tools", active),
    ]
    for result in await asyncio.gather(*trials, return_exceptions=True):
        if isinstance(result, BaseException):
            print(json_text({"suite_error": type(result).__name__, "detail": str(result)[:300]}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    for name in ("node", "official", "third-party", "filesystem"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    asyncio.run(run(args.output.resolve(strict=True), args.node.resolve(strict=True),
                    args.official.resolve(strict=True), args.third_party.resolve(strict=True),
                    args.filesystem.resolve(strict=True)))

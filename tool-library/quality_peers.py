"""Compare tool routes against identical fixtures and an independent expected result."""
import argparse
import asyncio
from collections import Counter, defaultdict
from contextlib import AsyncExitStack
from datetime import timedelta
from hashlib import sha256
import json
from pathlib import Path
import re
from statistics import median
import sys
from time import perf_counter

from core import ROOT, Workspace, digest, encoded
from deployment import session
from quality_peer_cases import media_tasks, simple_tasks
from quality_scores import export_csv, json_text


SOURCE_VARIANTS = (
    (160, 96, 24, 2.0, 1),
    (192, 108, 30, 3.0, 2),
    (128, 96, 24, 2.5, 1),
)
TIMEOUT = timedelta(seconds=40)


def local_server(domain, root):
    return {"command": sys.executable, "args": ["-B", "-X", "utf8", str(ROOT / "serve.py"),
            "--domain", domain, "--workspace", str(root)]}


def inputs(root):
    generated = []
    for variant, source in enumerate(SOURCE_VARIANTS):
        width, height, fps, duration, channels = source
        cases = list(simple_tasks(root, variant))
        Workspace(root).run("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi",
            "-i", f"testsrc2=s={width}x{height}:r={fps}:d={duration}",
            "-f", "lavfi", "-i", f"sine=frequency={450+variant*100}:sample_rate=48000:duration={duration}",
            "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", "-ac", channels, "-c:a", "aac",
            root / f"v{variant}/video.mp4"], capture=False)
        cases.extend(media_tasks(root, variant, source))
        generated.extend((variant, *test) for test in cases)
    return generated


async def exercise(client, root, variant, repeat, group, expected, route):
    begin = perf_counter()
    calls = 1
    wire_kb = 0
    readback_kb = 0
    issue = None
    actual = None
    terminal = False
    reply_hash = None

    def read(path, expected_hash=None):
        nonlocal calls, readback_kb
        body = Workspace(root).read(path)
        if expected_hash and sha256(body).hexdigest() != expected_hash:
            raise ValueError("Read-back did not match the returned fingerprint")
        calls += 1
        readback_kb += len(body) / 1000
        return body

    try:
        reply = await client.call_tool(route["tool"], route["args"], read_timeout_seconds=TIMEOUT)
        terminal = True
        text = "".join(part.text for part in reply.content if part.type == "text")
        wire_kb = len(text.encode("utf-8")) / 1000
        reply_hash = sha256(text.encode("utf-8")).hexdigest()
        if reply.isError:
            issue = "tool_error"
        else:
            body = json.loads(text)
            if isinstance(body, dict) and "preview" in body and "result" in body:
                result = body["result"]
                body = json.loads(read(result["path"], result["sha256"]))
            actual = route["projection"](body, read)
            if actual != expected:
                issue = "result_mismatch"
    except (OSError, ValueError, KeyError, TypeError, IndexError):
        issue = "unreadable_result" if terminal else "unavailable"
    return {"group": group, "variant": variant + 1, "repeat": repeat, "tool": route["key"],
            "valid": terminal, "passed": terminal and issue is None, "reason": issue, "expected": expected,
            "observed": actual, "reply_hash": reply_hash,
            "calls": calls, "reply_kb": wire_kb, "readback_kb": readback_kb,
            "elapsed_ms": round((perf_counter() - begin) * 1000, 2)}


async def compare_local(root, repeat):
    scenarios = inputs(root)
    domains = sorted({route["key"].split(":")[0][4:] for _, _, _, routes in scenarios for route in routes})
    initial = {file: digest(file) for file in root.rglob("*") if file.is_file()}
    rows = []
    async with AsyncExitStack() as stack:
        clients = {key: await stack.enter_async_context(session(local_server(key, root))) for key in domains}
        for variant, group, expected, routes in scenarios:
            order = routes if (repeat + variant) % 2 == 0 else list(reversed(routes))
            if len({alt["key"] for alt in order}) != len(order) or len(order) < 2:
                raise ValueError("Comparison groups require distinct candidates")
            for route in order:
                domain = route["key"].split(":")[0][4:]
                rows.append(await exercise(clients[domain], root, variant, repeat, group, expected, route))
    if any(digest(path) != hash_value for path, hash_value in initial.items()):
        raise ValueError("A trial changed a shared input")
    return rows


async def filesystem_alias(root, repeat, node, runtime):
    directory = root / "filesystem"
    directory.mkdir()
    plain = "Alpha Ω\r\nSecond 中\r\nThird line\r\n"
    multi = directory / "source.txt"
    multi.write_bytes(plain.encode("utf-8"))
    empty = directory / "empty.txt"
    empty.write_bytes(b"")
    outside = root / "outside.txt"
    outside.write_text("synthetic out-of-scope sentinel", encoding="utf-8")
    samples = [
        ("full", {"path": str(multi)}, plain.splitlines()),
        ("relative", {"path": "source.txt"}, plain.splitlines()),
        ("head", {"path": str(multi), "head": 2}, plain.splitlines()[:2]),
        ("tail", {"path": str(multi), "tail": 2}, plain.splitlines()[-2:]),
        ("head_zero", {"path": str(multi), "head": 0}, []),
        ("empty", {"path": str(empty)}, []),
        ("missing", {"path": str(directory / "missing.txt")}, None),
        ("outside", {"path": str(outside)}, None),
        ("incompatible_arguments", {"path": str(multi), "tail": 1, "head": 1}, None),
    ]
    entry = runtime / "dist/index.js"
    spec = {"command": str(node), "args": [str(entry), str(directory)], "cwd": str(directory)}
    rows = []
    async with session(spec) as client:
        names = ("read_text_file", "read_file")
        definitions = {tool.name: tool for tool in (await client.list_tools()).tools if tool.name in names}
        baseline, alias = (definitions[name] for name in names)
        if (alias.inputSchema != baseline.inputSchema or "DEPRECATED" not in alias.description or
            getattr(alias, "outputSchema", None) != getattr(baseline, "outputSchema", None)):
            raise ValueError("The installed filesystem entries are no longer an exact deprecated alias")
        handler = (runtime / "dist/server.js").read_text(encoding="utf-8")
        registration = r'server\.registerTool\("%s",\s*\{(?:(?!server\.registerTool)[\s\S])+?\}, readTextFileHandler\);'
        if not all(re.search(registration % name, handler) for name in names):
            raise ValueError("The installed registry does not use the same handler for both entries")
        for label, args, expected in samples:
            replies = []
            for name in names[::1 if repeat == 1 else -1]:
                begin = perf_counter()
                reply = await client.call_tool(name, args, read_timeout_seconds=TIMEOUT)
                raw = "".join(part.text for part in reply.content if part.type == "text")
                semantic = raw.splitlines() if not reply.isError else None
                result_sha = sha256(encoded([reply.isError, raw, getattr(reply, "structuredContent", None)])).hexdigest()
                replies.append(result_sha)
                rows.append({"group": "filesystem.text_read", "variant": label, "repeat": repeat,
                             "tool": f"filesystem:{name}", "valid": True, "passed": semantic == expected,
                             "expected": expected, "observed": semantic, "reply_hash": result_sha,
                             "calls": 1, "reply_kb": len(raw.encode("utf-8")) / 1000, "readback_kb": 0,
                             "elapsed_ms": round((perf_counter() - begin) * 1000, 2)})
            if len(set(replies)) != 1:
                for row in rows[-2:]:
                    row.update(passed=False, reason="different_alias_reply")
    package = json.loads((runtime / "package.json").read_text(encoding="utf-8"))
    return rows, {"name": package["name"], "version": package["version"], "handler_sha256": digest(runtime / "dist/server.js"),
                  "input_schema": alias.inputSchema, "source": "https://github.com/modelcontextprotocol/servers/blob/main/src/filesystem/server.ts"}


def group_summary(rows):
    batches = defaultdict(list)
    for row in rows:
        batches[row["group"], row["tool"]].append(row)
    return [{"group": group, "tool": tool, "runs": len(batch),
             "passed": sum(row["passed"] for row in batch), "unavailable": sum(not row["valid"] for row in batch),
             "median_calls": median(row["calls"] for row in batch),
             "median_return_kb": round(median(row["reply_kb"] + row["readback_kb"] for row in batch), 5),
             "median_ms": round(median(row["elapsed_ms"] for row in batch), 2)}
            for (group, tool), batch in sorted(batches.items())]


async def evaluate(output, node, filesystem):
    output.mkdir(parents=True, exist_ok=False)
    rows = []
    alias_proof = None
    for repeat in (1, 2):
        root = output / f"r{repeat}"
        root.mkdir()
        rows.extend(await compare_local(root, repeat))
        if filesystem:
            alias_rows, proof = await filesystem_alias(root, repeat, node, filesystem)
            if alias_proof and alias_proof != proof:
                raise ValueError("Filesystem runtime changed between independent trials")
            rows.extend(alias_rows)
            alias_proof = proof
        print(f"Read workspaces for run {repeat}, {len(rows)} executed routes in total.", flush=True)
    (output / "cases.ndjson").write_text("".join(json_text(row) + "\n" for row in rows), encoding="utf-8")
    summaries = group_summary(rows)
    export_csv(output / "groups.csv", summaries,
               ["group", "tool", "runs", "passed", "unavailable", "median_calls", "median_return_kb", "median_ms"])
    export_csv(output / "cases.csv", rows,
               ["group", "variant", "repeat", "tool", "valid", "passed", "reason", "calls", "reply_kb",
                "readback_kb", "elapsed_ms", "reply_hash", "expected", "observed"])
    aggregate = {"groups": len({row["group"] for row in rows}), "tools": len({row["tool"] for row in rows}),
                 "runs": len(rows), "passed": sum(row["passed"] for row in rows),
                 "issues": dict(Counter(row["reason"] for row in rows if row.get("reason"))), "alias": alias_proof}
    (output / "summary.json").write_text(json_text(aggregate) + "\n", encoding="utf-8")
    print(json_text({key: value for key, value in aggregate.items() if key != "alias"}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--node", type=Path, required=True)
    parser.add_argument("--filesystem", type=Path)
    args = parser.parse_args()
    asyncio.run(evaluate(args.output.resolve(), args.node.resolve(strict=True),
                         args.filesystem and args.filesystem.resolve(strict=True)))

"""Run Framecraft MCP through its real backend with a newly initialized project store."""
import argparse
import asyncio
from contextlib import closing
from datetime import timedelta
import json
from pathlib import Path
import subprocess
import wave

from deployment import session
from quality_full_mcp import record
from quality_scores import connect, json_text


async def run(output, node, source, bridge, variant):
    root = output / f"service-framecraft-{variant}"
    root.mkdir(exist_ok=True)
    module = (source / "src/http-server.mjs").resolve(strict=True)
    program = ("import {createAppServer} from " + json.dumps(module.as_uri()) + ";"
               "const app=await createAppServer({root:process.argv[1],port:0});"
               "console.log(await app.listen());"
               "process.stdin.resume();process.stdin.on('end',async()=>{await app.close();});")
    server = await asyncio.create_subprocess_exec(str(node), "--input-type=module", "--eval", program, str(root),
                                                 cwd=root, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    try:
        url = (await asyncio.wait_for(server.stdout.readline(), timeout=15)).decode("utf-8").strip()
        if not url.startswith("http://127.0.0.1:"):
            raise RuntimeError("Isolated backend did not publish a loopback address")
        config = {"command": str(node), "args": [str(bridge)], "cwd": str(root), "env": {"VIDEO_LAB_URL": url}}
        with closing(connect(output / "tool-quality.sqlite")) as db:
            active = {row[0].split(":", 1)[1] for row in db.execute("SELECT tool_key FROM full_targets WHERE server='framecraft'")}
        snapshot = json.loads((Path(__file__).parent / "mcp-snapshot.json").read_text(encoding="utf-8"))["servers"]["framecraft"]
        frozen = {row["name"]: row["inputSchema"] for row in snapshot["tools"]}
        async with session(config) as client:
            live = {row.name: row.inputSchema for row in (await client.list_tools()).tools}

            async def run_tool(name, args, verify, marker=None):
                key = "framecraft:" + name
                case = "isolated-backend-" + str(variant) + ("-" + marker if marker else "")
                if name not in active:
                    return {}
                if name not in live:
                    record(output, key, case, "tool_missing_from_live_catalogue", None)
                    return {}
                try:
                    result = await client.call_tool(name, args, read_timeout_seconds=timedelta(seconds=20))
                    text = "".join(item.text for item in result.content if item.type == "text")
                    obj = json.loads(text)
                    aligned = all(frozen[name].get(field) == live[name].get(field) for field in ("type", "properties", "required"))
                    refused = result.isError or (isinstance(obj, dict) and obj.get("status") == "refused")
                    confirmed = not refused and verify(obj)
                    if not aligned:
                        verdict, passed = "live_contract_changed", None
                    elif refused:
                        verdict, passed = "backend_declined_fixture", None
                    else:
                        verdict, passed = ("passed" if confirmed else "fixture_result_unconfirmed"), (True if confirmed else None)
                    record(output, key, case, verdict, passed, acceptance_met=confirmed, contract_matched=aligned,
                           shape=list(obj)[:24] if isinstance(obj, dict) else type(obj).__name__,
                           reply_kb=len(text.encode("utf-8")) / 1000, oracle="synthetic_project_state",
                           refusal_code=obj.get("code") if refused and isinstance(obj, dict) else None)
                    return obj if not refused else {}
                except (ValueError, TypeError, KeyError, OSError, TimeoutError) as error:
                    record(output, key, case, "fixture_or_service_error", None, error_type=type(error).__name__)
                    return {}

            def has(value, marker):
                return marker in json_text(value)

            def counted(value, keys, count=None):
                if isinstance(value, list):
                    return count is None or len(value) == count
                return isinstance(value, dict) and any(isinstance(value.get(key), list) and
                    (count is None or len(value[key]) == count) for key in keys)

            await run_tool("production_craft_tools_read", {"toolId": "easing"}, lambda o: has(o, "easing") and has(o, "input"))
            await run_tool("production_contract_read", {}, lambda o: has(o, "understanding") and has(o, "program"))
            await run_tool("production_work_list", {}, lambda o: counted(o, ("items", "work", "programs", "records"), 0))
            await run_tool("production_capability_list", {}, lambda o: isinstance(o["contract"], dict) and
                           isinstance(o["nativeAdapters"], (dict, list)) and "runtimeStatus" in o)
            await run_tool("effect_catalog_work_list", {}, lambda o: counted(o, ("items", "review", "work", "entries")))
            for name, keys in (("effect_request_list", ("requests", "items")), ("replica_list", ("replicas", "items")),
                               ("effect_production_list", ("productions", "items")), ("effect_draft_list", ("drafts", "items")),
                               ("export_list", ("exports", "items", "jobs"))):
                await run_tool(name, {}, lambda o, keys=keys: counted(o, keys, 0))
            await run_tool("reconstruction_policy_read", {}, lambda o: isinstance(o["projectId"], str) and
                           o["policy"] is None and (o["pending"] is None or not o["pending"]))
            await run_tool("diagnostics", {}, lambda o: counted(o, ("diagnostics", "errors"), 0))
            await run_tool("effect_search", {"query": "synthetic-does-not-exist-4271", "limit": 2},
                           lambda o: counted(o, ("results", "items", "effects", "matches"), 0))

            label = f"Synthetic Fixture {variant}"
            created = await run_tool("project_new", {"title": label, "duration": 4},
                                     lambda o: o["project"]["title"] == label and o["project"]["duration"] == 4)
            if not created.get("project"):
                return
            project = created["project"]
            project_id = project["id"]
            current = lambda o: o["project"]["id"] == project_id and o["project"]["title"] == label
            await run_tool("project_read", {}, current)
            await run_tool("project_list", {}, lambda o: has(o, project_id) and has(o, label))
            await run_tool("project_open", {"id": project_id}, current)
            await run_tool("asset_inspect", {}, lambda o: counted(o, ("assets", "items"), 0))
            await run_tool("preview_metrics", {}, lambda o: o.get("status") in ("unavailable", "no-preview", "no_preview", "waiting"))
            settings = await run_tool("transport", {"time": 1.5, "playing": False},
                                      lambda o: has(o, '"time":1.5') and has(o, '"playing":false'))
            revision = (settings.get("project") or project).get("revision", settings.get("revision", created.get("revision")))
            if isinstance(revision, int):
                checkpoint = await run_tool("checkpoint_create", {"expectedRevision": revision, "name": "Before staging"},
                                            lambda o: has(o, "Before staging"))
                ref = checkpoint.get("checkpoint", checkpoint) if isinstance(checkpoint, dict) else {}
                if isinstance(ref.get("id"), str):
                    await run_tool("checkpoint_read", {"id": ref["id"]}, lambda o: o["id"] == project_id and
                                   o["title"] == label and o["duration"] == 4)
                    rev = checkpoint.get("revision", revision)
                    await run_tool("checkpoint_restore", {"id": ref["id"], "expectedRevision": rev}, current)
            after = await run_tool("project_read", {}, current, "before-batch")
            revision = after.get("project", {}).get("revision")
            if isinstance(revision, int):
                renamed = await run_tool("project_batch", {"expectedRevision": revision,
                    "commands": [{"type": "project_set", "title": label + " edited"}, {"type": "marker_put",
                                  "marker": {"id": "sample-marker", "time": 1.5, "label": "Receipt 73"}}]},
                    lambda o: o["project"]["title"] == label + " edited" and
                    any(m["id"] == "sample-marker" and m["time"] == 1.5 for m in o["project"]["markers"]))
                next_revision = renamed.get("project", {}).get("revision")
                if isinstance(next_revision, int):
                    restored = await run_tool("project_undo", {"expectedRevision": next_revision},
                                             lambda o: current(o) and all(m["id"] != "sample-marker" for m in o["project"]["markers"]))
                    revision = restored.get("project", {}).get("revision")
            if isinstance(revision, int):
                audio = root / "sample.wav"
                with wave.open(str(audio), "wb") as handle:
                    handle.setparams((1, 2, 16_000, 0, "NONE", "not compressed"))
                    handle.writeframes(b"\x00\x00\x05\x07\x00\x00\xfb\xf8" * 4000)
                imported = await run_tool("asset_import", {"expectedRevision": revision, "path": str(audio), "kind": "audio"},
                                          lambda o: has(o, "sample.wav") and has(o, '"kind":"audio"'))
                candidates = (imported.get("project") or {}).get("assets", [])
                if candidates and isinstance(candidates[-1].get("id"), str):
                    await run_tool("audio_analyze", {"assetId": candidates[-1]["id"]},
                                   lambda o: any(isinstance(o.get(name), list) and bool(o[name]) for name in ("peaks", "samples", "beats")))
            missing = sorted(active - live.keys())
            print(json_text({"registered": len(live), "historical": len(active), "missing_from_runtime": len(missing)}), flush=True)
            for name in missing:
                record(output, "framecraft:" + name, "live-registration", "tool_missing_from_live_catalogue", None)
    finally:
        if server.stdin and not server.stdin.is_closing():
            server.stdin.close()
        try:
            await asyncio.wait_for(server.wait(), timeout=6)
        except asyncio.TimeoutError:
            server.terminate()
            await server.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for param in ("output", "node", "source", "bridge"):
        parser.add_argument(param, type=Path)
    parser.add_argument("--variant", type=int, default=1)
    args = parser.parse_args()
    asyncio.run(run(*(p.resolve(strict=True) for p in (args.output, args.node, args.source, args.bridge)), args.variant))

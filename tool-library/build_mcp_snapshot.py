"""Build an offline static snapshot of all configured MCP servers for zero-spawn cold start."""
import concurrent.futures
import hashlib
import json
import subprocess
import sys
import time
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from deployment import config

SESSION_STATEFUL = {"playwright", "chrome-devtools", "memory", "sequential-thinking", "seqthinking-tools"}
PREWARM_SERVERS = {"playwright", "chrome-devtools", "comfyui"}
SHADOWED_TOOLS = {
    ("filesystem", "read_file"),
    ("filesystem", "read_text_file"),
    ("filesystem", "read_multiple_files"),
    ("filesystem", "write_file"),
    ("filesystem", "edit_file"),
    ("filesystem", "list_directory"),
    ("filesystem", "directory_tree"),
    ("filesystem", "search_files"),
    ("filesystem", "get_file_info"),
    ("desktop-commander", "read_file"),
    ("desktop-commander", "read_multiple_files"),
    ("desktop-commander", "write_file"),
    ("desktop-commander", "edit_block"),
    ("desktop-commander", "list_directory"),
    ("desktop-commander", "search_files"),
    ("desktop-commander", "search_code"),
    ("desktop-commander", "get_file_info"),
    ("commands", "run_process"),
}


def schema_hash(schema: dict) -> str:
    canonical = json.dumps(schema or {}, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]


def probe_server(item: tuple[str, dict]) -> tuple[str, dict]:
    name, spec = item
    cmd = [spec["command"], *(spec.get("args") or [])]
    env = None
    if spec.get("env"):
        import os
        env = os.environ.copy()
        env.update(spec["env"])
    cwd = spec.get("cwd")
    p = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
        cwd=cwd,
    )
    tools = []
    error = None
    try:
        msgs = [
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "snapshot", "version": "1.0"}}}),
            json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}),
        ]
        p.stdin.write("\n".join(msgs) + "\n")
        p.stdin.flush()
        deadline = time.time() + 25.0
        while time.time() < deadline:
            line = p.stdout.readline()
            if not line:
                break
            try:
                obj = json.loads(line)
            except Exception:
                continue
            if obj.get("id") == 2:
                raw_tools = obj.get("result", {}).get("tools", [])
                for t in raw_tools:
                    tname = t.get("name", "")
                    ischema = t.get("inputSchema") or {"type": "object", "properties": {}}
                    tools.append({
                        "name": tname,
                        "description": t.get("description") or "",
                        "inputSchema": ischema,
                        "schemaHash": schema_hash(ischema),
                        "shadowedByNative": (name, tname) in SHADOWED_TOOLS,
                    })
                break
    except Exception as exc:
        error = str(exc)
    finally:
        p.terminate()
        try:
            p.wait(timeout=3)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()

    lifecycle = "session_stateful" if name in SESSION_STATEFUL else "stateless"
    return name, {
        "command": spec["command"],
        "args": spec.get("args") or [],
        "env": spec.get("env") or {},
        "cwd": spec.get("cwd"),
        "lifecycle": lifecycle,
        "prewarm": name in PREWARM_SERVERS,
        "toolCount": len(tools),
        "error": error,
        "tools": tools,
    }


def main():
    t0 = time.time()
    out_path = ROOT / "mcp-snapshot.json"
    previous = json.loads(out_path.read_text(encoding="utf-8")) if out_path.is_file() else {}
    snapshot_servers = {
        name: data for name, data in previous.get("servers", {}).items() if not data.get("command")
    }
    with TemporaryDirectory(prefix="dsh-mcp-snapshot-") as directory:
        profile = Path(directory)
        workspace = profile / "workspace"
        workspace.mkdir()
        backend, _ = config(workspace, "C", with_local_mcps=True, profile=profile)
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            for name, data in pool.map(probe_server, backend["mcpServers"].items()):
                data.pop("error", None)
                if str(ROOT / "serve.py") in data["args"]:
                    data["command"] = "python"
                    data["args"] = [
                        "{workspaceRoot}" if arg == str(workspace) else "./serve.py" if arg == str(ROOT / "serve.py") else arg
                        for arg in data["args"]
                    ]
                else:
                    for field in ("command", "args", "env", "cwd"):
                        data.pop(field, None)
                    if name == "filesystem":
                        data["args"] = ["{workspaceRoot}"]
                snapshot_servers[name] = data
                print(f"  {name:20s}: {data['toolCount']:3d} tools | lifecycle={data['lifecycle']} | prewarm={data['prewarm']}")

    total_tools = sum(s["toolCount"] for s in snapshot_servers.values())
    shadowed = sum(1 for s in snapshot_servers.values() for t in s["tools"] if t["shadowedByNative"])
    out_path.write_text(json.dumps({
        "version": 1,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "serverCount": len(snapshot_servers),
        "toolCount": total_tools,
        "shadowedCount": shadowed,
        "servers": snapshot_servers,
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {total_tools} tools across {len(snapshot_servers)} servers ({shadowed} shadowed_by_native) to {out_path} in {time.time()-t0:.2f}s")


if __name__ == "__main__":
    main()

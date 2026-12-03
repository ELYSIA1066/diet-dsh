"""Generate matching downstream, direct and Hub MCP registrations."""
from contextlib import asynccontextmanager
import json
from pathlib import Path
import sys

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from core import ROOT
from registry import DOMAINS, EXTRA_DOMAINS

PROTOTYPE=ROOT.parent/"prototype"
NODE=PROTOTYPE/"runtime/node.exe"
HUB=PROTOTYPE/"tool-search-tools-mcp"
HUB_NAME="local_mcp_hub"


def server_name(domain):
    return "hub_"+domain


def alias(tool):
    return tool.replace(".","_",1)


def write_json(path,data):
    path.write_text(json.dumps(data,ensure_ascii=False,indent=2)+"\n",encoding="utf-8")


def config(workspace,group, *, audit=False, profile=None, bridge_dir=None, allow_send=False, executable_search=False, with_local_mcps=False):
    domain_servers={}
    selected={**DOMAINS, **(EXTRA_DOMAINS if with_local_mcps else {})}
    for domain in selected:
        name=server_name(domain)
        args=["-B","-X","utf8",str(ROOT/"serve.py"),"--domain",domain,"--workspace",str(workspace)]
        if audit:
            args+=["--audit",str(workspace/f"audit-{domain}.jsonl")]
        if domain=="bridge" and bridge_dir:
            args+=["--bridge-dir",str(bridge_dir)]
            if allow_send:
                args.append("--allow-codex-send")
        domain_servers[name]={"command":sys.executable,"args":args}
    if with_local_mcps:
        local_mcps = ROOT / "local-mcps.local.json"
        extra = json.loads(local_mcps.read_text(encoding="utf-8")).get("mcpServers", {}) if local_mcps.is_file() else {}
        for server in extra.values():
            server["args"] = [str(workspace) if arg == "{workspaceRoot}" else arg for arg in server.get("args", [])]
        domain_servers.update(extra)
    backend={"mcpServers":domain_servers}
    if with_local_mcps and (ROOT/"skills.json").is_file():
        backend["skillDocuments"]=str(ROOT/"skills.json")
    if group=="C":
        backend["searchResultFormat"]="executable" if executable_search else "compact"
    path=(profile or workspace)/f"backend-{group}.json"
    write_json(path,backend)
    if group=="A":
        desktop={name:{"command":str(NODE),"args":[str(ROOT/"direct.mjs"),str(path),name],"timeoutSeconds":45}
                 for name in domain_servers}
    else:
        distribution=("dist-executable-lab" if executable_search else "dist-compact-lab") if group=="C" else "dist"
        desktop={HUB_NAME:{"command":str(NODE),"args":[str(HUB/distribution/"server.js")],
                           "enabledTools":["search_tools","call_tool"],"disabled":False,
                           "timeoutSeconds":45,
                           "env":{"MCP_CONFIG_PATH":str(path),"MCP_SEARCH_MODE":"bm25","LOG_LEVEL":"WARN"}}}
    return backend,desktop


@asynccontextmanager
async def session(spec):
    params=StdioServerParameters(**{k:v for k,v in spec.items() if k in ("command","args","env","cwd")})
    async with stdio_client(params) as (receive,send):
        async with ClientSession(receive,send) as client:
            await client.initialize()
            yield client

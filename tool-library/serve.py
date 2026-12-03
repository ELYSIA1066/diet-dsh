"""Make a domain of the LocalMcpHub catalogue available over MCP stdio."""
import argparse
import asyncio
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
import threading

from jsonschema import Draft202012Validator
from mcp import types
from mcp.server import Server
from mcp.server.stdio import stdio_server

from core import ToolError, Workspace, encoded
from registry import DOMAINS, EXTRA_DOMAINS, build


async def serve(options):
    w=Workspace(options.workspace,options.bridge_dir,options.allow_codex_send)
    tools=build(options.domain).tools
    validators={name:Draft202012Validator(spec.schema) for name,spec in tools.items()}
    server=Server("LocalMcpHub tools - "+options.domain)
    lock=threading.Lock()

    def record(data):
        if options.audit:
            data["utc"]=datetime.now(timezone.utc).isoformat(timespec="milliseconds")
            with lock, options.audit.open("ab") as stream:
                stream.write(encoded(data)+b"\n")

    @server.list_tools()
    async def list_tools():
        record({"event":"catalog","domain":options.domain,"names":list(tools)})
        return [types.Tool(name=spec.id,description=spec.description,inputSchema=spec.schema,
                           annotations=types.ToolAnnotations(readOnlyHint=spec.effect=="read",
                           destructiveHint=False,openWorldHint=spec.effect=="send")) for spec in tools.values()]

    def execute(name, arguments):
        spec=tools.get(name)
        if not spec:
            raise ToolError("Unknown tool")
        if issue:=next(validators[name].iter_errors(arguments),None):
            field=".".join(map(str,issue.absolute_path))[:120] or "input"
            raise ToolError(f"Input contract violation at {field}: {issue.validator}")
        return w.bounded(spec.run(w,arguments))

    @server.call_tool(validate_input=False)
    async def call(name, arguments):
        args=arguments or {}
        event={"event":"call","name":name,"argumentDigest":sha256(json.dumps(args,ensure_ascii=False,sort_keys=True,separators=(",",":")).encode()).hexdigest()}
        try:
            result=await asyncio.to_thread(execute,name,args)
            payload=encoded(result)
            record(event|{"ok":True,"resultKb":round(len(payload)/1000,3)})
            return types.CallToolResult(content=[types.TextContent(type="text",text=payload.decode("utf-8"))])
        except (ValueError, OSError, KeyError, TypeError, IndexError, SyntaxError, sqlite3.Error) as error:
            detail=str(error)[:250].replace(str(w.root),".") if isinstance(error,ToolError) else type(error).__name__
        except Exception as error:
            detail=type(error).__name__
        record(event|{"ok":False,"error":detail})
        return types.CallToolResult(content=[types.TextContent(type="text",text=detail)],isError=True)

    async with stdio_server() as (incoming,outgoing):
        await server.run(incoming,outgoing,server.create_initialization_options())


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--domain",choices=list(DOMAINS)+list(EXTRA_DOMAINS),required=True)
    parser.add_argument("--workspace",type=Path,required=True)
    parser.add_argument("--audit",type=Path)
    parser.add_argument("--bridge-dir",type=Path)
    parser.add_argument("--allow-codex-send",action="store_true")
    asyncio.run(serve(parser.parse_args()))

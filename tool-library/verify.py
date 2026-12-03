"""Exercise every catalogue tool over stdio and compare the three registrations."""
import argparse
import asyncio
from datetime import datetime
import json
from pathlib import Path
from uuid import uuid4

from jsonschema import Draft202012Validator

from core import ROOT, Workspace
from deployment import HUB_NAME, alias, config, server_name, session, write_json
from fixtures import create
from registry import DOMAINS, build


def response(result):
    return "".join(item.text for item in result.content if item.type=="text")


async def domain_check(domain, backend, direct, workspace):
    specs=build(domain).tools
    w=Workspace(workspace)
    results=[]
    async with session(backend) as client:
        assert {item.name for item in (await client.list_tools()).tools}==set(specs)
        for spec in specs.values():
            record={"tool":spec.id,"domain":domain}
            try:
                value=await client.call_tool(spec.id,spec.example)
                body=response(value)
                if spec.id=="codex.send_message":
                    assert value.isError and body=="Codex delivery is disabled for this process"
                    record.update(status="delivery_disabled")
                else:
                    assert not value.isError,body
                    data=json.loads(body)
                    if "result" in data and "preview" in data:
                        data=json.loads(w.read(data["result"]["path"]))
                    assert spec.expect(data,w), str(data)[:240]
                    record.update(status="passed")
            except Exception as exc:
                record.update(status="failed",reason=str(exc) or type(exc).__name__)
            results.append(record)
    async with session(direct) as client:
        tools=(await client.list_tools()).tools
        assert {item.name for item in tools}=={alias(name) for name in specs}
        for tool in tools:
            Draft202012Validator.check_schema(tool.inputSchema)
        picker=next(iter(specs.values()))
        direct_result=await client.call_tool(alias(picker.id),picker.example)
        assert not direct_result.isError,response(direct_result)
    return results


def hit_list(result):
    payload=response(result).split("\n\n",1)[1]
    if not payload.startswith("["):
        return []
    return json.JSONDecoder().raw_decode(payload)[0]


async def search_check(specs, full, compact):
    async with session(full[HUB_NAME]) as b, session(compact[HUB_NAME]) as c:
        for client in (b,c):
            assert {tool.name for tool in (await client.list_tools()).tools}=={"search_tools","call_tool"}
        for index,name in enumerate(specs):
            x,y=await asyncio.gather(*(client.call_tool("search_tools",{"query":name}) for client in (b,c)))
            full_hit,compact_hit=[hit_list(result) for result in (x,y)]
            assert [tool["name"] for tool in full_hit]==[name],name
            assert full_hit[0]["inputSchema"]==specs[name].schema,name
            assert [tool["name"] for tool in compact_hit]==[name] and "input" in compact_hit[0],name
            detail=await c.call_tool("search_tools",{"detail":"schema","query":compact_hit[0]["server"]+"/"+name})
            assert json.loads(response(detail))["inputSchema"]==specs[name].schema,name
        order=[]
        for query in ("video delivery normalize FPS","audio loudness peak measure","asset ledger join",
                      "archive SHA256 bundle","check subtitle timing rules","image contact sheet grid"):
            captures=await asyncio.gather(*(client.call_tool("search_tools",{"query":query,"limit":5}) for client in (b,c)))
            a_names,b_names=[[item["name"] for item in hit_list(reply)]
                             for reply in captures]
            assert a_names==b_names and 0<len(a_names)<=5,(query,a_names,b_names)
            order.append({"query":query,"order":a_names})
        for client in (b,c):
            for arguments in ({"src":"../notes.md"},{"src":"notes.md","unknown":True}):
                value=await client.call_tool("call_tool",{"server":"hub_document","toolName":"text.count","arguments":arguments})
                assert value.isError,response(value)
        return order


async def verify(workspace):
    specs=build().tools
    write_json(ROOT/"catalog.json",[spec.definition() for spec in specs.values()])
    backend,a=config(workspace,"A")
    _,b=config(workspace,"B")
    _,c=config(workspace,"C")
    parts=await asyncio.gather(*(domain_check(domain,backend["mcpServers"][server_name(domain)],
                                              a[server_name(domain)],workspace) for domain in DOMAINS))
    results=[row for part in parts for row in part]
    write_json(workspace/"verification.json",results)
    failures=[row for row in results if row["status"]=="failed"]
    if failures:
        for error in failures:
            print(error,flush=True)
        raise RuntimeError(f"{len(failures)} failed tool checks, see {workspace/'verification.json'}")
    checks=await search_check(specs,b,c)
    nested=[name for name,spec in specs.items() if any(value.get("type") in ("object","array") for value in spec.schema["properties"].values())]
    summary={"toolCount":len(specs),"passed":sum(row["status"]=="passed" for row in results),"deliveryDisabled":1,
             "nestedContracts":nested,"searchCases":checks}
    write_json(workspace/"offline-summary.json",summary)
    return summary


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--workspace",type=Path)
    args=parser.parse_args()
    destination=args.workspace or ROOT/"runs"/("offline-"+datetime.now().strftime("%Y%m%d-%H%M%S")+"-"+uuid4().hex[:5])
    create(destination,full=True)
    print(f"Verifying in {destination}",flush=True)
    result=asyncio.run(verify(destination))
    print(json.dumps({key:result[key] for key in ("toolCount","passed","deliveryDisabled")}),flush=True)

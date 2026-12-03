"""Exercise AntV MCP and its official renderer without publishing chart data."""
import argparse
import asyncio
from contextlib import closing
import json
from pathlib import Path
import re
import subprocess

from PIL import Image
from deployment import session
from quality_full_examples import package_spec
from quality_full_mcp import record
from quality_full_services import charts
from quality_full_web import Suite
from quality_scores import connect


SERVER = r"""
const { createServer } = require('node:http');
const { join } = require('node:path');
const { readdirSync } = require('node:fs');
const { spawn } = require('node:child_process');
const [renderer, destination] = process.argv.slice(1);
const kinds = new Set(readdirSync(renderer).filter(f => f.endsWith('.js') && f !== 'types.js').map(f => f.slice(0,-3)));
const worker = `
 const fs = require('node:fs');
 (async () => {
   const business = require(process.argv[1]);
   const render = Object.values(business).find(item => typeof item === 'function');
   const result = await render(JSON.parse(fs.readFileSync(0, 'utf8')));
   try { fs.writeFileSync(process.argv[2], result.toBuffer()); } finally { result.destroy(); }
 })().catch(() => process.exitCode=1);
`;
function renderLocal(file, output, args) {
  return new Promise((resolve, reject) => {
    const child=spawn(process.execPath,['--eval',worker,file,output],{windowsHide:true,stdio:['pipe','ignore','ignore']});
    const timer=setTimeout(() => child.kill(), 14_000);
    child.on('error',reject);
    child.stdin.on('error',reject);
    child.on('exit',code=>{clearTimeout(timer); if(code===0) resolve(); else reject(new Error('local_renderer_failed'));});
    child.stdin.end(JSON.stringify(args));
  });
}
const server = createServer(async (req,res) => {
  try {
    if (req.method !== 'POST' || req.url !== '/chart') { res.writeHead(404).end(); return; }
    let input = '';
    for await (const part of req) { input += part; if (input.length > 65536) throw new Error('fixture_too_large'); }
    const args = JSON.parse(input);
    if (!kinds.has(args.type)) throw new Error('renderer_unavailable');
    await renderLocal(join(renderer,args.type+'.js'),join(destination,args.type+'.png'),args);
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({success:true,resultObj:'http://127.0.0.1:'+server.address().port+'/outputs/'+args.type+'.png'}));
  } catch (error) {
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({success:false,errorMessage:String(error.message).slice(0,180)}));
  }
});
server.listen(0,'127.0.0.1',()=>console.log('http://127.0.0.1:'+server.address().port+'/chart'));
process.stdin.resume();
process.stdin.on('end',()=>server.close());
"""


def samples():
    common = charts()
    keep = ("area", "line", "bar", "pie", "radar", "scatter", "sankey", "funnel", "treemap", "boxplot")
    data = {key: {"data": common[key]} for key in keep}
    hierarchy = {"name": "Dispatch", "children": [{"name": "Intake"}, {"name": "Release"}]}
    graph = {"nodes": [{"name": "Intake"}, {"name": "Release"}], "edges": [{"source": "Intake", "target": "Release"}]}
    data.update({
        "column": data["bar"], "histogram": {"data": [1, 2, 2, 3, 6, 6, 7, 8]},
        "liquid": {"percent": 0.73}, "violin": data["boxplot"], "waterfall": data["bar"],
        "dual-axes": {"categories": ["Q1", "Q2"], "series": [{"type": "column", "data": [22, 34]},
                                                           {"type": "line", "data": [3, 7]}]},
        "fishbone-diagram": {"data": hierarchy}, "mind-map": {"data": hierarchy}, "organization-chart": {"data": hierarchy},
        "flow-diagram": {"data": graph}, "network-graph": {"data": graph},
        "venn": {"data": [{"value": 18, "sets": ["A"]}, {"value": 21, "sets": ["B"]}, {"value": 6, "sets": ["A", "B"]}]},
        "word-cloud": {"data": [{"text": "Intake", "value": 19}, {"text": "Release", "value": 14}]},
        "spreadsheet": {"data": [{"Batch": "North", "Count": 22}, {"Batch": "South", "Count": 34}]},
    })
    return data


async def run(output, node, package, renderer):
    root = output / "service-antv"
    root.mkdir(exist_ok=True)
    configured = json.loads((Path(__file__).parent / "mcp-snapshot.json").read_text(encoding="utf-8"))["servers"]["antv-chart"]
    with closing(connect(output / "tool-quality.sqlite")) as db:
        active = {row[0] for row in db.execute("SELECT tool_key FROM full_targets WHERE server='antv-chart'")}
    catalog = {row["name"]: row["inputSchema"] for row in configured["tools"] if "antv-chart:" + row["name"] in active}
    process = await asyncio.create_subprocess_exec(str(node), "--eval", SERVER, str(renderer), str(root), cwd=root,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    try:
        url = (await asyncio.wait_for(process.stdout.readline(), timeout=10)).decode().strip()
        if not re.fullmatch(r"http://127\.0\.0\.1:[0-9]+/chart", url):
            raise RuntimeError("Renderer did not expose the isolated route")
        env = {"VIS_REQUEST_SERVER": url, "NO_TELEMETRY": "1", "DO_NOT_TRACK": "1"}
        async with session(package_spec(node, package, root, env)) as client:
            suite = Suite(output, client, "antv-chart", catalog, 1)
            await suite.initialize()
            for chart, data in samples().items():
                base = chart.replace("-", "_")
                name = "generate_" + base
                if name not in catalog:
                    name += "_chart"
                image = root / (chart + ".png")
                args = {"title": "Delivery fixture 73", "width": 480, "height": 360, **data}
                args = {key: value for key, value in args.items() if key in catalog.get(name, {}).get("properties", {})}

                def valid(text, _):
                    if not image.is_file() or "/outputs/" + image.name not in text:
                        return False
                    with Image.open(image) as artifact:
                        return artifact.format == "PNG" and min(artifact.size) > 30 and len(artifact.getcolors(2) or []) != 1

                await suite.run(name, args, valid, "local-png")
            for name in ("generate_district_map", "generate_path_map", "generate_pin_map"):
                if name in catalog:
                    record(output, "antv-chart:" + name, "local-map", "requires_supported_map_backend", None)
    finally:
        if process.stdin and not process.stdin.is_closing():
            process.stdin.close()
        try:
            await asyncio.wait_for(process.wait(), timeout=5)
        except asyncio.TimeoutError:
            process.terminate()
            await process.wait()


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    for field in ("output", "node", "package", "renderer"):
        cli.add_argument(field, type=Path)
    asyncio.run(run(*(p.resolve(strict=True) for p in vars(cli.parse_args()).values())))

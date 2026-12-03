"""Generate a standalone configuration for an explicitly selected workspace."""
import argparse
from pathlib import Path
from tempfile import mkdtemp

from core import ROOT
from deployment import config, write_json
from registry import scope
from core import Workspace


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace",type=Path,required=True)
    parser.add_argument("--mode",choices=("native","full","compact"),default="compact")
    parser.add_argument("--bridge-dir",type=Path)
    parser.add_argument("--allow-codex-send",action="store_true")
    parser.add_argument("--with-local-mcps",action="store_true")
    options=parser.parse_args()
    if options.allow_codex_send and not options.bridge_dir:
        parser.error("--allow-codex-send requires the user's active --bridge-dir binding")
    w=Workspace(options.workspace,options.bridge_dir,options.allow_codex_send)
    if options.bridge_dir:
        scope(w)
    parent=ROOT/"profiles"
    parent.mkdir(exist_ok=True)
    destination=Path(mkdtemp(prefix=options.mode+"-",dir=parent))
    step={"native":"A","full":"B","compact":"C"}[options.mode]
    _,servers=config(w.root,step,profile=destination,bridge_dir=w.bridge_dir,allow_send=w.allow_send,with_local_mcps=options.with_local_mcps)
    path=destination/"mcp_config.json"
    write_json(path,{"mcpServers":servers})
    print(path)

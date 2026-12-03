"""Assemble the canonical catalogue and the project-bound Codex bridge."""
import json
from pathlib import Path
import subprocess
import sys
from tempfile import NamedTemporaryFile
from uuid import UUID

from core import Catalog, ToolError, field, text
from backend_tools import register_backend
from data_tools import register_data
from documents import register_documents
from files import register_file
from frontend_tools import register_frontend
from images import register_image
from local_tools import register_local_ops
from media import register_audio, register_video
from office_media_tools import register_office_media
from projects import register_project
from writing_tools import register_writing

DOMAINS = {
    "video": (31, ("video",), register_video),
    "audio": (29, ("audio",), register_audio),
    "image": (28, ("image",), register_image),
    "document": (46, ("subtitle", "text", "markdown", "log"), register_documents),
    "data": (53, ("csv", "json", "sqlite"), register_data),
    "file": (47, ("file", "archive"), register_file),
    "project": (53, ("project", "python", "config", "git"), register_project),
    "bridge": (3, ("codex",), None),
}

EXTRA_DOMAINS = {
    "local_ops": (20, ("system", "search", "github", "ollama", "docker", "net", "media_skill"), register_local_ops),
    "office_media": (18, ("pdf", "docx", "pptx", "ocr", "audio_ai", "svg", "qr", "html", "web"), register_office_media),
    "frontend": (20, ("color", "css", "svg", "font", "asset", "fe", "a11y"), register_frontend),
    "backend": (20, ("api", "auth", "env", "ops", "sql", "db", "trace"), register_backend),
    "writing": (20, ("write", "doc", "copy"), register_writing),
}


def scope(w):
    if w.bridge_dir is None:
        return None
    config = json.loads((w.bridge_dir / "connection.json").read_text(encoding="utf-8"))
    if Path(config["workspace"]).resolve(strict=True) != w.root:
        raise ToolError("Bridge must bind this exact workspace")
    for key in ("projectId", "cascadeId", "codexThreadId"):
        UUID(config[key])
    return config


def receipt_view(data):
    keys=("id","status","direction","duplicateSuppressed","wakeVerified","transport","createdAt")
    return {key:data[key] for key in keys if key in data}


def bridge_result(w, command, *arguments):
    process=subprocess.run([sys.executable,"-B","-X","utf8",str(w.bridge_dir/"bridge.py"),command,*arguments],
                           cwd=w.root,stdin=subprocess.DEVNULL,capture_output=True,timeout=41,
                           creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
    try:
        output=json.loads(process.stdout)
    except (UnicodeDecodeError,ValueError):
        return {"status":"outcome_unknown"} if command=="contact-codex" else {"status":"unavailable"}
    return receipt_view(output)


def register_bridge(c):
    message_id={"type":"string","pattern":"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"}
    fixture="e6622b73-95f5-4667-8283-f79653d21ce9"
    def status(w,a):
        configured=scope(w)
        return {"configured":bool(configured),"send_enabled":bool(configured and w.allow_send)}
    def receipt(w,a):
        if not scope(w):
            return {"status":"unbound"}
        ident=str(UUID(a["message_id"]))
        path=w.bridge_dir/"messages"/(ident+".json")
        if not path.is_file():
            return {"id":ident,"status":"unknown_id"}
        if not path.resolve().is_relative_to(w.bridge_dir):
            raise ToolError("Receipt outside binding directory")
        data=json.loads(path.read_text(encoding="utf-8"))
        if data.get("direction")!="antigravity-to-codex":
            return {"id":ident,"status":"unknown_id"}
        return receipt_view(data)
    def send(w,a):
        if not w.allow_send:
            raise ToolError("Codex delivery is disabled for this process")
        if not scope(w):
            raise ToolError("No Codex chat is assigned to this workspace")
        ident=str(UUID(a["message_id"]))
        with NamedTemporaryFile(dir=w.root,prefix=".codex-message-",suffix=".txt",delete=False) as handle:
            handle.write(a["message"].encode("utf-8"))
            path=Path(handle.name)
        try:
            state=bridge_result(w,"contact-codex","--message-file",str(path),"--message-id",ident)
        except subprocess.TimeoutExpired:
            state={"status":"outcome_unknown"}
        finally:
            path.unlink(missing_ok=True)
        return {"id":ident,**state}
    c.add("codex.bridge_status","Check whether this workspace has an explicit Codex Desktop bridge binding",
          {},status,{},field("configured",False),driver="desktop-bridge")
    c.add("codex.send_message","Send a user-authorized message to the configured Codex Desktop chat with a new UUID",
          {"message_id":message_id,"message":text("Message authorized for the bound chat.",maximum=16000)},
          send,{"message_id":fixture,"message":"Local contract check only"},field("status","delivered_to_app"),
          effect="send",driver="desktop-bridge")
    c.add("codex.message_receipt","Look up the existing delivery state of an Antigravity-to-Codex message UUID",
          {"message_id":message_id},receipt,{"message_id":fixture},field("status","unbound"),driver="desktop-bridge")


def build(domain=None, include_extra=False):
    catalog=Catalog()
    selected={**DOMAINS, **(EXTRA_DOMAINS if include_extra or (domain in EXTRA_DOMAINS) else {})}
    for name,(size,prefixes,register) in selected.items():
        if domain is not None and name!=domain:
            continue
        previous=len(catalog.tools)
        (register or register_bridge)(catalog)
        actual=[key for key in list(catalog.tools)[previous:] if key.split(".")[0] in prefixes]
        if len(catalog.tools)-previous!=size or len(actual)!=size:
            raise ValueError(f"Expected {size} tools for {name}; got {len(catalog.tools)-previous}")
    return catalog

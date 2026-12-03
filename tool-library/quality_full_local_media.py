"""Check offline OCR, SVG rasterization, speech and GPU tools through the registered MCP."""
import argparse
import asyncio
from contextlib import closing
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import wave

from PIL import Image, ImageDraw, ImageFont

from core import ROOT, Workspace, digest
from deployment import session
from quality_full_web import Suite
from quality_scores import connect, json_text


SAMPLES = (
    ("Crate 73 North", "The blue lantern arrived on Monday morning.", "blue lantern", "monday", (74, 148, 222)),
    ("Depot 28 East", "The green folder arrived on Tuesday morning.", "green folder", "tuesday", (221, 120, 42)),
)


def speak(path, sentence):
    command = """
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  $english = $voice.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name -eq 'en-US' } | Select-Object -First 1
  if ($null -eq $english) { throw 'The test needs a local English voice' }
  $voice.SelectVoice($english.VoiceInfo.Name)
  $voice.SetOutputToWaveFile($env:DSH_AUDIT_SPEECH_WAV)
  $voice.Speak($env:DSH_AUDIT_SPEECH_LINE)
} finally { $voice.Dispose() }
"""
    subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command], check=True,
                   capture_output=True, timeout=20, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                   env=os.environ | {"DSH_AUDIT_SPEECH_WAV": str(path), "DSH_AUDIT_SPEECH_LINE": sentence})


def provider(domain, root, env):
    return {"command": sys.executable, "args": ["-B", "-X", "utf8", str(ROOT / "serve.py"), "--domain", domain,
            "--workspace", str(root)], "cwd": str(root), "env": env}


async def media(output, root, catalog, variant):
    from huggingface_hub.constants import HF_HUB_CACHE

    caption, sentence, phrase, day, rgb = SAMPLES[variant - 1]
    root.mkdir()
    font = ImageFont.truetype(str(Path(os.environ["WINDIR"]) / "Fonts/arial.ttf"), 48)
    source = Image.new("RGB", (500, 100), "white")
    ImageDraw.Draw(source).text((16, 14), caption, fill="black", font=font)
    source.save(root / "words.png")
    svg = ('<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20">'
           f'<rect x="4" y="5" width="10" height="6" fill="rgb({rgb[0]},{rgb[1]},{rgb[2]})"/></svg>')
    (root / "chart.svg").write_text(svg, encoding="utf-8")
    audio = root / "speech.wav"
    speak(audio, sentence)
    with wave.open(str(audio), "rb") as stream:
        duration = stream.getnframes() / stream.getframerate()

    def ocr(text, _reply):
        body = json.loads(text)
        lines = body["lines"]
        return (len(lines) == body["count"] == 1 and body["text"].strip() == caption and
                0.5 < lines[0]["confidence"] <= 1 and len(lines[0]["box"]) == 4 and
                all(0 <= x < source.width and 0 <= y < source.height for x, y in lines[0]["box"]))

    zoom = variant + 1

    def raster(_text, _reply):
        with Image.open(root / "chart.png") as rendered:
            image = rendered.convert("RGBA")
            return (rendered.format == "PNG" and image.size == (30 * zoom, 20 * zoom) and
                    image.getpixel((6 * zoom, 7 * zoom)) == (*rgb, 255) and image.getpixel((0, 0))[3] == 0)

    def transcription(text, _reply):
        body = json.loads(text)
        transcript = re.sub(r"[^a-z ]", "", body["text"].lower())
        return (body["language"] == "en" and phrase in transcript and day in transcript and
                abs(body["duration"] - duration) < 0.1 and body["segments"] and
                all(0 <= r["start"] < r["end"] <= duration + 0.1 for r in body["segments"]))

    env = {"HF_HUB_OFFLINE": "1", "HF_HUB_DISABLE_TELEMETRY": "1", "HF_HUB_CACHE": HF_HUB_CACHE}
    async with session(provider("office_media", root, env)) as client:
        suite = Suite(output, client, "hub_office_media", catalog, variant)
        await suite.initialize()
        await suite.run("ocr.read_image", {"src": "words.png"}, ocr, "offline-text-and-bounds")
        await suite.run("svg.render_png", {"src": "chart.svg", "out": "chart.png", "zoom": zoom}, raster, "color-alpha-scale")
        await suite.run("audio_ai.transcribe", {"src": "speech.wav", "model": "tiny", "device": "cpu", "language": "en"},
                        transcription, "offline-spoken-phrase")


async def gpu(output, root, catalog, variant):
    root.mkdir()
    workspace = Workspace(root)

    def nvidia_rows(query):
        proc = subprocess.run(["nvidia-smi", query, "--format=csv,noheader,nounits"], check=True, text=True,
                              capture_output=True, timeout=10, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return [[field.strip() for field in line.split(",")] for line in proc.stdout.splitlines() if line.strip()]

    devices = {int(index): (name, int(memory)) for index, name, memory in nvidia_rows("--query-gpu=index,name,memory.total")}

    def live_pids():
        return {int(row[0]) for row in nvidia_rows("--query-compute-apps=pid")}

    def status(text, _reply):
        gpus = json.loads(text)["gpus"]
        return devices == {gpu["index"]: (gpu["name"], gpu["memory_total_mib"]) for gpu in gpus} and all(
            0 <= gpu["utilization_pct"] <= 100 and 0 <= gpu["memory_used_mib"] <= gpu["memory_total_mib"] for gpu in gpus)

    def processes(text, _reply):
        data = json.loads(text)
        if "result" in data:
            spill = data["result"]
            path = workspace.path(spill["path"])
            if digest(path) != spill["sha256"]:
                return False
            data = json.loads(path.read_text(encoding="utf-8"))
        items = data.get("processes")
        if not isinstance(items, list) or not all(isinstance(item["pid"], int) and item["pid"] > 0 and item["name"] for item in items):
            return False
        after = live_pids()
        observed = {item["pid"] for item in items}
        return before & after <= observed <= before | after

    env = {name: os.environ[name] for name in ("SystemRoot", "WINDIR", "SystemDrive", "PROGRAMDATA", "ProgramFiles") if name in os.environ}
    async with session(provider("local_ops", root, env)) as client:
        suite = Suite(output, client, "hub_local_ops", catalog, variant)
        await suite.initialize()
        await suite.run("system.gpu_status", {}, status, "nvidia-inventory-and-memory")
        before = live_pids()
        await suite.run("system.gpu_processes", {}, processes, "nvidia-processes")


async def run(output, fixture):
    snapshot = json.loads((ROOT / "mcp-snapshot.json").read_text(encoding="utf-8"))["servers"]
    with closing(connect(output / "tool-quality.sqlite", False)) as db:
        frozen = {row[0] for row in db.execute("SELECT tool_key FROM full_targets WHERE origin='mcp'")}

    def catalog(server):
        return {row["name"]: row["inputSchema"] for row in snapshot[server]["tools"] if f"{server}:{row['name']}" in frozen}

    jobs = [(test.__name__, variant, test(output, fixture / f"{test.__name__}-{variant}", catalog(server), variant))
            for variant in (1, 2) for test, server in ((media, "hub_office_media"), (gpu, "hub_local_ops"))]
    results = await asyncio.gather(*(job[2] for job in jobs), return_exceptions=True)
    for (name, variant, _job), result in zip(jobs, results):
        print(json_text({"suite": name, "variant": variant, "complete": result is None,
                         "error": type(result).__name__ if result is not None else None}), flush=True)
    if any(result is not None for result in results):
        raise SystemExit(1)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("audit", type=Path)
    parser.add_argument("fixture", type=Path)
    args = parser.parse_args()
    fixture = args.fixture.resolve()
    fixture.mkdir(parents=True)
    asyncio.run(run(args.audit.resolve(strict=True), fixture))

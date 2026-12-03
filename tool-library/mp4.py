"""The three MP4 contracts shared by standalone, batch and Hub calls."""
from decimal import Decimal
import json
from pathlib import Path

from core import ToolError

INPUT_OPTIONS = ["-protocol_whitelist", "file", "-f", "mov", "-enable_drefs", "0"]


def contracts():
    entries = json.loads(Path(__file__).with_name("mp4-tools.json").read_text(encoding="utf-8"))
    by_name = {entry["id"]: entry for entry in entries}
    trim = by_name["video.trim_clip"]["input"]
    by_name["video.batch"]["input"]["$defs"] = {
        **trim["$defs"], "probe": by_name["video.probe"]["input"],
        "trim": {key: value for key, value in trim.items() if key != "$defs"},
    }
    return by_name


def mp4_path(workspace, name, *, output=False):
    path = workspace.path(name, allow_new=output)
    if path.suffix.lower() != ".mp4":
        raise ToolError("只接受工作区内的 MP4 路径")
    return path


def probe_mp4(workspace, args):
    path = mp4_path(workspace, args["src"])
    raw = workspace.run("ffprobe", ["-v", "error", *INPUT_OPTIONS,
        "-show_entries", "format=duration:stream=codec_type,codec_name,width,height", "-of", "json", "-i", path], timeout=10)
    data = json.loads(raw)
    video = next((item for item in data["streams"] if item["codec_type"] == "video"), None)
    audio = next((item for item in data["streams"] if item["codec_type"] == "audio"), None)
    if video is None:
        raise ToolError("输入没有视频轨")
    duration = data.get("format", {}).get("duration")
    return {"duration_s": float(duration) if duration and duration != "N/A" else None,
            "width": video.get("width"), "height": video.get("height"),
            "video_codec": video.get("codec_name"), "audio_codec": audio.get("codec_name") if audio else None}


def seconds(value):
    total = Decimal(0)
    for component in str(value).split(":"):
        total = 60 * total + Decimal(component)
    if not total.is_finite() or not 0 <= total <= 86400:
        raise ToolError("时间须在 0 至 86400 秒之间")
    return total


def trim_mp4(workspace, args):
    source = mp4_path(workspace, args["src"])
    mp4_path(workspace, args["out"], output=True)
    start, end = seconds(args["start"]), seconds(args["end"])
    duration = end - start
    if duration < Decimal("0.001"):
        raise ToolError("end 必须比 start 大至少 0.001 秒")
    source_duration = probe_mp4(workspace, {"src": args["src"]})["duration_s"]
    if source_duration is not None and end > Decimal(str(source_duration)):
        raise ToolError("end 超出源视频时长")
    mode = args.get("mode", "copy")
    codecs = ["-c", "copy"] if mode == "copy" else ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"]
    def produce(staged):
        workspace.run("ffmpeg", ["-nostdin", "-v", "error", "-ss", format(start, "f"), *INPUT_OPTIONS, "-i", source,
            "-t", format(duration, "f"), "-map", "0:v:0", "-map", "0:a:0?", *codecs, "-y", staged], timeout=30, capture=False)
    output = workspace.publish(args["out"], produce)
    return {"out": workspace.relative(output), "mode": mode, "requested_duration_s": float(duration)}


def batch_mp4(workspace, args):
    operations = {"probe": probe_mp4, "trim": trim_mp4}
    results = []
    for job in args["jobs"]:
        op = job["op"]
        try:
            results.append({"op": op, "result": operations[op](workspace, job["args"])})
        except (ToolError, OSError) as exc:
            results.append({"op": op, "error": str(exc)})
            if args.get("on_error", "stop") == "stop":
                break
    return {"results": results, "skipped": len(args["jobs"]) - len(results)}

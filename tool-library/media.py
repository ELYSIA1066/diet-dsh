"""FFmpeg and FFprobe tools for media inspection and production."""
from fractions import Fraction
import json
import re
import subprocess

from core import (SRC, OUT, ToolError, array, choice, contains, field, integer, number, obj, text, written)
from mp4 import batch_mp4, contracts, probe_mp4, trim_mp4

MEDIA = {".mp4": "mov", ".mov": "mov", ".m4a": "mov", ".mkv": "matroska", ".webm": "matroska",
         ".avi": "avi", ".wav": "wav", ".flac": "flac", ".mp3": "mp3", ".ogg": "ogg", ".aac": "aac",
         ".png": "png_pipe", ".jpg": "jpeg_pipe"}
FLAG = {"type": "boolean"}
VFIX = "a.mp4"
AFIX = "tone.wav"


def media_in(workspace, name):
    path = workspace.path(name)
    format_name = MEDIA.get(path.suffix.lower())
    if not format_name:
        raise ToolError("Unsupported media extension")
    return ["-protocol_whitelist", "file", "-f", format_name, "-i", str(path)]


def probe(workspace, src):
    return json.loads(workspace.run("ffprobe", ["-v", "error", "-show_streams", "-show_format",
                                               "-show_chapters", "-of", "json", *media_in(workspace, src)]))


def fmt_duration(info):
    return round(float(info["format"].get("duration", "0")), 3)


def media_duration(workspace, args):
    info = probe(workspace, args["src"])
    if not any(item["codec_type"] in ("audio", "video") for item in info["streams"]):
        raise ToolError("No audio or video stream")
    return {"value": fmt_duration(info)}


def stream(info, kind):
    for value in info["streams"]:
        if value["codec_type"] == kind:
            return value
    raise ToolError(f"No {kind} stream")


def ratio(value):
    try:
        return round(float(Fraction(str(value).replace(":", "/"))), 5)
    except (ValueError, ZeroDivisionError):
        return None


def select_tracks(info, kind):
    return [{key: value.get(key) for key in ("index", "codec_name", "channels", "sample_rate")
             if key in value} | {"language": value.get("tags", {}).get("language", "und")}
            for value in info["streams"] if value["codec_type"] == kind]


def media_write(workspace, out, inputs, options, *, before=()):
    prefix = ["-nostdin", "-v", "error", "-filter_threads", "1", "-filter_complex_threads", "1"]
    def produce(staged):
        argv = [*prefix, *before]
        for src in inputs:
            argv.extend(media_in(workspace, src))
        workspace.run("ffmpeg", [*argv, *options, "-threads", "1", "-y", str(staged)], timeout=45, capture=False)
    return workspace.write(out, produce)


VC = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000"]
AUDIO = ["-vn", "-map", "0:a:0"]
EVEN = {"type": "integer", "minimum": 16, "maximum": 3840, "multipleOf": 2}
DIMENSIONS = {"width": EVEN, "height": EVEN}
FIT = obj(DIMENSIONS)
MATCH = {"type": "number", "minimum": -30, "maximum": -5}
TIME = number(0, 86400)
SPEED = number(0.5, 2)
SHORT = text("New metadata or title text.", maximum=100)
COLOR = choice("black", "white", "gray")


def video_scale(width, height):
    return (f"scale={width}:{height}:force_original_aspect_ratio=decrease:"
            f"force_divisible_by=2,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1")


def media_concat(workspace, args):
    sources = args["sources"]
    profile = args["profile"]
    width, height = profile["width"], profile["height"]
    fps, rate = profile["fps"], profile["sample_rate"]
    chain = []
    tags = []
    for index in range(len(sources)):
        chain.extend([
            f"[{index}:v:0]{video_scale(width,height)},fps={fps},setpts=PTS-STARTPTS[v{index}]",
            f"[{index}:a:0]aresample={rate},aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS[a{index}]",
        ])
        tags.append(f"[v{index}][a{index}]")
    chain.append("".join(tags) + f"concat=n={len(sources)}:v=1:a=1[v][a]")
    return media_write(workspace, args["out"], sources,
                       ["-filter_complex", ";".join(chain), "-map", "[v]", "-map", "[a]", *VC, "-ar", rate])


def assert_delivery(workspace, args):
    info = probe(workspace, args["src"])
    spec = args["target"]
    video, audio = stream(info, "video"), stream(info, "audio")
    actual = {"width": video["width"], "height": video["height"], "video_codec": video["codec_name"],
              "audio_codec": audio["codec_name"], "fps": ratio(video["avg_frame_rate"]),
              "seconds": fmt_duration(info)}
    mismatch = [key for key, value in spec.items() if key not in ("seconds", "tolerance") and actual[key] != value]
    if abs(actual["seconds"] - spec["seconds"]) > spec["tolerance"]:
        mismatch.append("seconds")
    return {"ok": not mismatch, "actual": actual, "mismatch": mismatch}


def diagnostic(workspace, src, filt):
    executable = workspace.executables["ffmpeg"]
    completed = subprocess.run([executable, "-nostdin", "-hide_banner", *media_in(workspace, src), *AUDIO,
                                "-af", filt, "-f", "null", "-"], cwd=workspace.root,
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                               check=True, timeout=35, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return completed.stderr.decode("utf-8", "replace")


def decibels(content, pattern):
    found = re.findall(pattern, content)
    if not found:
        raise ToolError("FFmpeg did not report the requested audio statistic")
    return None if found[-1] in ("-inf", "inf") else float(found[-1])


def register_video(catalog):
    examples = {
        "video.probe": ({"src": VFIX}, field("width", 320)),
        "video.trim_clip": ({"src": VFIX, "start": 0.5, "end": 2, "mode": "reencode", "out": "v_trim.mp4"},
                            lambda result, w: result.get("out") == "v_trim.mp4" and fmt_duration(probe(w, "v_trim.mp4")) == 1.5),
        "video.batch": ({"jobs": [{"op": "probe", "args": {"src": VFIX}}]},
                        lambda result, w: result["results"][0]["result"]["height"] == 180),
    }
    handlers = {"video.probe": probe_mp4, "video.trim_clip": trim_mp4, "video.batch": batch_mp4}
    for name, entry in contracts().items():
        contract = entry["input"]
        sample, check = examples[name]
        catalog.add(name, entry["search"]["summary"] + ". " + entry["search"]["description"],
                    contract["properties"], handlers[name], sample, check, required=contract["required"],
                    effect=entry["policy"]["effect"], driver=entry["runtime"]["driver"], definitions=contract.get("$defs"))

    catalog.add("video.duration", "Measure a local video or audio container duration in seconds",
                {"src": SRC}, media_duration, {"src": VFIX}, field("value", 4.0), driver="ffprobe")
    reports = {
        "frame_rate": lambda i, v: ratio(v["avg_frame_rate"]),
        "frame_count": lambda i, v: int(v.get("nb_frames", 0)),
        "dimensions": lambda i, v: [v["width"], v["height"]],
        "aspect_ratio": lambda i, v: [
            ratio(v.get("sample_aspect_ratio", "1:1")), ratio(v.get("display_aspect_ratio", "16:9")),
        ],
        "bit_rate": lambda i, v: int(v.get("bit_rate", "0")),
        "pixel_format": lambda i, v: v["pix_fmt"],
        "color_tags": lambda i, v: {key: v.get(key) for key in ("color_primaries", "color_transfer", "color_space", "color_range")},
        "rotation": lambda i, v: next((side["rotation"] for side in v.get("side_data_list", []) if "rotation" in side), 0),
        "codec_profile": lambda i, v: [v["codec_name"], v.get("profile")],
        "container_tags": lambda i, v: i["format"].get("tags", {}),
        "audio_tracks": lambda i, v: select_tracks(i, "audio"),
        "subtitle_tracks": lambda i, v: select_tracks(i, "subtitle"),
        "time_base": lambda i, v: v["time_base"],
        "chapters": lambda i, v: [
            {key: chapter.get(key) for key in ("start_time", "end_time", "tags")} for chapter in i["chapters"]
        ],
        "field_order": lambda i, v: v.get("field_order", "unknown"),
        "start_clock": lambda i, v: [float(v.get("start_time", 0)), float(i["format"].get("start_time", 0))],
        "stream_layout": lambda i, v: [track["codec_type"] for track in i["streams"]],
        "encoder_delay": lambda i, v: round(float(stream(i, "audio").get("start_time", 0)) - float(v.get("start_time", 0)), 5),
    }
    summary_fields = ("dimensions", "frame_rate", "codec_profile", "pixel_format", "audio_tracks", "subtitle_tracks")

    def inspect_video(workspace, args):
        info = probe(workspace, args["src"])
        video = stream(info, "video")
        report = args.get("report", "summary")
        if report == "summary":
            return {key: reports[key](info, video) for key in summary_fields}
        return {"value": reports[report](info, video)}

    report_schema = {
        **choice("summary", *reports),
        "default": "summary",
        "description": "Choose a single metadata field or the summary of dimensions, frame rate, format, and tracks.",
    }
    catalog.add("video.inspect",
                "Inspect video dimensions, FPS, codec profile, pixel format and audio or subtitle tracks in one read. "
                "Select one report for rotation, frame count, tags, aspect ratio, chapters, timing or another field.",
                {"src": SRC, "report": report_schema}, inspect_video, {"src": VFIX}, field("dimensions", [320, 180]),
                required=["src"], driver="ffprobe")

    def transform(name, desc, args, example, flags, suffix=".mp4", check=None):
        out = "v_"+name+suffix
        def run(w,a):
            return media_write(w,a["out"],[a["src"]],flags(a))
        catalog.add("video."+name,desc,{"src":SRC,"out":OUT,**args},run,{"src":VFIX,"out":out,**example},
                    written(out,check),driver="ffmpeg")

    transform("fit_canvas","Scale and letterbox with square pixels to a target resolution", {"canvas":FIT},
              {"canvas":{"width":352,"height":198}},lambda a:["-vf",video_scale(**a["canvas"]),*VC])
    transform("resize_exact","Resize the raster to exact dimensions, allowing distortion",DIMENSIONS,
              {"width":256,"height":144},lambda a:["-vf",f"scale={a['width']}:{a['height']}",*VC])
    transform("crop_rect","Cut a rectangular pixel region from each frame",
              {"rect":obj({"x":integer(),"y":integer(),**DIMENSIONS})},
              {"rect":{"x":20,"y":10,"width":200,"height":120}},
              lambda a:["-vf","crop={width}:{height}:{x}:{y}".format(**a["rect"]),*VC])
    transform("change_fps","Resample consecutive frames to a target rate without changing duration",
              {"fps":integer(1,120)},{"fps":30},lambda a:["-vf",f"fps={a['fps']}",*VC])
    transform("rotate_quarter","Rotate physical frames by a quarter or half turn",
              {"turn":choice("clockwise","counterclockwise","half")},{"turn":"clockwise"},
              lambda a:["-vf",{"clockwise":"transpose=clock","counterclockwise":"transpose=cclock","half":"hflip,vflip"}[a["turn"]],*VC])
    transform("mirror","Mirror video on the horizontal or vertical axis",{"axis":choice("horizontal","vertical")},
              {"axis":"horizontal"},lambda a:["-vf",{"horizontal":"hflip","vertical":"vflip"}[a["axis"]],*VC])
    transform("change_speed","Adjust playback speed and keep audio in sync",{"factor":SPEED},{"factor":1.5},
              lambda a:["-vf",f"setpts=PTS/{a['factor']}","-af",f"atempo={a['factor']}",*VC])
    transform("mute","Remove all audio and leave compressed video intact",{}, {},lambda a:["-map","0:v:0","-c:v","copy","-an"])
    transform("remux_matroska","Repackage video and audio into Matroska without re-encoding",{}, {},
              lambda a:["-map","0:v:0","-map","0:a:0?","-c","copy"],".mkv")
    transform("web_proxy","Make a smaller H.264 editing proxy with low-latency settings",{"height":EVEN},
              {"height":90},lambda a:["-vf",f"scale=-2:{a['height']}",*VC,"-preset","ultrafast","-crf","30","-movflags","+faststart"])
    transform("fade_edges","Apply a video fade-in and an explicitly positioned fade-out",
              {"in_s":number(0.01,12),"out_at":TIME,"out_s":number(0.01,12)},{"in_s":0.2,"out_at":3.5,"out_s":0.5},
              lambda a:["-vf",f"fade=t=in:d={a['in_s']},fade=t=out:st={a['out_at']}:d={a['out_s']}",*VC])
    transform("extract_frame","Save the frame at an exact timestamp as a PNG",{"at_seconds":TIME},{"at_seconds":1.0},
              lambda a:["-ss",a["at_seconds"],"-map","0:v:0","-frames:v","1"],".png",
              lambda p:p.read_bytes().startswith(b"\x89PNG"))
    transform("contact_sheet","Generate a PNG grid of sampled video frames",
              {"grid":obj({"columns":integer(1,8),"rows":integer(1,8),"tile_width":EVEN,"interval_seconds":number(0.05,60)})},
              {"grid":{"columns":2,"rows":2,"tile_width":160,"interval_seconds":1}},
              lambda a:["-vf","fps=1/{interval_seconds},scale={tile_width}:-1,tile={columns}x{rows}".format(**a["grid"]),"-frames:v","1"],".png")
    transform("strip_metadata","Remove container metadata while copying all streams",{}, {},
              lambda a:["-map","0","-map_metadata","-1","-c","copy"])
    transform("set_title","Set an MP4 container title without re-encoding",{"title":SHORT},
              {"title":"Asset Review"},lambda a:["-map","0","-c","copy","-metadata",f"title={a['title']}"])
    transform("delogo","Mask a small rectangular logo using surrounding pixels",
              {"region":obj({"x":integer(4,4000),"y":integer(4,4000),**DIMENSIONS})},
              {"region":{"x":12,"y":12,"width":100,"height":40}},
              lambda a:["-vf","delogo=x={x}:y={y}:w={width}:h={height}".format(**a["region"]),*VC])
    transform("grayscale","Convert the video stream to grayscale for monochrome review",{}, {},
              lambda a:["-vf","hue=s=0",*VC])
    transform("sharpen","Increase luma detail at the specified sharpening strength",{"amount":number(0,2)},
              {"amount":1.2},lambda a:["-vf",f"unsharp=5:5:{a['amount']}",*VC])
    transform("blur","Blur video for a defocused background or comparison",{"sigma":number(0.1,35)},
              {"sigma":2},lambda a:["-vf",f"gblur=sigma={a['sigma']}",*VC])
    transform("burn_timecode","Burn a timecode overlay into a review copy",
              {"fps":integer(1,60)},{"fps":24},
              lambda a:["-vf",f"drawtext=timecode='00\\:00\\:00\\:00':rate={a['fps']}:fontcolor=white:fontsize=20:x=10:y=10",*VC])
    transform("encode_delivery","Encode H.264/AAC with specified delivery quality and audio bit rate",
              {"profile":obj({"crf":integer(14,32),"preset":choice("fast","medium","slow"),"audio_kbps":integer(64,320)})},
              {"profile":{"crf":19,"preset":"fast","audio_kbps":128}},
              lambda a:[*VC,"-preset",a["profile"]["preset"],"-crf",a["profile"]["crf"],"-b:a",f"{a['profile']['audio_kbps']}k","-movflags","+faststart"])

    profile = obj({**DIMENSIONS, "fps":integer(1,60), "sample_rate":integer(8000,96000)})
    catalog.add("video.concat_delivery","Concatenate local clips in supplied order and normalize raster, FPS and audio layout",
                {"sources":array(SRC,2,12),"profile":profile,"out":OUT},media_concat,
                {"sources":[VFIX,"b.mp4"],"profile":{"width":320,"height":180,"fps":24,"sample_rate":48000},"out":"v_concat.mp4"},
                written("v_concat.mp4",lambda p:p.stat().st_size>1000),driver="ffmpeg")
    target = obj({**DIMENSIONS,"fps":number(1,120),"seconds":TIME,"tolerance":number(0,2),
                  "video_codec":choice("h264","hevc","vp9","av1"),"audio_codec":choice("aac","mp3","opus","flac")})
    catalog.add("video.check_delivery","Check final codec, resolution, frame rate and duration against numeric tolerances",
                {"src":SRC,"target":target},assert_delivery,
                {"src":VFIX,"target":{"width":320,"height":180,"fps":24,"seconds":4,"tolerance":0.08,"video_codec":"h264","audio_codec":"aac"}},
                field("ok",True),driver="ffprobe")

    def mux(w,a):
        sub = w.path(a["subtitle"])
        if sub.suffix.lower() != ".srt":
            raise ToolError("Subtitle input must be SRT")
        def produce(out):
            w.run("ffmpeg",["-nostdin","-v","error",*media_in(w,a["src"]),"-protocol_whitelist","file","-f","srt","-i",sub,
                            "-map","0:v:0","-map","0:a:0?","-map","1:0","-c","copy","-c:s","mov_text",
                            "-metadata:s:s:0","language="+a["language"],"-y",out],capture=False)
        return w.write(a["out"],produce)
    catalog.add("video.mux_subtitles","Add an SRT soft subtitle track to an MP4 without re-encoding media streams",
                {"src":SRC,"subtitle":SRC,"out":OUT,"language":choice("zho","eng","jpn","und")},mux,
                {"src":VFIX,"subtitle":"captions.srt","out":"v_mux.mp4","language":"zho"},
                lambda r,w: r["path"]=="v_mux.mp4" and bool(select_tracks(probe(w,r["path"]),"subtitle")),driver="ffmpeg")
    def alternate_audio(w,a):
        return media_write(w,a["out"],[a["src"],a["audio"]],["-map","0:v:0","-map","1:a:0","-c:v","copy","-c:a","aac","-shortest"])
    catalog.add("video.replace_audio","Replace the video audio track from a separate local input",
                {"src":SRC,"audio":SRC,"out":OUT},alternate_audio,{"src":VFIX,"audio":AFIX,"out":"v_replace.mp4"},written("v_replace.mp4"),driver="ffmpeg")
    def edit_list(w,a):
        info=probe(w,a["src"])
        intervals=a["intervals"]
        length=fmt_duration(info)
        errors=[i+1 for i,x in enumerate(intervals) if not 0<=x["start"]<x["end"]<=length]
        return {"valid":not errors,"outside_source":errors,"requested_seconds":round(sum(x["end"]-x["start"] for x in intervals),3)}
    catalog.add("video.validate_edit_list","Validate an edit decision list against the source duration and sum requested time",
                {"src":SRC,"intervals":array(obj({"start":TIME,"end":TIME}),1,40)},edit_list,
                {"src":VFIX,"intervals":[{"start":0.5,"end":2.5},{"start":3,"end":3.5}]},field("requested_seconds",2.5))


def register_audio(catalog):
    def duration(workspace, args):
        info = probe(workspace, args["src"])
        stream(info, "audio")
        return {"value": fmt_duration(info)}

    catalog.add("audio.duration", "Read audio program duration in seconds", {"src": SRC}, duration,
                {"src": AFIX}, field("value", 4.0), driver="ffprobe")

    reports = {
        "sample_rate": lambda audio: int(audio["sample_rate"]),
        "channel_layout": lambda audio: [audio["channels"], audio.get("channel_layout")],
        "codec": lambda audio: [audio["codec_name"], audio["sample_fmt"]],
        "sample_depth": lambda audio: audio.get("bits_per_sample"),
    }

    def inspect(workspace, args):
        audio = stream(probe(workspace, args["src"]), "audio")
        report = args.get("report", "summary")
        if report == "summary":
            return {key: read(audio) for key, read in reports.items()}
        return {"value": reports[report](audio)}

    audio_report = {
        **choice("summary", *reports),
        "default": "summary",
        "description": "Select metadata for the first audio track, including sampling rate in Hz and stored bits per sample.",
    }
    catalog.add("audio.inspect",
                "Inspect the first audio track in local media. Read sample rate, channels and layout, "
                "codec and sample format, or stored PCM depth together or individually.",
                {"src": SRC, "report": audio_report}, inspect, {"src": AFIX}, field("sample_rate", 48000),
                required=["src"], driver="ffprobe")

    def measure_peak(w,a):
        data=diagnostic(w,a["src"],"volumedetect")
        return {"peak_db":decibels(data,r"max_volume: ([-.\d]+|-inf) dB"),
                "mean_db":decibels(data,r"mean_volume: ([-.\d]+|-inf) dB")}
    def loudness(w,a):
        data=diagnostic(w,a["src"],"ebur128=peak=true")
        summary=data.rsplit("Summary:",1)[-1]
        return {"integrated_lufs":decibels(summary,r"I:\s+([-.\d]+|-inf)\s+LUFS"),
                "range_lu":decibels(summary,r"LRA:\s+([-.\d]+)\s+LU"),
                "true_peak_db":decibels(summary,r"Peak:\s+([-.\d]+|-inf)\s+dBFS")}
    def detect_silence(w,a):
        raw=diagnostic(w,a["src"],f"silencedetect=noise={a['threshold_db']}dB:d={a['min_seconds']}")
        intervals=[{"start":float(s),"end":float(e)} for s,e in zip(
            re.findall(r"silence_start:\s*([-.\d]+)",raw),re.findall(r"silence_end:\s*([-.\d]+)",raw))]
        return {"intervals":intervals,"count":len(intervals)}
    catalog.add("audio.peak_level","Measure average and sample peak level in dB",{"src":SRC},measure_peak,
                {"src":AFIX},lambda r,w:-30<r["peak_db"]<0,driver="ffmpeg")
    catalog.add("audio.loudness","Measure EBU R128 integrated loudness, range and true peak",
                {"src":SRC},loudness,{"src":AFIX},lambda r,w:-30<r["integrated_lufs"]<0,driver="ffmpeg")
    catalog.add("audio.detect_silence","List silence intervals beyond a minimum duration",
                {"src":SRC,"threshold_db":number(-100,0),"min_seconds":number(0.01,120)},detect_silence,
                {"src":AFIX,"threshold_db":-50,"min_seconds":0.2},field("count",0),driver="ffmpeg")

    def effect(name,desc,fields,example,flags,suffix=".wav"):
        out="a_"+name+suffix
        catalog.add("audio."+name,desc,{"src":SRC,"out":OUT,**fields},
                    lambda w,a:media_write(w,a["out"],[a["src"]],[*AUDIO,*flags(a)]),
                    {"src":AFIX,"out":out,**example},written(out),driver="ffmpeg")

    effect("extract_pcm","Extract the first audio track as uncompressed PCM WAV",{}, {},lambda a:["-c:a","pcm_s16le"])
    effect("extract_aac","Encode a local audio track for MP4 delivery as M4A",
           {"kbps":integer(64,320)},{"kbps":128},lambda a:["-c:a","aac","-b:a",f"{a['kbps']}k"],".m4a")
    effect("encode_flac","Create a lossless FLAC audio archive",{}, {},lambda a:["-c:a","flac"],".flac")
    effect("encode_mp3","Create a portable MP3 listening copy",
           {"kbps":integer(64,320)},{"kbps":128},lambda a:["-c:a","libmp3lame","-b:a",f"{a['kbps']}k"],".mp3")
    effect("normalize_loudness","Normalize audio or a video's audio track to delivery LUFS and true peak",
           {"target":obj({"lufs":number(-35,-5),"peak_db":number(-9,-0.1),"range_lu":number(1,18)})},
           {"target":{"lufs":-18,"peak_db":-2,"range_lu":7}},
           lambda a:["-af","loudnorm=I={lufs}:TP={peak_db}:LRA={range_lu}".format(**a["target"]),"-ar","48000"])
    effect("gain","Apply a fixed decibel gain to audio",{"db":number(-35,24)},{"db":-3},
           lambda a:["-af",f"volume={a['db']}dB"])
    effect("downmix_mono","Downmix all channels to one coherent mono output",{}, {},lambda a:["-ac","1"])
    effect("stereo_dual_mono","Duplicate a mono program into separate left/right channels",{}, {},lambda a:["-af","pan=stereo|FL=c0|FR=c0"])
    effect("resample","Change the audio clock rate in Hz",{"hz":integer(8000,96000)},{"hz":44100},lambda a:["-ar",a["hz"]])
    effect("trim","Extract a sample range by start and duration in seconds",
           {"start":TIME,"seconds":number(0.01,3600)},{"start":0.25,"seconds":1.5},lambda a:["-ss",a["start"],"-t",a["seconds"]])
    effect("tempo","Change speed without intentionally shifting pitch",{"factor":SPEED},{"factor":1.1},
           lambda a:["-af",f"atempo={a['factor']}"])
    effect("fade","Fade audio in and out at specified time points",
           {"window":obj({"in_s":number(0.01,20),"out_at":TIME,"out_s":number(0.01,20)})},
           {"window":{"in_s":0.3,"out_at":3.5,"out_s":0.5}},
           lambda a:["-af","afade=t=in:d={in_s},afade=t=out:st={out_at}:d={out_s}".format(**a["window"])])
    effect("delay","Add silence before all audio channels",{"milliseconds":integer(1,60000)},{"milliseconds":250},
           lambda a:["-af",f"adelay={a['milliseconds']}:all=1"])
    effect("pad_tail","Append silence of a fixed duration to the audio tail",{"seconds":number(0.01,60)},{"seconds":0.5},
           lambda a:["-af",f"apad=pad_dur={a['seconds']}"])
    effect("highpass","Reduce low-frequency rumble below a cutoff",{"hz":integer(10,15000)},{"hz":120},
           lambda a:["-af",f"highpass=f={a['hz']}"])
    effect("lowpass","Reduce high-frequency energy above a cutoff",{"hz":integer(10,20000)},{"hz":3000},
           lambda a:["-af",f"lowpass=f={a['hz']}"])
    effect("notch","Cut a narrow band around a center frequency",{"hz":integer(10,20000),"q":number(0.1,50)},{"hz":60,"q":5},
           lambda a:["-af",f"equalizer=f={a['hz']}:t=q:w={a['q']}:g=-18"])
    effect("denoise","Reduce steady noise using FFmpeg FFT noise reduction",{"reduction_db":number(0.01,30)},
           {"reduction_db":8},lambda a:["-af",f"afftdn=nr={a['reduction_db']}"])
    effect("compress_dynamics","Reduce dynamic range above a linear threshold",
           {"threshold":number(0.001,1),"ratio":number(1,20)},{"threshold":0.1,"ratio":3},
           lambda a:["-af",f"acompressor=threshold={a['threshold']}:ratio={a['ratio']}"])
    effect("limit_peak","Limit output sample peaks to a linear amplitude ceiling",
           {"ceiling":number(0.063,1)},{"ceiling":0.6},lambda a:["-af",f"alimiter=level=0:limit={a['ceiling']}"])
    effect("remove_leading_silence","Trim silence at the start only, retaining internal pauses",
           {"threshold_db":number(-90,-1)},{"threshold_db":-55},lambda a:["-af",f"silenceremove=start_periods=1:start_threshold={a['threshold_db']}dB"])
    def waveform(w,a):
        sizes=f"{a['width']}x{a['height']}"
        return media_write(w,a["out"],[a["src"]],["-filter_complex",f"[0:a:0]showwavespic=s={sizes}[v]",
                                                     "-map","[v]","-frames:v","1"])
    catalog.add("audio.waveform_png","Draw a PNG waveform for spotting silence or level changes",
                {"src":SRC,**DIMENSIONS,"out":OUT},waveform,{"src":AFIX,"width":320,"height":90,"out":"a_waveform.png"},
                written("a_waveform.png",lambda p:p.read_bytes().startswith(bytes.fromhex("89504e47"))),driver="ffmpeg")

    def mix(w,a):
        gains=a["levels"]
        filt=f"[0:a]volume={gains['first']}[x];[1:a]volume={gains['second']}[y];[x][y]amix=inputs=2:normalize=0"
        return media_write(w,a["out"],a["sources"],["-filter_complex",filt,"-c:a","pcm_s16le"])
    catalog.add("audio.mix_two","Mix two tracks with independent linear gains",
                {"sources":array(SRC,2,2),"levels":obj({"first":number(0,2),"second":number(0,2)}),"out":OUT},
                mix,{"sources":[AFIX,AFIX],"levels":{"first":0.5,"second":0.2},"out":"a_mix.wav"},written("a_mix.wav"),driver="ffmpeg")
    def crossfade(w,a):
        return media_write(w,a["out"],a["sources"],["-filter_complex",f"acrossfade=d={a['seconds']}","-c:a","pcm_s16le"])
    catalog.add("audio.crossfade_pair","Join two tracks with an overlapping audio crossfade",
                {"sources":array(SRC,2,2),"seconds":number(0.05,20),"out":OUT},
                crossfade,{"sources":[AFIX,AFIX],"seconds":0.6,"out":"a_crossfade.wav"},
                written("a_crossfade.wav"),driver="ffmpeg")

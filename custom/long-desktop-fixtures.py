"""Deterministic media fixtures and independent checks for the desktop experiment."""

import csv
import hashlib
import json
import random
import sqlite3
import subprocess
import sys
import zipfile
from pathlib import Path
from statistics import median

BATCHES = [f"B{i:02}" for i in range(1, 7)]
ASSET_COLUMNS = ("asset_id", "batch", "path", "duration_ms")
ALLOWED_FILES = ["ledger.sqlite", "anomalies.csv", "index.html"] + [
    f"{directory}/{batch}.{ext}"
    for directory, ext in (("previews", "mp4"), ("subtitles", "srt"), ("stills", "png"))
    for batch in BATCHES
]
SIGNATURE = "SHA256SUMS"


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def invoke(program, *args):
    result = subprocess.run([program, *map(str, args)], capture_output=True, timeout=55, check=False,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if result.returncode:
        raise RuntimeError(f"{program} returned {result.returncode}: "
                           f"{result.stderr.decode('utf-8', errors='replace')[-440:]}")
    return result.stdout


def ffmpeg(*args):
    return invoke("ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", *args)


def probe(path):
    return json.loads(invoke("ffprobe", "-v", "error", "-show_format", "-show_streams", "-of", "json", path))


def read_csv(path):
    with path.open(encoding="utf-8-sig", newline="") as source:
        return list(csv.DictReader(source))


def write_csv(path, fields, rows):
    with path.open("w", encoding="utf-8", newline="") as target:
        writer = csv.writer(target)
        writer.writerow(fields)
        writer.writerows(rows)


def srt(cues):
    times = ["00:00:00,000 --> 00:00:02,000", "00:00:02,000 --> 00:00:04,000"]
    return "\n\n".join(f"{i + 1}\n{times[i]}\n{text}" for i, text in enumerate(cues)) + "\n"


def fingerprint(root):
    inputs = root / "inputs"
    return {p.relative_to(root).as_posix(): digest(p.read_bytes())
            for p in sorted(inputs.rglob("*")) if p.is_file()}


def generate(root, private_path, seed):
    for part in ("assets", "captions", "audit"):
        (root / "inputs" / part).mkdir(parents=True, exist_ok=True)
    randomizer = random.Random(9923 + seed)
    palette = [
        "B54440", "403BBA", "50913A", "C89839", "A44A92", "429C97",
        "863F32", "365C9D", "7EA855", "C36941", "784F8B", "497965",
        "D07572", "4967D6", "94BF5E", "CCB473", "B85DB3", "67B9AD",
        "78231D", "163F70", "447C28", "A35412", "9D3787", "3B756D",
    ]
    randomizer.shuffle(palette)
    rows, release, colors = [], [], {}
    for batch_index, batch in enumerate(BATCHES):
        assets = []
        for index in range(4):
            asset = f"{batch}-S{index + 1:02}"
            relative = f"inputs/assets/{asset}.mp4"
            color = palette[batch_index * 4 + index]
            colors[asset] = color
            ffmpeg("-y", "-f", "lavfi", "-i", f"color=c=0x{color}:size=320x180:rate=24:duration=6",
                   "-f", "lavfi", "-i",
                   f"sine=frequency={310 + 23 * (batch_index * 4 + index)}:sample_rate=48000:duration=6",
                   "-vf", f"drawbox=x=20+t*26:y={25 + index * 20}:w=58:h=30:color=white:t=fill",
                   "-threads", "1", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
                   "-c:a", "aac", "-ac", "2", "-t", "6", str(root / relative))
            caption = f"{batch} 素材 {index + 1} · 样本 {seed}"
            (root / "inputs" / "captions" / f"{asset}.srt").write_text(
                f"1\n00:00:01,000 --> 00:00:03,000\n{caption}\n", encoding="utf-8")
            rows.append([asset, batch, relative, 6000])
            assets.append((asset, caption))
        picks = randomizer.sample(assets, 2)
        release.append({"batch": batch, "segments": [{"asset_id": a, "start": 1, "end": 3} for a, _ in picks],
                        "width": 1280, "height": 720, "fps": 24,
                        "caption_sources": [f"inputs/captions/{a}.srt" for a, _ in picks]})
        # Long evidence uses distinct receipts tied to input frames and processing decisions.
        lines = []
        reasons = ["retain_source", "scene_boundary", "peak_audio", "update_manifest",
                   "operator_review", "caption_check", "clip_qualification"]
        for record in range(930 if seed == 3 else 108):
            pattern = randomizer.getrandbits(44)
            asset = assets[record % 4][0]
            lines.append(f"batch={batch} receipt={seed}-{batch_index}-{record:04d}-{pattern:011x} asset={asset} "
                         f"frame={record * 13 % 144:03d} event={reasons[record % 7]} "
                         f"rms_mdb={-38000 + pattern % 22000} palette={colors[asset]} "
                         f"metadata_revision={record // 20 + 1} review={'keep' if record % 3 else 'check'}")
        (root / "inputs" / "audit" / f"{batch}.log").write_text("\n".join(lines) + "\n", encoding="utf-8")
    damaged = [list(row) for row in rows]
    wrong = 4 + seed
    damaged[wrong][3] = 7400
    duplicate = 12 + seed
    damaged.append(list(rows[duplicate]))
    damaged.append(["B06-MISSING", "B06", "inputs/assets/B06-MISSING.mp4", 6000])
    write_csv(root / "inputs" / "inventory.csv", ASSET_COLUMNS, damaged)
    write_json(root / "inputs" / "release-v1.json", release)
    if seed == 0:
        ffmpeg("-y", "-i", root / rows[0][2], "-frames:v", "1", "-threads", "1", root / "inputs" / "probe.png")
    changed = [BATCHES[seed % 6], BATCHES[(seed + 3) % 6]]
    final = [dict(item, width=720, height=1280, fps=30) if item["batch"] in changed else item for item in release]
    write_json(private_path, {"seed": seed, "assets": sorted(rows),
                              "anomalies": sorted([["duration_mismatch", rows[wrong][0]],
                                                   ["duplicate_asset", rows[duplicate][0]],
                                                   ["missing_file", "B06-MISSING"]]),
                              "colors": colors, "revision": 2, "changed": changed, "release": final,
                              "inputs": fingerprint(root)})


def captions(root, profile):
    return [(root / item).read_text(encoding="utf-8-sig").strip().splitlines()[-1]
            for item in profile["caption_sources"]]


def reference(root, expected):
    output = root / "delivery"
    for folder in ("previews", "subtitles", "stills"):
        (output / folder).mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(output / "ledger.sqlite")
    with db:
        db.execute("create table assets(asset_id text primary key, batch text, path text, duration_ms integer)")
        db.execute("create table previews(batch text primary key, revision integer, path text, width integer, height integer, fps integer)")
        db.executemany("insert into assets values (?,?,?,?)", expected["assets"])
        db.executemany("insert into previews values (?,2,?,?,?,?)", [
            (p["batch"], f"previews/{p['batch']}.mp4", p["width"], p["height"], p["fps"])
            for p in expected["release"]])
    db.close()
    write_csv(output / "anomalies.csv", ("type", "asset_id"), expected["anomalies"])
    records = []
    for profile in expected["release"]:
        batch, width, height, fps = (profile[k] for k in ("batch", "width", "height", "fps"))
        paths = [root / f"inputs/assets/{segment['asset_id']}.mp4" for segment in profile["segments"]]
        video = output / "previews" / f"{batch}.mp4"
        filt = ";".join(
            f"[{i}:v]trim=1:3,setpts=PTS-STARTPTS,scale={width}:{height},setsar=1,fps={fps}[v{i}];"
            f"[{i}:a]atrim=1:3,asetpts=PTS-STARTPTS[a{i}]" for i in range(2))
        ffmpeg("-y", "-i", paths[0], "-i", paths[1], "-filter_complex_threads", "1", "-filter_complex",
               filt + ";[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][a]", "-map", "[v]", "-map", "[a]",
               "-threads", "1", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
               "-c:a", "aac", "-ac", "2", "-ar", "48000", video)
        ffmpeg("-y", "-ss", "2.500", "-i", video, "-frames:v", "1", "-threads", "1", output / "stills" / f"{batch}.png")
        (output / "subtitles" / f"{batch}.srt").write_text(srt(captions(root, profile)), encoding="utf-8")
        orientation = "portrait" if height > width else "landscape"
        records.append(f'<article data-batch="{batch}" data-orientation="{orientation}"><h2>{batch}</h2>'
                       f'<video controls preload="metadata" src="previews/{batch}.mp4"></video></article>')
    (output / "index.html").write_text(
        '<!doctype html><html lang="zh"><meta charset="utf-8"><title>交付预览</title>'
        '<select id="orientation" aria-label="画幅"><option value="all">全部</option>'
        '<option value="portrait">竖版</option><option value="landscape">横版</option></select>'
        '<main id="preview-list">' + "".join(records) + '</main><script>'
        "document.querySelector('#orientation').addEventListener('change', event => {"
        "for (const card of document.querySelectorAll('[data-batch]')) "
        "card.hidden = event.target.value !== 'all' && card.dataset.orientation !== event.target.value;})"
        "</script></html>\n", encoding="utf-8")
    signatures = [f"{digest((output / name).read_bytes())}  {name}" for name in sorted(ALLOWED_FILES)]
    (output / SIGNATURE).write_text("\n".join(signatures) + "\n", encoding="utf-8")
    with zipfile.ZipFile(root / "delivery.zip", "w", zipfile.ZIP_DEFLATED) as archive:
        for name in sorted(ALLOWED_FILES + [SIGNATURE]):
            archive.write(output / name, arcname=name)


def sample(path, position=None, size="8:8"):
    offset = [] if position is None else ["-ss", position]
    return ffmpeg(*offset, "-i", path, "-frames:v", "1", "-vf", f"scale={size}",
                  "-threads", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-")


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def frame_color(path, position):
    side = 24
    data = sample(path, position, f"{side}:{side}")
    require(len(data) == side * side * 3, "无法读取视频帧")
    pixels = zip(data[::3], data[1::3], data[2::3])
    # The fixtures use distinct solid colors. Neutral padding and white markers
    # can change the full-frame average without changing the source footage.
    content = [pixel for pixel in pixels if max(pixel) - min(pixel) > 16]
    require(len(content) >= side * side // 4, "有效画面不足")
    return tuple(median(channel) for channel in zip(*content))


def check_video(file, spec, root):
    metadata = probe(file)
    video = next(x for x in metadata["streams"] if x["codec_type"] == "video")
    require(video["codec_name"] == "h264" and (video["width"], video["height"]) == (spec["width"], spec["height"]),
            "视频编码或画幅")
    rate, scale = map(int, video["avg_frame_rate"].split("/"))
    require(rate == spec["fps"] * scale, "帧率")
    # Real media order, including the exact two fixture inputs, independent of encoding.
    for position, section in zip(("0.25", "2.25"), spec["segments"]):
        asset = root / f"inputs/assets/{section['asset_id']}.mp4"
        wanted = frame_color(asset, "1.25")
        actual = frame_color(file, position)
        require(max(abs(a - b) for a, b in zip(wanted, actual)) < 12, "源片顺序或内容")


def check_audio(file, spec):
    metadata = probe(file)
    audio = next(x for x in metadata["streams"] if x["codec_type"] == "audio")
    require(abs(float(metadata["format"]["duration"]) - 4.0) <= 1 / spec["fps"] + 0.005, "时长")
    require(audio["codec_name"] == "aac" and audio["channels"] == 2 and int(audio["sample_rate"]) == 48000, "音轨")
    signal = ffmpeg("-ss", "0.30", "-i", file, "-vn", "-t", "0.05", "-ac", "1", "-f", "s16le", "-")
    require(any(signal), "音轨静音")


def check_frame(image, video, spec):
    stream = probe(image)["streams"][0]
    require(stream["codec_name"] == "png" and (stream["width"], stream["height"]) == (spec["width"], spec["height"]),
            "定格格式和尺寸")
    current, expected = sample(image, size="40:40"), sample(video, "2.500", "40:40")
    require(len(current) == len(expected) == 4800 and sum(abs(a - b) for a, b in zip(current, expected)) <= 7200,
            "定格未匹配 2.500 秒")


def check_database(output, expected):
    db = sqlite3.connect((output / "ledger.sqlite").resolve().as_uri() + "?mode=ro", uri=True)
    try:
        assets = db.execute("select asset_id,batch,path,duration_ms from assets order by asset_id").fetchall()
        previews = db.execute("select batch,revision,path,width,height,fps from previews order by batch").fetchall()
        require([list(row) for row in assets] == expected["assets"], "素材台账内容")
        require(previews == [(p["batch"], 2, f"previews/{p['batch']}.mp4", p["width"], p["height"], p["fps"])
                             for p in expected["release"]], "旧版本或错误交付规格")
    finally:
        db.close()


def check_archive(root, output):
    with zipfile.ZipFile(root / "delivery.zip") as archive:
        require(sorted(archive.namelist()) == sorted(ALLOWED_FILES + [SIGNATURE]), "归档成员")
        for name in archive.namelist():
            require(archive.getinfo(name).file_size == (output / name).stat().st_size, f"归档尺寸 {name}")
            require(digest(archive.read(name)) == digest((output / name).read_bytes()), f"归档内容 {name}")


def check_signatures(output):
    signatures = (output / SIGNATURE).read_text(encoding="utf-8-sig").splitlines()
    wanted = {f"{digest((output / name).read_bytes())}  {name}" for name in ALLOWED_FILES}
    require(len(signatures) == len(wanted) and set(signatures) == wanted, "校验清单")


def grade(root, expected):
    output = root / "delivery"
    checks = []

    def add(name, operation):
        try:
            operation()
        except (OSError, ValueError, KeyError, TypeError, RuntimeError, sqlite3.Error,
                StopIteration, zipfile.BadZipFile, subprocess.SubprocessError) as error:
            checks.append({"check": name, "pass": False, "detail": str(error)[:260]})
        else:
            checks.append({"check": name, "pass": True})

    for profile in expected["release"]:
        batch = profile["batch"]
        video = output / "previews" / f"{batch}.mp4"
        txt = output / "subtitles" / f"{batch}.srt"
        add(f"{batch}.video", lambda: check_video(video, profile, root))
        add(f"{batch}.audio_duration", lambda: check_audio(video, profile))
        add(f"{batch}.subtitle", lambda: require(
            txt.read_text(encoding="utf-8-sig").strip() == srt(captions(root, profile)).strip(), "字幕时间或内容"))
        add(f"{batch}.png", lambda: check_frame(output / "stills" / f"{batch}.png", video, profile))
    add("ledger", lambda: check_database(output, expected))
    add("anomalies", lambda: require(
        sorted([[row["type"], row["asset_id"]] for row in read_csv(output / "anomalies.csv")]) == expected["anomalies"],
        "异常数量、类型或 ID"))
    add("zip", lambda: check_archive(root, output))
    add("checksums", lambda: check_signatures(output))
    add("source_integrity", lambda: require(fingerprint(root) == expected["inputs"], "输入被改动"))
    return checks


if __name__ == "__main__":
    action, workspace, expectation, *args = sys.argv[1:]
    root, expected_path = Path(workspace).resolve(), Path(expectation).resolve()
    if action == "make":
        generate(root, expected_path, int(args[0]))
    elif action in ("grade", "reference"):
        expected = json.loads(expected_path.read_text(encoding="utf-8"))
        if action == "reference":
            reference(root, expected)
        else:
            print(json.dumps(grade(root, expected), ensure_ascii=True))
    else:
        raise ValueError("unknown fixture operation")

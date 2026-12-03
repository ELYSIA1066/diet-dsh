"""Independent ground truth for tasks with several real tool routes."""
from collections import Counter
import csv
from hashlib import sha256
import io
import json
from pathlib import PurePosixPath
from zipfile import ZipFile

from PIL import Image

from core import Workspace, encoded


def value(result, _read):
    return result["value"]


def route(domain, tool, args, projection=value):
    return {"key": f"hub_{domain}:{tool}", "tool": tool, "args": args, "projection": projection}


def json_file(result, read):
    return json.loads(read(result["path"]))


def csv_text(headers, rows):
    stream = io.StringIO(newline="")
    writer = csv.DictWriter(stream, headers)
    writer.writeheader()
    writer.writerows(rows)
    return stream.getvalue().encode("utf-8")


def write(root, name, data):
    file = root / name
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_bytes(data)
    return name


def simple_tasks(root, variant):
    block = f"v{variant}"
    count = 3 + variant * 3
    members = {
        "project/README.md": b"# Fixture readme\n",
        "project/LICENSE": b"Synthetic license notice\n",
        "project/src/main.py": b"print('sample')\n",
        "project/tests/test_main.py": b"def test_one():\n    assert True\n",
        "project/package.json": b'{"name":"peer-fixture"}\n',
        "project/.github/workflows/run.yml": b"name: Synthetic pipeline\n",
        "project/docs/guide.md": b"# Work sample\n",
        "project/assets/empty.txt": b"",
        f"project/data/variant-{variant}.csv": b"key,value\nid,3\n",
    }
    relative_files = {f"{block}/{name}": data for name, data in members.items()}
    for name, data in relative_files.items():
        write(root, name, data)
    directory = f"{block}/project"
    asset = f"{directory}/README.md"
    dirs = {"directory": directory}
    listed = sorted(relative_files)
    yield "files.inventory", listed, [
        route("file", "file.list", dirs, lambda d, _: sorted(d["value"])),
        route("project", "project.write_source_inventory", dirs | {"out": f"{block}/inventory-list.json"},
              lambda r, read: sorted(x["path"] for x in json_file(r, read)["files"])),
        route("file", "file.write_inventory", dirs | {"out": f"{block}/inventory-files.json"},
              lambda r, read: sorted(x["path"] for x in json_file(r, read)["files"])),
    ]
    patterns = [
        ("readmes", [asset], lambda p: PurePosixPath(p).stem.casefold() == "readme"),
        ("license_files", [f"{directory}/LICENSE"], lambda p: PurePosixPath(p).stem.casefold() in {"license", "copying", "licence"}),
        ("test_files", [f"{directory}/tests/test_main.py"], lambda p: PurePosixPath(p).name.startswith("test_")),
        ("dependency_files", [f"{directory}/package.json"], lambda p: PurePosixPath(p).name == "package.json"),
        ("ci_workflows", [f"{directory}/.github/workflows/run.yml"], lambda p: "/.github/workflows/" in p),
        ("entrypoints", [f"{directory}/src/main.py"], lambda p: PurePosixPath(p).name == "main.py"),
    ]
    for name, expected, match in patterns:
        yield f"project.{name}", sorted(expected), [
            route("project", f"project.{name}", dirs, lambda r, _: sorted(r["value"])),
            route("file", "file.list", dirs, lambda r, _, f=match: sorted(p for p in r["value"] if f(p))),
        ]
    folders = Counter(PurePosixPath(p).suffix.lower() for p in listed)
    yield "files.extension_counts", dict(folders), [
        route("file", "file.extension_counts", dirs),
        route("file", "file.list", dirs, lambda r, _: dict(Counter(PurePosixPath(p).suffix.lower() for p in r["value"]))),
    ]
    yield "files.size", round(sum(map(len, members.values())) / 1000, 3), [
        route("file", "file.folder_size", dirs),
        route("file", "file.write_inventory", dirs | {"out": f"{block}/inventory-size.json"},
              lambda r, read: round(sum(x["kb"] for x in json_file(r, read)["files"]), 3)),
    ]
    hash_value = sha256(relative_files[asset]).hexdigest()
    yield "files.sha256", hash_value, [
        route("file", "file.sha256", {"src": asset}),
        route("file", "file.checksum_manifest", {"sources": [asset], "out": f"{block}/hash.json"},
              lambda r, read: json_file(r, read)["files"][0]["sha256"]),
    ]
    yield "files.is_empty", True, [
        route("file", "file.is_empty", {"src": f"{directory}/assets/empty.txt"}),
        route("file", "file.stat", {"src": f"{directory}/assets/empty.txt"}, lambda r, _: r["value"]["kb"] == 0),
        route("file", "file.zero_length_files", dirs, lambda r, _: f"{directory}/assets/empty.txt" in r["value"]),
    ]
    yield "files.find_csv", [f"{directory}/data/variant-{variant}.csv"], [
        route("file", "file.glob", dirs | {"pattern": f"{directory}/*.csv"}, lambda r, _: sorted(r["value"])),
        route("file", "file.list", dirs, lambda r, _: sorted(p for p in r["value"] if p.endswith(".csv"))),
        route("local_ops", "search.ripgrep_files", {"dir": directory, "glob": "*.csv", "limit": 20},
              lambda r, _: sorted(f"{directory}/{p.removeprefix('./')}" for p in r["files"])),
    ]

    columns = ["id", "team", "note", "cost"]
    records = [{"id": str(i % 3), "team": ["beta", "alpha", "γ"][i % (2 + variant % 2)],
                "note": "comma, line\nquoted" if i == 1 else "event Ω", "cost": str(i)}
               for i in range(count)]
    csv_name = write(root, f"{block}/table.csv", csv_text(columns, records))
    table = {"src": csv_name}
    inspect = lambda prop: route("data", "csv.inspect", table, lambda r, _: r["value"][prop])
    yield "csv.rows", count, [route("data", "csv.row_count", table), inspect("rows"),
         route("data", "csv.to_json", table | {"out": f"{block}/rowcount.json"}, lambda r, read: len(json_file(r, read)))]
    yield "csv.headers", columns, [route("data", "csv.column_names", table), inspect("columns")]
    yield "csv.preview", records[:2], [route("data", "csv.row_window", table | {"offset": 0, "limit": 2}), inspect("preview")]
    team_counts = dict(Counter(r["team"] for r in records))
    yield "csv.groups", team_counts, [
        route("data", "csv.group_count", table | {"column": "team"}),
        route("data", "csv.value_counts", table | {"column": "team", "limit": 30}, lambda r, _: dict(r["value"])),
        route("data", "csv.pivot_count", table | {"row": "id", "column": "team", "out": f"{block}/pivot.csv"},
              lambda r, read: totals(read(r["path"]))),
    ]
    yield "csv.distinct", sorted(team_counts), [
        route("data", "csv.distinct_values", table | {"column": "team"}),
        route("data", "csv.group_count", table | {"column": "team"}, lambda r, _: sorted(r["value"])),
    ]
    duplicates = sorted([[key, n] for key, n in Counter(x["id"] for x in records).items() if n > 1])
    as_duplicates = lambda rows: sorted([[r["key"][0], r["count"]] for r in rows])
    yield "csv.duplicate_ids", duplicates, [
        route("data", "csv.duplicate_keys", table | {"keys": ["id"]}, lambda r, _: as_duplicates(r["value"])),
        route("data", "csv.write_duplicate_report", table | {"keys": ["id"], "out": f"{block}/duplicate.json"},
              lambda r, read: as_duplicates(json_file(r, read)["issues"])),
    ]
    arr = [{"key": i, "active": True} for i in range(count)]
    array_src = write(root, f"{block}/array.json", encoded(arr))
    yield "json.array_count", count, [
        route("data", "json.array_size", {"src": array_src, "pointer": ""}),
        route("data", "json.inspect", {"src": array_src}, lambda r, _: r["value"]["size"]),
        route("data", "json.pointer", {"src": array_src, "pointer": ""}, lambda r, _: len(r["value"])),
    ]
    payload = {"a/b": {"k~v": [None, f"contains Ω {variant}"]}, "metadata": {"state": None}, "records": arr}
    doc = {"src": write(root, f"{block}/data.json", encoded(payload))}
    pointer = "/a~1b/k~0v/1"
    yield "json.scalar_at_pointer", payload["a/b"]["k~v"][1], [
        route("data", "json.pointer", doc | {"pointer": pointer}),
        route("data", "json.extract_pointer", doc | {"pointer": pointer, "out": f"{block}/scalar.json"}, json_file),
        route("data", "json.flatten_scalars", doc | {"out": f"{block}/flat-pointer.json"},
              lambda r, read: json_file(r, read)[pointer]),
    ]
    yield "json.null_paths", sorted(["/a~1b/k~0v/0", "/metadata/state"]), [
        route("data", "json.inspect", doc | {"report": "null_paths"}, lambda r, _: sorted(r["value"])),
        route("data", "json.flatten_scalars", doc | {"out": f"{block}/flat-nulls.json"},
              lambda r, read: sorted(k for k, v in json_file(r, read).items() if v is None)),
    ]

    lines = ["# Review Ω", "plain", "Anchor one", "", "anchor two"] + ["plain " + str(i) for i in range(count)]
    log = {"src": write(root, f"{block}/read.txt", ("\r\n".join(lines) + "\r\n").encode())}
    yield "text.number_of_lines", len(lines), [
        route("document", "text.count", log | {"report": "lines"}),
        route("document", "text.line_window", log | {"start": 1, "count": 120}, lambda r, _: len(r["value"])),
        route("document", "text.write_lines_json", log | {"out": f"{block}/textlines.json"},
              lambda r, read: len(json_file(r, read))),
    ]
    yield "text.literal_search", [3, 5], [
        route("document", "text.search_literal", log | {"query": "anchor"}, lambda r, _: [x["line"] for x in r["value"]]),
        route("local_ops", "search.ripgrep", {"pattern": "anchor", "fixed": True, "ignore_case": True,
              "dir": block, "glob": "read.txt", "limit": 40}, lambda r, _: [x["line"] for x in r["matches"]]),
    ]
    fence = chr(96) * 3
    fenced = f"\n{fence}text\n# Configuration example\n{fence}\n" if variant else ""
    md = {"src": write(root, f"{block}/guide.md", ("# Package Ω\n" + fenced + "\n## Review\n").encode())}
    yield "markdown.heading_count", 2, [
        route("writing", "doc.heading_hierarchy", md, lambda r, _: r["heading_count"]),
        route("writing", "doc.toc_generate", md, lambda r, _: r["entries"]),
        route("document", "markdown.outline", md, lambda r, _: len(r["value"])),
    ]

    starts = [(100, 500), (600, 800), (900, 1200)] if not variant else [(0, 2400), (300, 500), (1300, 2000)]
    entries = [f"{i}\n00:00:{s//1000:02},{s%1000:03} --> 00:00:{e//1000:02},{e%1000:03}\nCaption {i} Ω\n"
               for i, (s, e) in enumerate(starts, 1)]
    subtitles = {"src": write(root, f"{block}/caption.srt", "\n".join(entries).encode())}
    expected = [i for i, (start, end) in enumerate(starts, 1)
                if any(start < p_end and p_start < end for p_start, p_end in starts[:i - 1])]
    yield "subtitle.overlaps", expected, [
        route("document", "subtitle.overlaps", subtitles),
        route("document", "subtitle.parse_srt", subtitles, lambda r, _: overlap_cues(r["value"])),
        route("document", "subtitle.validate_srt", subtitles |
              {"rules": {"min_gap_ms": 0, "max_end_ms": 5000, "min_duration_ms": 1}},
              lambda r, _: [x["cue"] for x in r["violations"] if "insufficient_gap" in x["reasons"]]),
    ]
    yield "subtitle.search", [2], [
        route("document", "subtitle.search_cues", subtitles | {"query": "caption 2"}),
        route("document", "subtitle.parse_srt", subtitles,
              lambda r, _: [x["index"] for x in r["value"] if "caption 2" in x["text"].casefold()]),
    ]

    archive_path = f"{block}/known.zip"
    archived = {"one.txt": b"header line\n", "more/two.txt": ("entry Ω " + str(variant)).encode()}
    if variant:
        archived["row.csv"] = b"x,y\n4,5\n"
    with ZipFile(root / archive_path, "w") as zip_out:
        zip_out.writestr("more/", b"")
        for name, body in archived.items():
            zip_out.writestr(name, body)
    archive = {"src": archive_path}
    yield "zip.file_count", len(archived), [
        route("file", "archive.list_zip", archive | {"report": "file_count"}),
        route("file", "archive.zip_glob", archive | {"pattern": "*"}, lambda r, _: sum(not p.endswith("/") for p in r["value"])),
    ]
    yield "zip.member_digest", sha256(archived["more/two.txt"]).hexdigest(), [
        route("file", "archive.zip_member_hash", archive | {"member": "more/two.txt"}),
        route("file", "archive.extract_zip_member", archive | {"member": "more/two.txt", "out": f"{block}/member-hash.txt"},
              lambda r, read: sha256(read(r["path"])).hexdigest()),
    ]
    yield "zip.preview", archived["more/two.txt"].decode(), [
        route("file", "archive.zip_preview_text", archive | {"member": "more/two.txt", "max_chars": 120}),
        route("file", "archive.extract_zip_member", archive | {"member": "more/two.txt", "out": f"{block}/member-preview.txt"},
              lambda r, read: read(r["path"]).decode("utf-8")),
    ]


def totals(raw):
    values = Counter()
    for row in csv.DictReader(io.StringIO(raw.decode("utf-8-sig"))):
        values.update({key: int(n) for key, n in row.items() if key != "id"})
    return dict(values)


def overlap_cues(cues):
    return [cue["index"] for i, cue in enumerate(cues)
            if any(cue["start_ms"] < old["end_ms"] and old["start_ms"] < cue["end_ms"] for old in cues[:i])]


def media_tasks(root, variant, original):
    block = f"v{variant}"
    width, height, fps, seconds, channels = original
    file = f"{block}/video.mp4"
    src = {"src": file}
    info = {"width": width, "height": height, "fps": fps, "seconds": seconds,
            "video_codec": "h264", "audio_codec": "aac", "tolerance": 0.09}
    case_duration = lambda n: round(float(n), 1)
    probe = lambda f: route("video", "video.probe", src, lambda r, _: f(r))
    inspect = lambda report, read=value: route("video", "video.inspect", src | {"report": report}, read)
    batch_probe = lambda f: route("video", "video.batch", {"jobs": [{"op": "probe", "args": src}]},
                                   lambda r, _: f(r["results"][0]["result"]))
    delivery = lambda f: route("video", "video.check_delivery", src | {"target": info}, lambda r, _: f(r["actual"]))
    dims = lambda r: [r["width"], r["height"]]
    yield "video.dimensions", [width, height], [inspect("dimensions"), probe(dims), batch_probe(dims), delivery(dims)]
    yield "video.duration", case_duration(seconds), [
        route("video", "video.duration", src, lambda r, _: case_duration(r["value"])),
        route("audio", "audio.duration", src, lambda r, _: case_duration(r["value"])),
        probe(lambda r: case_duration(r["duration_s"])),
        batch_probe(lambda r: case_duration(r["duration_s"])),
    ]
    yield "video.fps", float(fps), [inspect("frame_rate"), delivery(lambda r: r["fps"])]
    yield "video.codec", "h264", [
        probe(lambda r: r["video_codec"]),
        inspect("codec_profile", lambda r, _: r["value"][0]),
        delivery(lambda r: r["video_codec"]),
    ]
    get_audio = lambda k: inspect("audio_tracks", lambda r, _: r["value"][0][k])
    audio_info = lambda report, read=value: route("audio", "audio.inspect", src | {"report": report}, read)
    yield "audio.codec", "aac", [audio_info("codec", lambda r, _: r["value"][0]), get_audio("codec_name"),
         probe(lambda r: r["audio_codec"])]
    yield "audio.channels", channels, [audio_info("channel_layout", lambda r, _: r["value"][0]), get_audio("channels")]
    yield "audio.sample_rate", 48000, [
        audio_info("sample_rate", lambda r, _: int(r["value"])),
        inspect("audio_tracks", lambda r, _: int(r["value"][0]["sample_rate"])),
    ]
    args = src | {"start": 0.5, "end": 1.5, "mode": "reencode", "out": f"{block}/trim-one.mp4"}
    yield "video.trim", [width, height, 1.0, "h264", "aac"], [
        route("video", "video.trim_clip", args, lambda r, read: media_details(root, r["out"])),
        route("video", "video.batch", {"jobs": [{"op": "trim", "args": args | {"out": f"{block}/trim-batch.mp4"}}]},
              lambda r, read: media_details(root, r["results"][0]["result"]["out"])),
    ]

    path = f"{block}/pixels.png"
    image = Image.new("RGB", (width, height), (64 + variant, 102, 155))
    image.save(root / path)
    size = {"width": width // 2, "height": height // 2}
    yield "image.resize_same_ratio", [*size.values(), [64 + variant, 102, 155]], [
        route("image", f"image.{name}", {"src": path, "out": f"{block}/image-{name}.png"} | options,
              lambda r, _: image_details(root / r["path"]))
        for name, options in (
            ("resize_exact", size), ("thumbnail", size), ("cover_crop", size),
            ("letterbox", {"layout": size | {"background": [0, 0, 0]}}),
        )
    ]


def media_details(root, name):
    data = json.loads(Workspace(root).run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", root / name]))
    video = next(s for s in data["streams"] if s["codec_type"] == "video")
    audio = next(s for s in data["streams"] if s["codec_type"] == "audio")
    return [video["width"], video["height"], round(float(data["format"]["duration"]), 1), video["codec_name"], audio["codec_name"]]


def image_details(path):
    with Image.open(path) as image:
        pixels = image.convert("RGB")
        pixel = list(pixels.getpixel((0, 0)))
        if pixels.getcolors(maxcolors=1) != [(image.width * image.height, tuple(pixel))]:
            return [image.width, image.height, "unequal pixels"]
        return [image.width, image.height, pixel]

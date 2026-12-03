"""Check replacement routes for heading reports and media duration through real stdio."""
import argparse
import asyncio
from contextlib import AsyncExitStack
from pathlib import Path
import wave

from core import Workspace
from deployment import session
from quality_peers import exercise, local_server
from quality_scores import export_csv, json_text


MARKDOWN = (
    ("# Release\n\n## 交付\n##### Checks\n###### Notes\n", [(1, 1, "Release"), (3, 2, "交付"), (4, 5, "Checks"), (5, 6, "Notes")],
     ["- [Release](#release)", "  - [交付](#交付)"]),
    ("# Top\n````txt\n# False\n```\n## Still code\n````\n~~~sample\n### False too\n~~~\n### Real\n",
     [(1, 1, "Top"), (10, 3, "Real")], ["- [Top](#top)", "    - [Real](#real)"]),
    ("Reference to #tag in prose\n# title one\n\n#### Part - A\n### Lower  \n", [(2, 1, "title one"), (4, 4, "Part - A"), (5, 3, "Lower")],
     ["- [title one](#title-one)", "      - [Part - A](#part---a)", "    - [Lower](#lower)"]),
    ("Ingredients\n===========\n\nA note.\n", [], []),
    ("# Controls\n## Before\n```mermaid\n# Hidden in diagram\n```\n## After\n", [(1, 1, "Controls"), (2, 2, "Before"), (6, 2, "After")],
     ["- [Controls](#controls)", "  - [Before](#before)", "  - [After](#after)"]),
)


def route(domain, name, args):
    return {"key": f"hub_{domain}:{name}", "tool": name, "args": args, "projection": lambda row, _: row}


def fixtures(root):
    for i, (md, headings, toc) in enumerate(MARKDOWN):
        name = f"headings-{i}.md"
        (root / name).write_text(md, encoding="utf-8", newline="")
        outline = {"value": [[level, title] for _, level, title in headings]}
        hierarchy = {"heading_count": len(headings), "h1_count": sum(level == 1 for _, level, _ in headings),
                     "skipped_levels": [{"line": line, "from": f"h{before}", "to": f"h{after}"}
                                        for (_, before, _), (line, after, _) in zip(headings, headings[1:]) if after > before + 1]}
        yield i, "outline", outline, route("document", "markdown.outline", {"src": name}), "outline"
        yield i, "toc", {"entries": len(toc), "toc": "\n".join(toc)}, route("writing", "doc.toc_generate", {"src": name}), "toc"
        yield i, "hierarchy", hierarchy, route("writing", "doc.heading_hierarchy", {"src": name}), None

    for i, seconds in enumerate((1.25, 2.5)):
        name = f"audio-{i}.wav"
        with wave.open(str(root / name), "wb") as file:
            file.setparams((i + 1, 2, 16000, 0, "NONE", "not compressed"))
            file.writeframes(bytes(int(seconds * 16000 * (i + 1) * 2)))
        yield i, "audio-duration", {"value": seconds}, route("audio", "audio.duration", {"src": name}), None

    video = root / "silent.mp4"
    Workspace(root).run("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x96:r=24:d=2",
                                  "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", str(video)], capture=False)
    yield 0, "video-duration", {"value": 2.0}, route("video", "video.duration", {"src": video.name}), None


def replacement(test, mode):
    case = test["group"]
    if case in ("audio-duration", "video-duration"):
        return route("video", "video.duration", test["route"]["args"])
    args = test["route"]["args"] | ({"report": mode} if mode else {})
    return route("writing", "doc.heading_hierarchy", args)


async def run(root, phase):
    rows = []
    for repeat in (1, 2):
        workspace = root / f"mcp-{phase}-{repeat}"
        workspace.mkdir()
        cases = list(fixtures(workspace))
        async with AsyncExitStack() as stack:
            clients = {domain: await stack.enter_async_context(session(local_server(domain, workspace)))
                       for domain in ("audio", "document", "video", "writing")}
            for variant, group, expected, original, mode in (cases if repeat == 1 else reversed(cases)):
                test = {"group": group, "route": original}
                invoke = original if phase == "before" else replacement(test, mode)
                domain = invoke["key"].split(":", 1)[0][4:]
                response = await exercise(clients[domain], workspace, variant, repeat, group, expected, invoke)
                rows.append(response | {"stage": phase, "replaces": original["key"], "arguments": invoke["args"]})
    (root / f"mcp-{phase}.json").write_text(json_text(rows) + "\n", encoding="utf-8")
    if phase == "after":
        from json import loads
        previous = loads((root / "mcp-before.json").read_text(encoding="utf-8"))
        export_csv(root / "mcp-comparisons.csv", previous + rows,
                   ["stage", "group", "tool", "replaces", "variant", "repeat", "valid", "passed", "reason", "elapsed_ms", "reply_kb"])
        if not all(row["passed"] for row in rows):
            raise ValueError("The replacement lost a verified result")
    print(json_text({"stage": phase, "calls": len(rows), "passed": sum(row["passed"] for row in rows)}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", choices=("before", "after"))
    parser.add_argument("root", type=Path)
    args = parser.parse_args()
    asyncio.run(run(args.root.resolve(strict=True), args.stage))

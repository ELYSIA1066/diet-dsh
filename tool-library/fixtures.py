"""Deterministic inputs and independent acceptance checks for the workflows."""
import csv
import gzip
import io
import json
from pathlib import Path
import sqlite3
import tarfile
import zipfile

from PIL import Image, ImageDraw

from core import Workspace, digest
from data_tools import seed_db
from documents import read_srt
from files import manifest, zip_encode
from media import probe, select_tracks, stream

CAPTIONS = """1
00:00:00,500 --> 00:00:01,700
<i>opening</i>

2
00:00:02,100 --> 00:00:03,100
middle

3
00:00:04,100 --> 00:00:05,100
closing
"""
NOTES = """# Delivery

## Review
- [x] baseline
- [ ] check duration
[Review](https://example.com/review)

FENCED

amber lake
amber lake
 leading space


Unicode ◇ test.
""".replace("FENCED","\x60\x60\x60json\n{\"status\":true}\n\x60\x60\x60")
MEDIA = """id,file,duration_s,type
A,a.mp4,4,video
B,b.mp4,4,video
B,b_shadow.mp4,4,video
C,tiles.png,0,image
"""
TASKS = """task,asset_id,status
X1,A,ready
X2,B,review
X3,Z,missing
"""
UNIQUE = """id,file,duration_s,type
A,a.mp4,4,video
B,b.mp4,4,video
C,tiles.png,0,image
"""
REPORTS = ("duplicate.json","missing.json","conflict.json")
BUNDLE_FILES = ("ledger.db","issues.json","ledger.csv")


def source_video(w,name,size,hz):
    width,height=size
    w.run("ffmpeg",["-nostdin","-v","error","-f","lavfi","-i",f"testsrc2=s={width}x{height}:r=24:d=4",
                    "-f","lavfi","-i",f"sine=frequency={hz}:sample_rate=48000:duration=4",
                    "-c:v","libx264","-pix_fmt","yuv420p","-threads","1","-c:a","aac","-y",w.root/name],capture=False)


def write_text(path,content):
    path.write_bytes(content.encode("utf-8"))


def create(root, *, full=False):
    root=Path(root)
    root.mkdir(parents=True)
    w=Workspace(root)
    for name,size,hz in [("a.mp4",(320,180),440),("b.mp4",(240,240),523),("c.mp4",(400,224),659)]:
        source_video(w,name,size,hz)
    image=Image.new("RGBA",(96,64),(0,0,0,0))
    draw=ImageDraw.Draw(image)
    draw.rectangle((8,8,87,55),fill=(224,64,26,255))
    draw.rectangle((10,12,22,27),fill=(25,100,210,255))
    image.save(root/"tiles.png")
    write_text(root/"captions.srt",CAPTIONS)
    write_text(root/"media.csv",MEDIA)
    write_text(root/"tasks.csv",TASKS)
    w.write_json("deliveries.json",{"items":[{"id":"A","planned":4},{"id":"B","planned":5}],"version":1})
    if not full:
        return
    w.run("ffmpeg",["-nostdin","-v","error","-f","lavfi","-i","sine=frequency=440:sample_rate=48000:duration=4",
                    "-metadata","title=Test Tone","-y",root/"tone.wav"],capture=False)
    write_text(root/"unique.csv",UNIQUE)
    write_text(root/"comparison.csv","id,planned,duration_s\nA,4,4\nB,5,4\n")
    write_text(root/"notes.md",NOTES)
    write_text(root/"front.md","---\ntitle: Fixture\nstatus: draft\n---\n# Example\n")
    write_text(root/"app.log","2026-01-26T01:00:00Z INFO start\n2026-01-26T01:00:01Z WARN retry\n"
               "2026-01-26T01:00:02Z ERROR missing asset\n2026-01-26T01:00:03Z INFO end\n")
    w.write_json("example_issues.json",{"type":"sample","issues":[{"key":"A"}]})
    seed_db(w,{"out":"fixture.db","tables":[{"name":"media","source":"media.csv"}]})
    (root/"assets").mkdir()
    for name,content in {"a.txt":"alpha\n","b.txt":"alpha\n","c.csv":"id,n\n1,2"}.items():
        write_text(root/"assets"/name,content)
    w.write_json("manifest.json",{"algorithm":"sha256","files":manifest(w,["assets/a.txt","assets/c.csv"])})
    zip_encode(root/"bundle.zip",[(name,root/name) for name in ("assets/a.txt","assets/c.csv","manifest.json")])
    (root/"sample.gz").write_bytes(gzip.compress(b"alpha\n",mtime=0))
    with tarfile.open(root/"sample.tar","w") as tar:
        tar.add(root/"assets/a.txt",arcname="assets/a.txt")
    make_git_fixture(w)


def make_git_fixture(w):
    repo=w.root/"repo"
    (repo/".github/workflows").mkdir(parents=True)
    files={
        "main.py":'"""Shape helpers."""\nimport math\nSCALE: int = 2\n# TODO add unit docs\n'
                  'def area(radius: float) -> float:\n    if radius < 0: return 0.0\n    return math.pi * radius**2\n'
                  'class Box:\n    def label(self):\n        return str(SCALE)\n',
        "test_main.py":"from main import area\n\ndef test_zero():\n    assert area(0) == 0\n",
        "README.md":"# Fixture\n","LICENSE":"Fixture only\n",
        "requirements.txt":"# local dependencies\nPillow>=10\n",
        "package.json":'{"dependencies":{"zod":"^3.24.0"},"scripts":{"check":"node --check index.js"}}\n',
        "demo.ini":"[render]\nquality=high\n",
        "demo.xml":"<project><name>Fixture</name></project>\n",
        "demo.env":"MODE=debug\nREGION=local\nMODE=release\n",
        ".editorconfig":"root=true\n\n[*.py]\nindent_size=4\n",
        ".gitignore":"*.tmp\n", "draft.tmp":"ignored\n",
        ".github/workflows/check.yml":"name: Check\njobs: {}\n",
    }
    for name,body in files.items():
        write_text(repo/name,body)
    def git(*args):
        return w.run("git",["-c","user.name=Library Fixture","-c","user.email=fixture@example.invalid",
                             "-c","commit.gpgsign=false","-c","core.autocrlf=false","-c","core.hooksPath=NUL",*args],directory=repo)
    git("init","-b","main")
    git("add","--all")
    git("commit","-m","Initial fixture")
    git("tag","v0.1.0")
    write_text(repo/"README.md","# Fixture\n\nReview ready.\n")
    git("add","README.md")
    git("commit","-m","Review pass")


def media_outcome(root):
    w=Workspace(root)
    info=probe(w,"delivery.mp4")
    video,audio=stream(info,"video"),stream(info,"audio")
    subtitle=select_tracks(info,"subtitle")
    with Image.open(w.path("contact.png")) as image:
        image.verify()
    with Image.open(w.path("contact.png")) as image:
        shot=image.size
    temp=w.run("ffmpeg",["-nostdin","-v","error","-i",w.path("delivery.mp4"),
                          "-map","0:s:0","-c:s","srt","-f","srt","-"])
    timings=[(cue["start_ms"],cue["end_ms"]) for cue in read_srt(temp.decode("utf-8"))]
    duration=float(info["format"]["duration"])
    valid=(
        (video["width"],video["height"],video["codec_name"],audio["codec_name"],video["avg_frame_rate"])
            == (320,180,"h264","aac","24/1")
        and abs(duration-6)<0.15 and shot==(320,180) and timings==[(500,1700),(2100,3100),(4100,5100)]
        and len(subtitle)==1 and subtitle[0]["language"]=="zho"
    )
    return {"passed":valid,"seconds":duration,"raster":[video["width"],video["height"]],"contactSheet":list(shot),
            "subtitleMs":timings,"clipSha256":digest(w.path("delivery.mp4"))}


def data_outcome(root):
    w=Workspace(root)
    report=json.loads(w.read("issues.json"))
    expected={"duplicate_keys":1,"missing_ref":1,"numeric_conflict":1}
    problems={value["type"]:value for value in report["issues"]}
    issues_ok=report["counts"]==expected and (
        problems["duplicate_keys"]["key"]==["B"] and problems["missing_ref"]["key"]=="Z" and
        (problems["numeric_conflict"]["key"],problems["numeric_conflict"]["expected"],problems["numeric_conflict"]["actual"])==("B",5,4)
    )
    with sqlite3.connect(w.path("ledger.db").as_uri()+"?mode=ro",uri=True) as db:
        rows=db.execute("SELECT task, asset_id, media_file, status FROM ledger ORDER BY task").fetchall()
        integrity=db.execute("PRAGMA quick_check").fetchone()[0]=="ok"
    expected_rows=[("X1","A","a.mp4","ready"),("X2","B","b.mp4","review"),("X3","Z","","missing")]
    rows_ok=rows==expected_rows
    csv_ok=list(csv.DictReader(io.StringIO(w.read_text("ledger.csv"))))==[
        {"task":task,"asset_id":ident,"status":state,"media_file":fp} for task,ident,fp,state in expected_rows]
    with zipfile.ZipFile(w.path("delivery.zip")) as archive:
        contents=sorted(archive.namelist())
        member_ok=contents==sorted([*BUNDLE_FILES,"checksums.json"]) and archive.testzip() is None and all(
            archive.read(name)==w.read(name) for name in contents)
    manifest_ok=json.loads(w.read("checksums.json"))=={"algorithm":"sha256","files":sorted(manifest(w,BUNDLE_FILES),key=lambda x:x["path"])}
    return {"passed":issues_ok and integrity and rows_ok and csv_ok and member_ok and manifest_ok,
            "issueCounts":report["counts"],"rows":len(rows),"members":contents,
            "archiveSha256":digest(w.path("delivery.zip")),"dbIntegrity":integrity}

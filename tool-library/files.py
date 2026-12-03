"""File inventories, integrity checks and bounded local archive operations."""
from collections import Counter
import fnmatch
import gzip
from hashlib import sha256
from io import BytesIO
import json
import mimetypes
from pathlib import PurePosixPath
import shutil
import tarfile
import zipfile

from core import SRC, OUT, ToolError, array, choice, contains, digest, field, integer, obj, text, written

DIR = text("Workspace-relative directory. Use . for workspace root.")
GLOB = text("Path glob such as *.mp4 or assets/*.")
SOURCES = array(SRC,1,64)
MAX_ARCHIVE = 100_000_000
FIX = "assets/a.txt"
ALPHA = b"alpha\n"
ALPHA_HASH = sha256(ALPHA).hexdigest()


def walk_files(w,name):
    source=w.path(name,kind="dir")
    return sorted((p for p in source.rglob("*") if p.is_file() and p.resolve().is_relative_to(source)
                   and not p.is_symlink()),key=lambda p:w.relative(p).casefold())


def metadata(w,p):
    return {"path":w.relative(p),"kb":round(p.stat().st_size/1000,3)}


def manifest(w, sources):
    return [{"path":w.relative(path),"sha256":digest(path),"kb":round(path.stat().st_size/1000,3)}
            for name in sources for path in (w.path(name),)]


def zip_content(workspace, src):
    return zipfile.ZipFile(workspace.path(src))


def checked_zip(archive):
    items=archive.infolist()
    if len(items)>5000 or sum(item.file_size for item in items)>MAX_ARCHIVE:
        raise ToolError("Archive expansion exceeds limits")
    names=[item.filename for item in items]
    if len(names)!=len(set(names)):
        raise ToolError("Archive has duplicate member names")
    return items


def zip_encode(target, named_contents, method=zipfile.ZIP_DEFLATED):
    with zipfile.ZipFile(target,"w",compression=method) as output:
        for name,content in sorted(named_contents):
            entry=zipfile.ZipInfo(name,date_time=(2000,1,1,0,0,0))
            entry.compress_type=method
            entry.external_attr=0o100644<<16
            with output.open(entry,"w") as member:
                if isinstance(content,bytes):
                    member.write(content)
                else:
                    with content.open("rb") as source:
                        shutil.copyfileobj(source,member)


def safe_members(w,sources):
    paths=[w.path(name) for name in sources]
    names=[w.relative(p) for p in paths]
    if len(set(names))!=len(names) or sum(p.stat().st_size for p in paths)>MAX_ARCHIVE:
        raise ToolError("Choose distinct files within the archive limits")
    return list(zip(names,paths))


def archive_zip(w,a):
    named=safe_members(w,a["sources"])
    method=zipfile.ZIP_DEFLATED if a.get("compression","deflate")=="deflate" else zipfile.ZIP_STORED
    return w.write(a["out"],lambda stage:zip_encode(stage,named,method)) | {"members":len(named)}


def entire_manifest(w, src):
    data=json.loads(w.read_text(src))
    rows=data["files"]
    if not isinstance(rows,list) or len(rows)>5000:
        raise ToolError("Invalid file manifest")
    return rows


def manifest_errors(w, rows):
    errors=[]
    for row in rows:
        name=row["path"]
        try:
            local=digest(w.path(name))
        except ToolError:
            errors.append({"path":name,"reason":"missing_or_outside_workspace"})
            continue
        if local!=row["sha256"]:
            errors.append({"path":name,"reason":"checksum_mismatch"})
    return errors


def read_member(archive, member, maximum=MAX_ARCHIVE):
    info=archive.getinfo(member)
    if info.is_dir() or info.file_size>maximum:
        raise ToolError("Member is a directory or exceeds the size limit")
    return archive.read(info)


def embed_verified(w,a):
    contents=safe_members(w,a["sources"])
    expected={row["path"]:row["sha256"] for row in entire_manifest(w,a["manifest"])}
    actual={name:digest(path) for name,path in contents}
    if actual!=expected:
        raise ToolError("Archive selection does not match the manifest or checksums")
    name=w.relative(w.path(a["manifest"]))
    if name in actual:
        raise ToolError("Manifest cannot list itself")
    return w.write(a["out"],lambda target:zip_encode(target,[*contents,(name,w.path(a["manifest"]))])) | {"members":len(contents)+1}


def inspect_bundle(w,a):
    with zip_content(w,a["src"]) as archive:
        entries=checked_zip(archive)
        expected=json.loads(read_member(archive,a["manifest"],2_000_000))["files"]
        checks={row["path"]:row["sha256"] for row in expected}
        available={item.filename for item in entries if not item.is_dir()}
        missing=sorted(set(checks)-available)
        extra=sorted(available-set(checks)-{a["manifest"]})
        invalid=[name for name,expect in checks.items() if name in available and sha256(read_member(archive,name)).hexdigest()!=expect]
        counts={"members":len(available),"verified":len(checks)-len(missing)-len(invalid)}
        return {"ok":not(missing or extra or invalid),"missing":missing,"extra":extra,"invalid":invalid,**counts}


def register_file(c):
    def report(key,desc,fn,expected,fields=None,example=None,src=FIX):
        c.add("file."+key,desc,{"src":SRC,**(fields or {})},lambda w,a:{"value":fn(w,w.path(a["src"]),a)},
              {"src":src,**(example or {})},(lambda r,w:expected(r["value"])) if callable(expected) else field("value",expected))
    report("sha256","Compute a streaming SHA-256 file fingerprint",lambda w,p,a:digest(p),ALPHA_HASH)
    report("stat","Read exact relative path and file size in KB",lambda w,p,a:metadata(w,p),{"path":FIX,"kb":0.006})
    report("extension","Split filename into stem and all suffixes",lambda w,p,a:{"stem":p.stem,"suffixes":p.suffixes},{"stem":"a","suffixes":[".txt"]})
    report("mime_type","Infer media MIME type from a local suffix",lambda w,p,a:mimetypes.guess_type(p)[0],"text/plain")
    report("magic","Identify content format from well-known magic bytes",lambda w,p,a:magic(p),"PNG",src="tiles.png")
    report("newline_encoding","Identify UTF BOM or whether a file decodes as UTF-8",
           lambda w,p,a:guess_encoding(w.read(a["src"])),"utf-8")
    report("is_empty","Check if a file has no content",lambda w,p,a:p.stat().st_size==0,False)
    report("head_hex","Inspect a bounded binary file header as hex",
           lambda w,p,a:binary_window(p,0,a["count"]).hex(),"616c70",{"count":integer(1,128)},{"count":3})
    report("tail_hex","Inspect the final bytes of a binary file without reading its whole contents",
           lambda w,p,a:binary_window(p,max(0,p.stat().st_size-a["count"]),a["count"]).hex(),
           "610a",{"count":integer(1,128)},{"count":2})
    report("check_sha256","Compare a supplied SHA-256 against a local file",
           lambda w,p,a:digest(p)==a["sha256"].lower(),True,
           {"sha256":{"type":"string","pattern":"^[a-fA-F0-9]{64}$"}},{"sha256":ALPHA_HASH})

    def report_dir(key,desc,fn,expected,fields=None,example=None):
        verify=(lambda r,w:expected(r["value"])) if callable(expected) else field("value",expected)
        c.add("file."+key,desc,{"directory":DIR,**(fields or {})},lambda w,a:{"value":fn(w,walk_files(w,a["directory"]),a)},
              {"directory":"assets",**(example or {})},verify)
    report_dir("list","List workspace directory files recursively with their relative paths",lambda w,p,a:[w.relative(x) for x in p],["assets/a.txt","assets/b.txt","assets/c.csv"])
    report_dir("glob","Find files by case-insensitive workspace-relative glob pattern",
               lambda w,p,a:[w.relative(x) for x in p if fnmatch.fnmatchcase(w.relative(x).casefold(),a["pattern"].casefold())],
               ["assets/c.csv"],{"pattern":GLOB},{"pattern":"assets/*.csv"})
    report_dir("extension_counts","Count files per extension recursively",lambda w,p,a:dict(Counter(x.suffix.lower() for x in p)),{".txt":2,".csv":1})
    report_dir("folder_size","Total the content size in KB under a directory",
               lambda w,p,a:round(sum(x.stat().st_size for x in p)/1000,3),0.02)
    report_dir("largest_files","Rank largest local files to locate storage usage",
               lambda w,p,a:[metadata(w,x) for x in sorted(p,key=lambda x:(-x.stat().st_size,x.name))[:a["limit"]]],
               lambda x:x[0]["path"]=="assets/c.csv",{"limit":integer(1,40)},{"limit":1})
    report_dir("zero_length_files","Locate zero-length files in a directory tree",
               lambda w,p,a:[w.relative(x) for x in p if x.stat().st_size==0],[])
    report_dir("duplicates_by_hash","Find groups of byte-identical files without changing them",
               lambda w,p,a:identify_duplicates(w,p),[["assets/a.txt","assets/b.txt"]])
    report_dir("newest","List latest modified files with relative paths and size",
               lambda w,p,a:[metadata(w,x) for x in sorted(p,key=lambda x:(-x.stat().st_mtime_ns,x.name))[:a["limit"]]],
               lambda x:len(x)==2,{"limit":integer(1,40)},{"limit":2})
    report_dir("name_lengths","Find files whose base-name length exceeds a limit",
               lambda w,p,a:[w.relative(x) for x in p if len(x.name)>a["max_chars"]],[],
               {"max_chars":integer(1,200)},{"max_chars":8})
    report_dir("name_collisions","Detect repeated base names across folders",
               lambda w,p,a:group_names(w,p),[])
    report_dir("count_top_folders","Count recursive files by top-level project folder",
               lambda w,p,a:dict(Counter(w.relative(x).partition("/")[0] for x in p)),{"assets":3})

    def write_copy(w,a):
        path=w.path(a["src"])
        return w.write(a["out"],lambda target:shutil.copyfile(path,target))
    c.add("file.copy","Copy one file to a new workspace path",
          {"src":SRC,"out":OUT},write_copy,{"src":FIX,"out":"f_copy.txt"},
          written("f_copy.txt",lambda p:digest(p)==ALPHA_HASH))
    def compare_files(w,a):
        one,two=(w.path(a[k]) for k in ("src","other"))
        return {"same_size":one.stat().st_size==two.stat().st_size,"same_content":digest(one)==digest(two)}
    c.add("file.compare","Compare size and content hashes for two local files",
          {"src":SRC,"other":SRC},compare_files,{"src":FIX,"other":"assets/b.txt"},field("same_content",True))
    def write_manifest(w,a):
        files=manifest(w,a["sources"])
        if len({item["path"] for item in files})!=len(files):
            raise ToolError("Duplicate manifest member")
        return w.write_json(a["out"],{"algorithm":"sha256","files":sorted(files,key=lambda x:x["path"])}) | {"count":len(files)}
    c.add("file.checksum_manifest","Build a deterministic SHA-256 manifest from selected deliverables",
          {"sources":SOURCES,"out":OUT},write_manifest,{"sources":[FIX,"assets/c.csv"],"out":"f_manifest.json"},
          written("f_manifest.json",lambda p:json.loads(p.read_bytes())["files"][0]["sha256"]==ALPHA_HASH))
    def validate_manifest(w,a):
        rows=entire_manifest(w,a["src"])
        failures=manifest_errors(w,rows)
        return {"ok":not failures,"checked":len(rows),"failures":failures}
    c.add("file.verify_checksum_manifest","Verify existing workspace files against a checksum manifest",
          {"src":SRC},validate_manifest,{"src":"manifest.json"},field("ok",True))
    def tree_report(w,a):
        return w.write_json(a["out"],{"files":[metadata(w,x) for x in walk_files(w,a["directory"])]})
    c.add("file.write_inventory","Write recursive relative paths and sizes to a JSON inventory",
          {"directory":DIR,"out":OUT},tree_report,{"directory":"assets","out":"f_inventory.json"},
          written("f_inventory.json",lambda p:len(json.loads(p.read_bytes())["files"])==3))
    def compare_manifests(w,a):
        data=[{x["path"]:x["sha256"] for x in entire_manifest(w,a[k])} for k in ("src","other")]
        left,right=data
        return {"added":sorted(right.keys()-left.keys()),"removed":sorted(left.keys()-right.keys()),
                "changed":sorted(key for key in left.keys() & right.keys() if left[key]!=right[key])}
    c.add("file.diff_manifests","Compare file membership and content fingerprints across two inventories",
          {"src":SRC,"other":SRC},compare_manifests,{"src":"manifest.json","other":"manifest.json"},field("removed",[]))
    def carve(w,a):
        path=w.path(a["src"])
        value=binary_window(path,a["offset"],a["count"])
        if not value:
            raise ToolError("Byte selection is empty")
        return w.write_bytes(a["out"],value)
    c.add("file.slice_bytes","Copy a specified byte window to a separate binary file",
          {"src":SRC,"offset":integer(),"count":integer(1,2000000),"out":OUT},carve,
          {"src":FIX,"offset":1,"count":3,"out":"f_slice.bin"},written("f_slice.bin",lambda p:p.read_bytes()==b"lph"))
    def combine(w,a):
        sources=[w.path(x) for x in a["sources"]]
        if sum(p.stat().st_size for p in sources)>MAX_ARCHIVE:
            raise ToolError("Output too large")
        def build(path):
            with path.open("wb") as out:
                for source in sources:
                    with source.open("rb") as inp:
                        shutil.copyfileobj(inp,out)
        return w.write(a["out"],build)
    c.add("file.append_bytes","Concatenate local files by binary byte order in a new file",
          {"sources":array(SRC,2,32),"out":OUT},combine,{"sources":[FIX,FIX],"out":"f_append.bin"},
          written("f_append.bin",lambda p:p.read_bytes()==ALPHA+ALPHA))

    c.add("archive.create_zip","Build a deterministic ZIP from exact workspace paths",
          {"sources":SOURCES,"out":OUT,"compression":choice("deflate","store")},archive_zip,
          {"sources":[FIX,"assets/c.csv"],"out":"f_plain.zip","compression":"deflate"},
          written("f_plain.zip",lambda p:zipfile.is_zipfile(p)))
    c.add("archive.create_checked_zip","Build a deterministic ZIP containing exact files and a verified SHA-256 manifest",
          {"sources":SOURCES,"manifest":SRC,"out":OUT},embed_verified,
          {"sources":[FIX,"assets/c.csv"],"manifest":"manifest.json","out":"f_bundle.zip"},
          written("f_bundle.zip",lambda p:zipfile.is_zipfile(p)))
    member=text("Exact internal archive path with forward slashes.")
    c.add("archive.verify_checked_zip","Verify embedded checksums, missing members and unexpected ZIP entries",
          {"src":SRC,"manifest":member},inspect_bundle,{"src":"bundle.zip","manifest":"manifest.json"},field("ok",True))

    def zread(key,desc,fn,test,fields=None,example=None,required=None):
        def run(w,a):
            with zip_content(w,a["src"]) as z:
                return {"value":fn(z,checked_zip(z),a)}
        c.add("archive."+key,desc,{"src":SRC,**(fields or {})},run,{"src":"bundle.zip",**(example or {})},
              (lambda r,w:test(r["value"])) if callable(test) else field("value",test),required=required)

    def list_members(_archive, items, arguments):
        if arguments.get("report") == "file_count":
            return sum(not item.is_dir() for item in items)
        return [{"path": item.filename, "kb": round(item.file_size / 1000, 3)} for item in items]

    zread("list_zip","List ZIP member paths and uncompressed sizes in KB, or count files. 列出压缩包成员或统计文件数。",
          list_members,lambda x:len(x)==3 and x[0]["path"]==FIX,
          {"report": choice("members","file_count") | {
              "default": "members",
              "description": "Member list by default. Select file_count to count files, including files in folders.",
          }},required=["src"])
    zread("zip_crc_check","Verify every compressed ZIP member CRC",
          lambda z,items,a:z.testzip(),None)
    zread("zip_member_hash","Compute SHA-256 of an individual ZIP member",
          lambda z,items,a:sha256(read_member(z,a["member"])).hexdigest(),ALPHA_HASH,{"member":member},{"member":FIX})
    zread("zip_glob","Find ZIP internal paths that match a glob pattern",
          lambda z,items,a:[i.filename for i in items if fnmatch.fnmatchcase(i.filename,a["pattern"])],
          [FIX],{"pattern":GLOB},{"pattern":"*.txt"})
    zread("zip_preview_text","Read an explicit bounded UTF-8 text member preview",
          lambda z,items,a:read_member(z,a["member"],2_000_000).decode("utf-8-sig")[:a["max_chars"]],
          "alpha",{"member":member,"max_chars":integer(1,1200)},{"member":FIX,"max_chars":5})
    zread("zip_ratio","Measure packed versus expanded total KB and compression ratio",
          lambda z,items,a:zip_ratio(items),lambda x:x["unpacked_kb"]>0)
    zread("zip_safety","List absolute, traversal or symlink members that should be rejected when unpacking",
          lambda z,items,a:[i.filename for i in items if zip_path_unsafe(i)],[])
    def extract(w,a):
        with zip_content(w,a["src"]) as source:
            checked_zip(source)
            item=source.getinfo(a["member"])
            if zip_path_unsafe(item):
                raise ToolError("Unsafe archive member")
            result=read_member(source,a["member"])
        return w.write_bytes(a["out"],result)
    c.add("archive.extract_zip_member","Copy one safe ZIP member to an explicit new workspace file",
          {"src":SRC,"member":member,"out":OUT},extract,{"src":"bundle.zip","member":FIX,"out":"f_extracted.txt"},
          written("f_extracted.txt",lambda p:p.read_bytes()==ALPHA))
    def subset(w,a):
        with zip_content(w,a["src"]) as source:
            items=checked_zip(source)
            matched=[(i.filename,read_member(source,i.filename)) for i in items if not i.is_dir() and not zip_path_unsafe(i)
                     and fnmatch.fnmatchcase(i.filename,a["pattern"])]
        if not matched:
            raise ToolError("Archive pattern selected no safe members")
        return w.write(a["out"],lambda p:zip_encode(p,matched))
    c.add("archive.subset_zip","Copy a glob-selected subset of safe members into a new ZIP",
          {"src":SRC,"pattern":GLOB,"out":OUT},subset,{"src":"bundle.zip","pattern":"*.txt","out":"f_subset.zip"},
          written("f_subset.zip",lambda p:zip_names(p)==[FIX]))
    def zip_diff(w,a):
        def inventory(src):
            with zip_content(w,src) as z:
                return {i.filename:(i.CRC,i.file_size) for i in checked_zip(z) if not i.is_dir()}
        left,right=[inventory(a[key]) for key in ("src","other")]
        return {"added":sorted(right.keys()-left.keys()),"removed":sorted(left.keys()-right.keys()),
                "changed":sorted(key for key in left.keys()&right.keys() if left[key]!=right[key])}
    c.add("archive.diff_zip","Compare ZIP member sets and their CRCs across two archives",{"src":SRC,"other":SRC},zip_diff,
          {"src":"bundle.zip","other":"bundle.zip"},field("changed",[]))

    def gzip_write(w,a):
        source=w.read(a["src"])
        return w.write_bytes(a["out"],gzip.compress(source,compresslevel=a["level"],mtime=0))
    c.add("archive.compress_gzip","Compress one local stream to reproducible gzip",
          {"src":SRC,"level":integer(1,9),"out":OUT},gzip_write,{"src":FIX,"level":5,"out":"f_text.gz"},
          written("f_text.gz",lambda p:gzip.decompress(p.read_bytes())==ALPHA))
    def gzip_open(w,a):
        with gzip.open(w.path(a["src"]),"rb") as f:
            payload=f.read(MAX_ARCHIVE+1)
        if len(payload)>MAX_ARCHIVE:
            raise ToolError("Gzip expansion exceeds limits")
        return w.write_bytes(a["out"],payload)
    c.add("archive.decompress_gzip","Decompress one bounded gzip stream to a new file",
          {"src":SRC,"out":OUT},gzip_open,{"src":"sample.gz","out":"f_gunzip.txt"},
          written("f_gunzip.txt",lambda p:p.read_bytes()==ALPHA))
    def create_tar(w,a):
        members=safe_members(w,a["sources"])
        def build(target):
            with tarfile.open(target,"w",format=tarfile.PAX_FORMAT) as tar:
                for filename,path in sorted(members):
                    info=tarfile.TarInfo(filename)
                    info.size=path.stat().st_size
                    with path.open("rb") as stream:
                        tar.addfile(info,stream)
        return w.write(a["out"],build)
    c.add("archive.create_tar","Pack selected files as an uncompressed deterministic tar",
          {"sources":SOURCES,"out":OUT},create_tar,{"sources":[FIX],"out":"f_pack.tar"},
          written("f_pack.tar",lambda p:tarfile.is_tarfile(p)))
    def inspect_tar(w,a):
        with tarfile.open(w.path(a["src"]),mode="r|") as tar:
            members=[]
            for i,entry in enumerate(tar):
                if i>=5000:
                    raise ToolError("Tar has too many entries")
                members.append({"path":entry.name,"is_file":entry.isfile(),"kb":round(entry.size/1000,3)})
        return {"members":members}
    c.add("archive.list_tar","List names, types and sizes in an uncompressed tar archive",
          {"src":SRC},inspect_tar,{"src":"sample.tar"},
          field("members",[{"path":FIX,"is_file":True,"kb":0.006}]))
    def extract_tar(w,a):
        with tarfile.open(w.path(a["src"]),mode="r:") as tar:
            info=tar.getmember(a["member"])
            if not info.isfile() or info.size>MAX_ARCHIVE or unsafe_name(info.name):
                raise ToolError("Choose a safe regular file member")
            with tar.extractfile(info) as stream:
                data=stream.read(MAX_ARCHIVE+1)
        if len(data)>MAX_ARCHIVE:
            raise ToolError("Tar member exceeds limits")
        return w.write_bytes(a["out"],data)
    c.add("archive.extract_tar_member","Copy one regular tar member to a new path without expanding the archive tree",
          {"src":SRC,"member":member,"out":OUT},extract_tar,{"src":"sample.tar","member":FIX,"out":"f_tar_member.txt"},
          written("f_tar_member.txt",lambda p:p.read_bytes()==ALPHA))


def binary_window(path,start,size):
    with path.open("rb") as stream:
        stream.seek(start)
        return stream.read(size)


def magic(path):
    start=binary_window(path,0,16)
    for prefix,name in ((b"\x89PNG","PNG"),(b"\xff\xd8\xff","JPEG"),(b"PK\x03\x04","ZIP"),
                        (b"%PDF","PDF"),(b"SQLite format 3","SQLite")):
        if start.startswith(prefix):
            return name
    if start[4:8]==b"ftyp":
        return "ISO BMFF"
    return "unknown"


def guess_encoding(source):
    signatures=((b"\xef\xbb\xbf","utf-8-sig"),(b"\xff\xfe\x00\x00","utf-32-le"),
                (b"\x00\x00\xfe\xff","utf-32-be"),(b"\xff\xfe","utf-16-le"),(b"\xfe\xff","utf-16-be"))
    for signature,name in signatures:
        if source.startswith(signature):
            return name
    try:
        source.decode("utf-8")
        return "utf-8"
    except UnicodeDecodeError:
        return "unknown"


def identify_duplicates(w,paths):
    sizes={}
    for path in paths:
        sizes.setdefault(path.stat().st_size,[]).append(path)
    groups={}
    for cluster in sizes.values():
        if len(cluster)>1:
            for p in cluster:
                groups.setdefault(digest(p),[]).append(w.relative(p))
    return [group for group in groups.values() if len(group)>1]


def group_names(w,paths):
    groups={}
    for p in paths:
        groups.setdefault(p.name.casefold(),[]).append(w.relative(p))
    return [group for group in groups.values() if len(group)>1]


def zip_ratio(items):
    packed=sum(i.compress_size for i in items)
    raw=sum(i.file_size for i in items)
    return {"packed_kb":round(packed/1000,3),"unpacked_kb":round(raw/1000,3),"ratio":round(packed/raw,4) if raw else 0}


def unsafe_name(name):
    path=PurePosixPath(name)
    return path.is_absolute() or ".." in path.parts or "\\" in name or ":" in name


def zip_path_unsafe(info):
    return unsafe_name(info.filename) or (info.external_attr>>16)&0o170000==0o120000


def zip_names(path):
    with zipfile.ZipFile(path) as archive:
        return archive.namelist()

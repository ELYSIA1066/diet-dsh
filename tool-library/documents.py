"""Subtitle, Markdown, text and local log operations."""
from collections import Counter
from difflib import unified_diff
from hashlib import sha256
import html
import json
import re
import unicodedata
from urllib.parse import urlsplit

from core import SRC, OUT, ToolError, array, choice, field, integer, number, obj, text, written

CAPTIONS = "captions.srt"
NOTE = "notes.md"
TIME = re.compile(r"(\d{2,}):([0-5]\d):([0-5]\d),(\d{3})")
WORDS = re.compile(r"[^\W_]+(?:['-][^\W_]+)*",re.UNICODE)


def count_text(source, report):
    counts = {
        "lines": lambda: len(source.splitlines()),
        "words": lambda: sum(1 for _ in WORDS.finditer(source)),
        "characters": lambda: [len(source), sum(not character.isspace() for character in source)],
    }
    if report != "all":
        return counts[report]()
    characters, without_whitespace = counts["characters"]()
    return {
        "lines": counts["lines"](),
        "words": counts["words"](),
        "characters": characters,
        "non_whitespace_characters": without_whitespace,
    }


def millisecond(value):
    parts=TIME.fullmatch(value)
    if not parts:
        raise ToolError("Invalid SRT timestamp")
    hour,minute,second,ms=map(int,parts.groups())
    return ((hour*60+minute)*60+second)*1000+ms


def srt_clock(ms):
    whole,fraction=divmod(ms,1000)
    hh,rem=divmod(whole,3600)
    mm,ss=divmod(rem,60)
    return f"{hh:02}:{mm:02}:{ss:02},{fraction:03}"


def read_srt(source):
    cues=[]
    for index,block in enumerate(re.split(r"\n[ \t]*\n+",source.replace("\r\n","\n").strip()),1):
        if not block.strip():
            continue
        lines=block.splitlines()
        if len(lines)<3 or not lines[0].strip().isdigit():
            raise ToolError(f"Invalid SRT block {index}")
        timestamps=lines[1].split(" --> ")
        if len(timestamps)!=2:
            raise ToolError(f"Invalid cue timing line {index}")
        start,end=map(millisecond,timestamps)
        cues.append({"index":int(lines[0]),"start_ms":start,"end_ms":end,"text":"\n".join(lines[2:])})
    return cues


def serialize_srt(cues):
    return "\n\n".join(f"{i}\n{srt_clock(c['start_ms'])} --> {srt_clock(c['end_ms'])}\n{c['text']}"
                         for i,c in enumerate(cues,1))+"\n"


def timing(cues, spec):
    violations=[]
    for at,cue in enumerate(cues):
        start,end=cue["start_ms"],cue["end_ms"]
        failed=[]
        if end<=start:
            failed.append("nonpositive_span")
        if "max_end_ms" in spec and end>spec["max_end_ms"]:
            failed.append("exceeds_program")
        if "min_gap_ms" in spec and at and start-cues[at-1]["end_ms"]<spec["min_gap_ms"]:
            failed.append("insufficient_gap")
        if "min_duration_ms" in spec and end-start<spec["min_duration_ms"]:
            failed.append("too_short")
        if failed:
            violations.append({"cue":at+1,"reasons":failed})
    return {"ok":not violations,"cues":len(cues),"violations":violations}


def register_documents(c):
    def inspect(domain,key,desc,src,reader,operation,expected,fields=None,example=None):
        def run(w,a):
            return {"value":operation(reader(w.read_text(a["src"])),a)}
        verify=(lambda r,w:expected(r["value"])) if callable(expected) else field("value",expected)
        c.add(domain+"."+key,desc,{"src":SRC,**(fields or {})},run,{"src":src,**(example or {})},verify)

    def rewrite(domain,key,desc,src,reader,operation,verify,fields=None,example=None,suffix=".txt"):
        out="t_"+key+suffix
        def run(w,a):
            value=operation(reader(w.read_text(a["src"])),a)
            return w.write_bytes(a["out"],value.encode("utf-8"))
        c.add(domain+"."+key,desc,{"src":SRC,"out":OUT,**(fields or {})},run,
              {"src":src,"out":out,**(example or {})},written(out,lambda path:verify(path.read_text(encoding="utf-8"))))

    def captions(key,desc,operation,expected,fields=None,example=None):
        inspect("subtitle",key,desc,CAPTIONS,read_srt,operation,expected,fields,example)

    def captions_out(key,desc,operation,verify,fields=None,example=None,suffix=".srt"):
        rewrite("subtitle",key,desc,CAPTIONS,read_srt,operation,verify,fields,example,suffix)

    captions("parse_srt","Parse cue numbers, millisecond bounds, and subtitle text",lambda x,a:x,lambda x:len(x)==3 and x[0]["start_ms"]==500)
    captions("overlaps","Detect overlapping subtitle intervals",lambda x,a:[c["index"] for i,c in enumerate(x) if i and x[i-1]["end_ms"]>c["start_ms"]],[])
    captions("coverage","Measure occupied timeline milliseconds using the union of cues",
             lambda x,a:sum(end-start for start,end in merge_intervals(x)),3200)
    captions("reading_speed","Report characters per second above a reading-speed threshold",
             lambda x,a:[c["index"] for c in x if (1000*len("".join(c["text"].split()))/max(1,c["end_ms"]-c["start_ms"]))>a["limit"]],
             [],{"limit":number(1,100)},{"limit":45})
    captions("line_width","Find subtitle cues containing lines over a character cap",
             lambda x,a:[c["index"] for c in x if max(map(len,c["text"].splitlines()))>a["max_chars"]],
             [],{"max_chars":integer(1,200)},{"max_chars":60})
    captions("search_cues","Find subtitle cue indices and timestamps by visible text substring",
             lambda x,a:[c["index"] for c in x if a["query"].casefold() in c["text"].casefold()],
             [2],{"query":text("Case-insensitive subtitle content.")},{"query":"middle"})
    rules=obj({"max_end_ms":integer(1,86400000),"min_gap_ms":integer(0,86400000),"min_duration_ms":integer(1,86400000)})
    def validate(w,a):
        return timing(read_srt(w.read_text(a["src"])),a["rules"])
    c.add("subtitle.validate_srt","Validate SRT cue timing, minimum gap, minimum duration and last timestamp",
          {"src":SRC,"rules":rules},validate,{"src":CAPTIONS,"rules":{"max_end_ms":6000,"min_gap_ms":100,"min_duration_ms":400}},field("ok",True))

    captions_out("offset_srt","Move timestamps by signed milliseconds and clip times at zero",
                 lambda x,a:serialize_srt([c|{k:max(0,c[k]+a["delta_ms"]) for k in ("start_ms","end_ms")}
                                           for c in x if c["end_ms"]+a["delta_ms"]>0]),
                 lambda s:read_srt(s)[0]["start_ms"]==750,{"delta_ms":integer(-86400000,86400000)},{"delta_ms":250})
    captions_out("slice_srt","Keep cues in a time window and rebase timestamps to zero",
                 lambda x,a:serialize_srt([c|{"start_ms":max(0,c["start_ms"]-a["window"]["start_ms"]),
                                              "end_ms":min(c["end_ms"],a["window"]["end_ms"])-a["window"]["start_ms"]}
                                           for c in x if c["start_ms"]<a["window"]["end_ms"] and c["end_ms"]>a["window"]["start_ms"]]),
                 lambda s:len(read_srt(s))==2,
                 {"window":obj({"start_ms":integer(0,86400000),"end_ms":integer(1,86400000)})},
                 {"window":{"start_ms":1000,"end_ms":3500}})
    captions_out("to_vtt","Convert SRT cues to WebVTT timing and header",
                 lambda x,a:"WEBVTT\n\n"+"\n\n".join(f'{srt_clock(c["start_ms"]).replace(",",".")} --> {srt_clock(c["end_ms"]).replace(",",".")}\n{c["text"]}' for c in x)+"\n",
                 lambda s:s.startswith("WEBVTT\n\n") and "00:00:00.500" in s,suffix=".vtt")
    captions_out("plain_text","Extract spoken subtitle text without timestamps",
                 lambda x,a:"\n".join(c["text"] for c in x)+"\n",lambda s:"-->" not in s and "middle" in s,suffix=".txt")
    captions_out("retime_srt","Scale subtitle timestamps by a duration ratio",
                 lambda x,a:serialize_srt([c|{k:round(c[k]*a["factor"]) for k in ("start_ms","end_ms")} for c in x]),
                 lambda s:read_srt(s)[0]["start_ms"]==1000,{"factor":number(0.05,10)},{"factor":2})
    captions_out("remove_markup","Remove inline subtitle formatting tags and decode entities",
                 lambda x,a:serialize_srt([c|{"text":html.unescape(re.sub(r"<[^>\n]+>","",c["text"]))} for c in x]),
                 lambda s:"<i>" not in s and "opening" in s)
    captions_out("renumber","Rebuild monotonically numbered SRT cues using time order",
                 lambda x,a:serialize_srt(sorted(x,key=lambda c:c["start_ms"])),lambda s:[cue["index"] for cue in read_srt(s)]==[1,2,3])

    def check(key,desc,fn,expected,fields=None,example=None,domain="text",src=NOTE):
        inspect(domain,key,desc,src,lambda s:s,fn,expected,fields,example)
    def replace(key,desc,fn,verify,fields=None,example=None,domain="text",src=NOTE,suffix=".txt"):
        rewrite(domain,key,desc,src,lambda s:s,fn,verify,fields,example,suffix)

    c.add(
        "text.count",
        "Count lines, Unicode words and characters in UTF-8 text and Markdown files. 统计文本行数、词数、字符数和 Markdown 文档字数。",
        {"src": SRC, "report": choice("all", "lines", "words", "characters") | {
            "default": "all",
            "description": "All counts by default. Lines or words returns one number. Characters returns [with whitespace, without whitespace].",
        }},
        lambda w, a: {"value": count_text(w.read_text(a["src"]), a.get("report", "all"))},
        {"src": NOTE},
        field("value", {"lines": 17, "words": 22, "characters": 180, "non_whitespace_characters": 149}),
        required=["src"],
    )
    check("line_window","Read an exact bounded logical line range",
          lambda s,a:s.splitlines()[a["start"]-1:a["start"]-1+a["count"]],
          ["# Delivery"],{"start":integer(1),"count":integer(1,120)},{"start":1,"count":1})
    check("search_literal","Find text matches and their line numbers",
          lambda s,a:[{"line":i,"text":value[:400]} for i,value in enumerate(s.splitlines(),1) if a["query"].casefold() in value.casefold()][:30],
          lambda x:len(x)>=1,{"query":text("Case-insensitive search substring.")},{"query":"amber"})
    check("term_frequency","Count top words with case folded",
          lambda s,a:[[k,v] for k,v in Counter(v.casefold() for v in WORDS.findall(s)).most_common(a["limit"])],
          lambda x:len(x)==5,{"limit":integer(1,40)},{"limit":5})
    check("longest_lines","Rank widest text lines by character width",
          lambda s,a:sorted([(i,len(v)) for i,v in enumerate(s.splitlines(),1)],key=lambda q:-q[1])[:a["count"]],
          lambda x:len(x)==3,{"count":integer(1,50)},{"count":3})
    check("duplicate_lines","Report repeated nonempty lines and their multiplicities",
          lambda s,a:{k:v for k,v in Counter(s.splitlines()).items() if k.strip() and v>1},{"amber lake":2})
    check("line_endings","Count CRLF, isolated LF and isolated CR",
          lambda s,a:{"crlf":s.count("\r\n"),"lf":s.count("\n")-s.count("\r\n"),"cr":s.count("\r")-s.count("\r\n")},
          lambda x:x["lf"]>0 and x["crlf"]==0)
    check("indentation","Count tabs and space-indented lines",
          lambda s,a:{"tabs":sum(v.startswith("\t") for v in s.splitlines()),"spaces":sum(v.startswith(" ") for v in s.splitlines())},
          {"tabs":0,"spaces":1})
    check("blank_runs","Find consecutive blank-line spans",
          lambda s,a:[list(m.span()) for m in re.finditer(r"(?m)(?:^[ \t]*\r?\n){2,}",s)],lambda x:len(x)>=1)
    check("newline_at_end","Check whether document ends in a line break",lambda s,a:s.endswith(("\n","\r")),True)
    check("ascii_ratio","Measure fraction of code points representable as ASCII",
          lambda s,a:round(sum(ch.isascii() for ch in s)/max(1,len(s)),4),lambda x:0.8<x<1)
    check("urls","Inventory unique HTTP and HTTPS URLs in supplied text",
          lambda s,a:list(dict.fromkeys(re.findall(r'https?://[^\s)\]<>]+',s))),["https://example.com/review"])

    replace("normalize_newlines","Rewrite text with consistent LF or CRLF separators",
            lambda s,a:a["ending"].join(s.splitlines())+(a["ending"] if s.endswith(("\n","\r")) else ""),
            lambda s:"\n" in s,{"ending":choice("\n","\r\n")},{"ending":"\r\n"})
    replace("trim_line_endings","Remove horizontal whitespace at the end of each line",
            lambda s,a:re.sub(r"[ \t]+(?=\r?$)","",s,flags=re.M),lambda s:"space  \n" not in s)
    replace("deduplicate_lines","Keep the first occurrence of each identical line",
            lambda s,a:"\n".join(dict.fromkeys(s.splitlines()))+"\n",lambda s:s.count("amber lake")==1)
    replace("sort_lines","Sort all lines with an explicit case comparison",
            lambda s,a:"\n".join(sorted(s.splitlines(),key=str.casefold if a["ignore_case"] else None))+"\n",
            lambda s:s.splitlines()==sorted(s.splitlines(),key=str.casefold),
            {"ignore_case":{"type":"boolean"}},{"ignore_case":True})
    replace("replace_literal","Replace an exact literal substring across UTF-8 text",
            lambda s,a:s.replace(a["from"],a["to"]),lambda s:"cobalt lake" in s and "amber lake" not in s,
            {"from":text("Exact substring."),"to":{"type":"string","maxLength":500}},{"from":"amber","to":"cobalt"})
    replace("normalize_unicode","Normalize Unicode to canonical or compatibility form",
            lambda s,a:unicodedata.normalize(a["form"],s),lambda s:unicodedata.is_normalized("NFKC",s),
            {"form":choice("NFC","NFD","NFKC","NFKD")},{"form":"NFKC"})
    replace("expand_tabs","Convert horizontal tabs to alignment-preserving spaces",
            lambda s,a:s.expandtabs(a["width"]),lambda s:"\t" not in s,
            {"width":integer(1,16)},{"width":4})
    replace("remove_blank_lines","Remove whitespace-only lines from the document",
            lambda s,a:"\n".join(v for v in s.splitlines() if v.strip())+"\n",lambda s:all(v.strip() for v in s.splitlines()))
    replace("quote_markdown","Quote each logical line as a Markdown blockquote",
            lambda s,a:"\n".join("> "+v for v in s.splitlines())+"\n",lambda s:all(v.startswith(">") for v in s.splitlines()),suffix=".md")
    replace("write_lines_json","Convert numbered UTF-8 lines to a JSON records file",
            lambda s,a:json.dumps([{"line":i,"text":v} for i,v in enumerate(s.splitlines(),1)],ensure_ascii=False)+"\n",
            lambda s:json.loads(s)[0]=={"line":1,"text":"# Delivery"},suffix=".json")

    check("outline","Extract Markdown ATX heading levels and titles",
          lambda s,a:[[len(n),title] for n,title in re.findall(r"(?m)^(#{1,6})[ \t]+(.+)$",s)],
          [[1,"Delivery"],[2,"Review"]],domain="markdown")
    check("task_progress","Count checked and unchecked Markdown task-list items",
          lambda s,a:dict(Counter("complete" if check.casefold()=="x" else "open" for check in re.findall(r"(?m)^\s*[-*+] \[([xX ])\]",s))),
          {"complete":1,"open":1},domain="markdown")
    check("links","Extract linked HTTP targets and labels from Markdown",
          lambda s,a:[[label,href,urlsplit(href).hostname] for label,href in re.findall(r"\[([^\]]+)\]\((https?://[^)\s]+)\)",s)],
          [["Review","https://example.com/review","example.com"]],domain="markdown")
    check("code_fences","List fenced code block languages and code line counts",
          lambda s,a:[[lang,len(block.splitlines())] for lang,block in re.findall(r"(?ms)^\x60\x60\x60([A-Za-z0-9_-]*)\n(.*?)^\x60\x60\x60",s)],
          [["json",1]],domain="markdown")
    check("front_matter","Parse leading Markdown metadata as a YAML mapping",
          lambda s,a:yaml_header(s),{"title":"Fixture","status":"draft"},domain="markdown",src="front.md")

    check("level_counts","Count severity levels in ISO timestamp application logs",
          lambda s,a:dict(Counter(level for _,level,_ in log_records(s))),{"INFO":2,"WARN":1,"ERROR":1},domain="log",src="app.log")
    check("unique_messages","Count repeated application log events independent of their timestamps",
          lambda s,a:dict(Counter(msg for _,_,msg in log_records(s))),{"start":1,"retry":1,"missing asset":1,"end":1},domain="log",src="app.log")
    replace("extract_level","Filter application log records by severity while preserving log rows",
            lambda s,a:"\n".join(f"{t} {level} {msg}" for t,level,msg in log_records(s) if level==a["level"])+"\n",
            lambda s:"missing asset" in s and s.count("\n")==1,
            {"level":choice("DEBUG","INFO","WARN","ERROR","FATAL")},{"level":"ERROR"},domain="log",src="app.log",suffix=".log")
    check("time_window","Find log events within an inclusive ISO timestamp range",
          lambda s,a:[msg for t,level,msg in log_records(s) if a["start"]<=t<=a["end"]],
          ["retry","missing asset"],{"start":text("Inclusive ISO 8601 timestamp."),"end":text("Inclusive ISO 8601 timestamp.")},
          {"start":"2026-01-26T01:00:01Z","end":"2026-01-26T01:00:02Z"},domain="log",src="app.log")

    def difference(w,a):
        left=w.read_text(a["src"]).splitlines(keepends=True)
        right=w.read_text(a["other"]).splitlines(keepends=True)
        delta="".join(unified_diff(left,right,a["src"],a["other"],n=a["context"]))
        return w.write_bytes(a["out"],(delta or "No changes\n").encode())
    c.add("text.unified_diff","Write a unified patch showing additions, deletions and context lines",
          {"src":SRC,"other":SRC,"out":OUT,"context":integer(0,15)},difference,
          {"src":NOTE,"other":"front.md","out":"t_patch.diff","context":2},
          written("t_patch.diff",lambda p:p.read_text(encoding="utf-8").startswith("--- notes.md")))


def merge_intervals(cues):
    ranges=[]
    for cue in sorted(cues,key=lambda c:c["start_ms"]):
        start,end=cue["start_ms"],cue["end_ms"]
        if ranges and start<=ranges[-1][1]:
            ranges[-1][1]=max(end,ranges[-1][1])
        elif end>start:
            ranges.append([start,end])
    return ranges


def yaml_header(source):
    import yaml
    if not source.startswith("---\n"):
        return {}
    _,header,_=source.split("---",2)
    data=yaml.safe_load(header)
    if not isinstance(data,dict) or any(not isinstance(k,str) for k in data):
        raise ToolError("Front matter needs a mapping with text keys")
    return {k: v if isinstance(v,(str,bool,int,float,type(None))) else str(v) for k,v in data.items()}


def log_records(source):
    return [line.split(" ",2) for line in source.splitlines() if re.match(r"^\d{4}-\d\d-\d\dT\S+ (DEBUG|INFO|WARN|ERROR|FATAL) ",line)]

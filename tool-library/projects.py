"""Read-only code inventories and Git inspection."""
import ast
from collections import Counter
from configparser import ConfigParser
import csv
from io import StringIO
import json
from pathlib import PurePosixPath
import re
import tokenize
import xml.etree.ElementTree as ET

from core import SRC, OUT, ToolError, array, choice, digest, field, integer, text, written

DIR = text("Workspace-relative project directory.")
PROJECT = "repo"
SCRIPT = "repo/main.py"
SKIP = {".git","node_modules","__pycache__",".venv",".pytest_cache","dist","target"}
LANG = {".py":"Python",".js":"JavaScript",".mjs":"JavaScript",".ts":"TypeScript",".tsx":"TypeScript",
        ".rs":"Rust",".go":"Go",".c":"C",".cpp":"C++",".h":"C/C++ Header",".cs":"C#",".java":"Java",
        ".ps1":"PowerShell",".sh":"Shell",".json":"JSON",".toml":"TOML",".sql":"SQL",".md":"Markdown",
        ".yaml":"YAML",".yml":"YAML",".html":"HTML",".css":"CSS", ".xml":"XML"}


def sources(w,directory):
    base=w.path(directory,kind="dir")
    paths=[]
    for root,folders,names in __import__("os").walk(base,followlinks=False):
        root_path=type(base)(root)
        folders[:]=[name for name in folders if name not in SKIP and (root_path/name).resolve().is_relative_to(base)
                   and not (root_path/name).is_symlink()]
        for name in names:
            item=root_path/name
            if item.is_file() and item.resolve().is_relative_to(base) and not item.is_symlink():
                paths.append(item)
        if len(paths)>5000:
            raise ToolError("Project scan exceeds the file count limit")
    return sorted(paths,key=lambda path:w.relative(path).casefold())


def source_lines(w,path):
    return w.read_text(w.relative(path)).splitlines()


def language(path):
    return LANG.get(path.suffix.lower(),"Other")


def source_matches(w,paths,pattern,max_results):
    results=[]
    for path in paths:
        if language(path)=="Other" or path.stat().st_size>500_000:
            continue
        for i,line in enumerate(source_lines(w,path),1):
            if pattern.search(line):
                results.append({"file":w.relative(path),"line":i,"text":line.strip()[:180]})
                if len(results)>=max_results:
                    return results
    return results


def count_code(w,paths):
    table={}
    for path in paths:
        kind=language(path)
        if kind=="Other" or path.stat().st_size>500_000:
            continue
        stats=table.setdefault(kind,{"files":0,"lines":0,"nonblank":0})
        lines=source_lines(w,path)
        stats["files"]+=1
        stats["lines"]+=len(lines)
        stats["nonblank"]+=sum(bool(line.strip()) for line in lines)
    return table


def python_imports(tree):
    result=[]
    for node in ast.walk(tree):
        if isinstance(node,ast.Import):
            result.extend(item.name for item in node.names)
        elif isinstance(node,ast.ImportFrom):
            result.append("."*node.level+(node.module or ""))
    return list(dict.fromkeys(result))


def definitions(tree,types):
    return [{"name":node.name,"line":node.lineno,"end":node.end_lineno}
            for node in tree.body if isinstance(node,types)]


def funcs(tree):
    return [node for node in ast.walk(tree) if isinstance(node,(ast.FunctionDef,ast.AsyncFunctionDef))]


def dotted(node):
    if isinstance(node,ast.Name):
        return node.id
    if isinstance(node,ast.Attribute):
        return ".".join(filter(None,[dotted(node.value),node.attr]))
    return ""


def python_complexity(tree):
    branch=(ast.If,ast.For,ast.While,ast.ExceptHandler,ast.IfExp,ast.Match,ast.AsyncFor)
    return [{"name":node.name,"branches":1+sum(isinstance(child,branch) for child in ast.walk(node))}
            for node in funcs(tree)]


def requirements(content):
    result=[]
    for line in content.splitlines():
        line=line.strip()
        if not line or line.startswith(("#","-")):
            continue
        match=re.match(r"([A-Za-z0-9_.-]+)(.*)$",line)
        if match:
            result.append({"name":match[1],"requirement":match[2].split(" #",1)[0].strip()})
    return result


def git(w,repo,args):
    directory=w.path(repo,kind="dir")
    if not directory.joinpath(".git").is_dir() or directory.joinpath(".git").resolve()!=directory.joinpath(".git"):
        raise ToolError("Select an initialized local Git repository directory")
    result=w.run("git",["--no-pager","--no-optional-locks","-c","core.fsmonitor=false","-c","core.hooksPath=NUL",
                        "-c","color.ui=false",*args],directory=directory)
    return result.decode("utf-8","replace")


def register_project(c):
    def inventory(key,desc,operation,expected,fields=None,example=None):
        c.add("project."+key,desc,{"directory":DIR,**(fields or {})},
              lambda w,a:{"value":operation(w,sources(w,a["directory"]),a)},
              {"directory":PROJECT,**(example or {})},
              (lambda r,w:expected(r["value"])) if callable(expected) else field("value",expected))
    inventory("language_counts","Count local project files by programming language",
              lambda w,p,a:dict(Counter(language(x) for x in p)),lambda x:x.get("Python")==2)
    inventory("language_lines","Count physical and nonblank source lines per programming language",
              lambda w,p,a:count_code(w,p),lambda x:x["Python"]["nonblank"]>=8)
    inventory("largest_sources","Identify the largest recognized source files in KB",
              lambda w,p,a:[{"path":w.relative(x),"kb":round(x.stat().st_size/1000,3)} for x in sorted(
                  (x for x in p if language(x)!="Other"),key=lambda x:-x.stat().st_size)[:a["limit"]]],
              lambda x:len(x)==2,{"limit":integer(1,20)},{"limit":2})
    inventory("test_files","List Python and JavaScript files conventionally discovered as tests",
              lambda w,p,a:[w.relative(x) for x in p if x.name.startswith("test_") or ".test." in x.name or ".spec." in x.name],
              ["repo/test_main.py"])
    inventory("readmes","Find project readme documentation",
              lambda w,p,a:[w.relative(x) for x in p if x.stem.casefold()=="readme"],["repo/README.md"])
    inventory("license_files","Discover local LICENSE and COPYING files",
              lambda w,p,a:[w.relative(x) for x in p if x.stem.casefold() in {"license","copying","licence"}],["repo/LICENSE"])
    inventory("dependency_files","Find lock and dependency manifests in a source project",
              lambda w,p,a:[w.relative(x) for x in p if x.name in {"package.json","package-lock.json","Cargo.toml","Cargo.lock",
                  "go.mod","go.sum","requirements.txt","pyproject.toml","uv.lock","pnpm-lock.yaml","Pipfile"}],
              lambda x:"repo/package.json" in x and "repo/requirements.txt" in x)
    inventory("ci_workflows","Inventory GitHub Actions CI workflow YAML files",
              lambda w,p,a:[w.relative(x) for x in p if "/.github/workflows/" in w.relative(x) and x.suffix in (".yaml",".yml")],
              ["repo/.github/workflows/check.yml"])
    inventory("todo_lines","Find source lines marked TODO, FIXME or XXX with exact line locations",
              lambda w,p,a:source_matches(w,p,re.compile(r"\b(?:TODO|FIXME|XXX)\b"),a["limit"]),
              lambda x:x[0]["file"]==SCRIPT,{"limit":integer(1,30)},{"limit":5})
    inventory("merge_markers","Detect unresolved Git conflict markers in source files",
              lambda w,p,a:source_matches(w,p,re.compile(r"^(?:<<<<<<< |=======\s*$|>>>>>>> )"),40),[])
    inventory("test_fraction","Measure ratio of conventional test files to code files",
              lambda w,p,a:project_test_fraction(p),0.5)
    inventory("entrypoints","Find common executable source entry point filenames",
              lambda w,p,a:[w.relative(x) for x in p if x.name in {"main.py","index.ts","index.js","main.go","main.rs","Program.cs","__main__.py"}],
              [SCRIPT])
    inventory("topology","Summarize counts of direct-root files and distinct source subfolders",
              lambda w,p,a:folder_layout(w,p,a["directory"]),lambda x:x["root_files"]>=6 and ".github" in x["folders"])
    def report(w,a):
        files=sources(w,a["directory"])
        return w.write_json(a["out"],{"languages":count_code(w,files),
                                      "files":[{"path":w.relative(path),"sha256":digest(path)} for path in files]})
    c.add("project.write_source_inventory","Persist project file fingerprints and language totals for repeatable review",
          {"directory":DIR,"out":OUT},report,{"directory":PROJECT,"out":"p_inventory.json"},
          written("p_inventory.json",lambda p:len(json.loads(p.read_bytes())["files"])>=9))

    def py(key,desc,operation,expected,fields=None,example=None):
        def run(w,a):
            src=w.read_text(a["src"])
            return {"value":operation(ast.parse(src),src,a)}
        c.add("python."+key,desc,{"src":SRC,**(fields or {})},run,{"src":SCRIPT,**(example or {})},
              (lambda r,w:expected(r["value"])) if callable(expected) else field("value",expected))
    py("syntax_check","Validate Python source syntax without importing or running it",lambda t,s,a:True,True)
    py("imports","List static imports and relative import module names",lambda t,s,a:python_imports(t),["math"])
    py("functions","List top-level Python function names and source spans",
       lambda t,s,a:definitions(t,(ast.FunctionDef,ast.AsyncFunctionDef)),lambda x:x[0]["name"]=="area")
    py("classes","List top-level Python classes and source spans",lambda t,s,a:definitions(t,ast.ClassDef),
       lambda x:x[0]["name"]=="Box")
    py("class_methods","List statically declared methods by class",
       lambda t,s,a:{n.name:[m.name for m in n.body if isinstance(m,(ast.FunctionDef,ast.AsyncFunctionDef))] for n in t.body if isinstance(n,ast.ClassDef)},
       {"Box":["label"]})
    py("docstrings","List module and top-level definitions with their docstrings",
       lambda t,s,a:{"module":ast.get_docstring(t),"definitions":{n.name:ast.get_docstring(n) for n in t.body if isinstance(n,(ast.ClassDef,ast.FunctionDef,ast.AsyncFunctionDef))}},
       lambda x:x["module"]=="Shape helpers.")
    py("branch_counts","Estimate per-function branch complexity from Python AST nodes",
       lambda t,s,a:python_complexity(t),lambda x:x[0]=={"name":"area","branches":2})
    py("public_api","Inspect public module functions and parameter names from the syntax tree",
       lambda t,s,a:{n.name:[v.arg for v in (*n.args.posonlyargs,*n.args.args,*n.args.kwonlyargs)] for n in t.body if isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef)) and not n.name.startswith("_")},
       {"area":["radius"]})
    py("top_level_assignments","List module-level names and whether the assignment has a type annotation",
       lambda t,s,a:[{"name":target.id,"typed":isinstance(n,ast.AnnAssign)} for n in t.body if isinstance(n,(ast.Assign,ast.AnnAssign)) for target in ([n.target] if isinstance(n,ast.AnnAssign) else n.targets) if isinstance(target,ast.Name)],
       [{"name":"SCALE","typed":True}])
    py("calls","Find direct static call sites for a dotted Python callee",
       lambda t,s,a:[n.lineno for n in ast.walk(t) if isinstance(n,ast.Call) and dotted(n.func)==a["callee"]],
       [10],{"callee":text("Dotted call name as written in source.")},{"callee":"str"})
    py("comment_lines","List Python comment lines using tokenization",
       lambda t,s,a:[[p.start[0],p.string] for p in tokenize.generate_tokens(StringIO(s).readline) if p.type==tokenize.COMMENT],
       lambda x:x[0][1].startswith("# TODO"))
    py("unannotated_functions","List functions missing return or non-self parameter annotations",
       lambda t,s,a:[n.name for n in funcs(t) if n.returns is None or any(arg.annotation is None and arg.arg not in ("self","cls") for arg in (*n.args.posonlyargs,*n.args.args,*n.args.kwonlyargs))],
       ["label"])

    def parse(key,desc,src,fn,expected):
        c.add("config."+key,desc,{"src":SRC},lambda w,a:{"value":fn(w.read_text(a["src"]))},{"src":src},
              (lambda r,w:expected(r["value"])) if callable(expected) else field("value",expected))
    parse("python_requirements","Read Python requirements and version specifiers without resolving packages",
          "repo/requirements.txt",requirements,[{"name":"Pillow","requirement":">=10"}])
    parse("node_dependencies","Inspect package.json production and development dependency groups",
          "repo/package.json",lambda s:{k:json.loads(s).get(k,{}) for k in ("dependencies","devDependencies","peerDependencies")},
          {"dependencies":{"zod":"^3.24.0"},"devDependencies":{},"peerDependencies":{}})
    parse("npm_scripts","List declarative package.json scripts without executing them",
          "repo/package.json",lambda s:json.loads(s).get("scripts",{}),{"check":"node --check index.js"})
    parse("ini_sections","Parse INI sections and their settings with interpolation disabled",
          "repo/demo.ini",parse_ini,{"render":{"quality":"high"}})
    parse("yaml_top_keys","Read YAML root keys using the safe loader",
          "repo/.github/workflows/check.yml",yaml_keys,["jobs","name"])
    parse("xml_outline","List XML root tag and direct child tags, disallowing declarations",
          "repo/demo.xml",xml_outline,{"root":"project","children":["name"]})
    parse("dotenv_keys","Show .env variable names and duplicates without disclosing values",
          "repo/demo.env",dotenv_keys,{"keys":["MODE","REGION"],"duplicates":["MODE"]})
    parse("editorconfig_rules","Read EditorConfig global settings and file pattern rules",
          "repo/.editorconfig",lambda s:parse_ini("[global]\n"+s),{"global":{"root":"true"},"*.py":{"indent_size":"4"}})

    def git_read(key,desc,argv,unpack,expected,fields=None,example=None):
        c.add("git."+key,desc,{"repository":DIR,**(fields or {})},
              lambda w,a:{"value":unpack(git(w,a["repository"],argv(a)))},
              {"repository":PROJECT,**(example or {})},
              (lambda r,w:expected(r["value"])) if callable(expected) else field("value",expected),driver="git")
    limit={"limit":integer(1,50)}
    sample={"limit":3}
    git_read("status","Report tracked and untracked worktree changes in porcelain format",
             lambda a:["status","--porcelain=v1","--untracked-files=normal"],str.splitlines,[])
    git_read("branch","Read the checked-out symbolic branch name",
             lambda a:["branch","--show-current"],str.strip,"main")
    git_read("head_commit","Resolve the current Git commit as a full object hash",
             lambda a:["rev-parse","--verify","HEAD"],str.strip,lambda x:bool(re.fullmatch(r"[0-9a-f]{40,64}",x)))
    git_read("recent_commits","List recent commit object IDs and subjects",
             lambda a:["log","-n",str(a["limit"]),"--format=%H%x09%s"],str.splitlines,
             lambda x:len(x)==2 and x[0].endswith("Review pass"),limit,sample)
    git_read("shortstat","Show insertions and deletions between HEAD and the current worktree",
             lambda a:["diff","--no-ext-diff","--no-textconv","--shortstat","HEAD","--"],str.strip,"")
    git_read("staged_paths","List files with staged changes",
             lambda a:["diff","--no-ext-diff","--no-textconv","--cached","--name-only","--"],str.splitlines,[])
    git_read("unstaged_paths","List modified tracked files outside the staging index",
             lambda a:["diff","--no-ext-diff","--no-textconv","--name-only","--"],str.splitlines,[])
    git_read("tracked_paths","List paths in the local Git index",
             lambda a:["-c","core.quotepath=false","ls-files","-z"],lambda s:s.split("\0")[:-1],
             lambda x:"main.py" in x)
    git_read("tags","List local release or checkpoint tag names",
             lambda a:["tag","--list"],str.splitlines,["v0.1.0"])
    git_read("branch_list","List local branches from refs without reading remotes",
             lambda a:["for-each-ref","--format=%(refname:short)","refs/heads"],str.splitlines,["main"])
    git_read("tracked_ignored","Find index entries currently matched by standard ignore rules",
             lambda a:["ls-files","--cached","--ignored","--exclude-standard"],str.splitlines,[])
    git_read("untracked_paths","Find untracked paths excluding standard ignored files",
             lambda a:["ls-files","--others","--exclude-standard"],str.splitlines,[])
    git_read("commit_count","Count commits reachable from the checked-out HEAD",
             lambda a:["rev-list","--count","HEAD"],lambda s:int(s.strip()),2)
    git_read("last_change","Read the last commit subject touching a named index path",
             lambda a:["--literal-pathspecs","log","-1","--format=%s","--",repo_file(a["path"])],
             str.strip,"Initial fixture",{"path":SRC},{"path":"main.py"})
    git_read("authors","Count reachable commits by author display name",
             lambda a:["shortlog","-sn","HEAD"],lambda s:{name:int(n) for n,name in (line.strip().split("\t",1) for line in s.splitlines())},
             {"Library Fixture":2})
    git_read("head_tree","List the object types and paths in the top-level HEAD tree",
             lambda a:["ls-tree","HEAD"],str.splitlines,lambda x:any(y.endswith("\tmain.py") for y in x))
    git_read("head_changes","List statuses of paths changed in the latest commit",
             lambda a:["diff-tree","--no-commit-id","--name-status","-r","HEAD"],str.splitlines,["M\tREADME.md"])
    git_read("tag_targets","List tag names with the Git object type and object hash",
             lambda a:["for-each-ref","--format=%(refname:short)%09%(objecttype)%09%(objectname)","refs/tags"],
             str.splitlines,lambda x:x[0].startswith("v0.1.0\tcommit\t"))
    git_read("ignored_paths","List untracked paths filtered out by standard Git ignore patterns",
             lambda a:["ls-files","--others","--ignored","--exclude-standard"],str.splitlines,["draft.tmp"])


def repo_file(name):
    path=PurePosixPath(name)
    if path.is_absolute() or ".." in path.parts or name.startswith("-") or ":" in name or "\\" in name:
        raise ToolError("Expected a repository-relative literal index path")
    return name


def project_test_fraction(paths):
    code=[p for p in paths if language(p) in {"Python","JavaScript","TypeScript","Rust","Go","C","C++","C#","Java"}]
    return round(sum(x.name.startswith("test_") or ".test." in x.name for x in code)/max(1,len(code)),3)


def folder_layout(w,paths,folder):
    root=w.path(folder,kind="dir")
    split=[path.relative_to(root).parts for path in paths]
    return {"folders":sorted({p[0] for p in split if len(p)>1}),"root_files":sum(len(p)==1 for p in split)}


def parse_ini(source):
    parsed=ConfigParser(interpolation=None)
    parsed.read_string(source)
    return {section:dict(parsed.items(section)) for section in parsed.sections()}


def xml_outline(source):
    if re.search(r"<!DOCTYPE|<!ENTITY",source,re.I):
        raise ToolError("XML definitions or external entities are unsupported")
    root=ET.fromstring(source)
    return {"root":root.tag,"children":[c.tag for c in root]}


def yaml_keys(source):
    import yaml
    node=yaml.safe_load(source)
    if not isinstance(node,dict):
        raise ToolError("Expected a YAML mapping")
    return sorted(str(k) for k in node)


def dotenv_keys(source):
    count=Counter(re.findall(r"(?m)^\s*(?:export\s+)?([_A-Za-z][_A-Za-z0-9]*)\s*=",source))
    return {"keys":list(count),"duplicates":[k for k,v in count.items() if v>1]}

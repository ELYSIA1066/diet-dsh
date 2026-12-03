"""Local CLI, GPU, GitHub, Ollama, Docker, aria2c and skill-runner tools."""
import json
from pathlib import Path
import shutil
import subprocess
import urllib.error
import urllib.request

from core import OUT, ToolError, choice, field, integer, obj, text

CODEX_SKILLS = Path.home() / ".codex" / "skills"


def _run_cmd(args, *, cwd=None, timeout=15):
    exe = shutil.which(args[0]) or args[0]
    try:
        proc = subprocess.run(
            [exe, *args[1:]],
            cwd=str(cwd) if cwd else None,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except FileNotFoundError as exc:
        raise ToolError(f"Executable not found: {args[0]}") from exc
    except subprocess.TimeoutExpired as exc:
        raise ToolError(f"Command timed out after {timeout}s: {args[0]}") from exc
    return proc


def _http_json(url, *, payload=None, timeout=3):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if payload is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.URLError as exc:
        raise ToolError(f"Local service unavailable at {url}: {exc.reason}") from exc
    except Exception as exc:
        raise ToolError(f"HTTP request failed for {url}: {exc}") from exc


def register_local_ops(c):
    # --- system.* ---
    def gpu_status(_w, _a):
        proc = _run_cmd([
            "nvidia-smi",
            "--query-gpu=index,name,memory.total,memory.used,memory.free,utilization.gpu,temperature.gpu",
            "--format=csv,noheader,nounits",
        ])
        if proc.returncode != 0:
            raise ToolError(proc.stderr.strip() or proc.stdout.strip() or "nvidia-smi failed")
        gpus = []
        for line in proc.stdout.strip().splitlines():
            parts = [p.strip() for p in line.split(",")]
            if len(parts) >= 7:
                gpus.append({
                    "index": int(parts[0]),
                    "name": parts[1],
                    "memory_total_mib": int(parts[2]),
                    "memory_used_mib": int(parts[3]),
                    "memory_free_mib": int(parts[4]),
                    "utilization_pct": int(parts[5]),
                    "temperature_c": int(parts[6]),
                })
        return {"gpus": gpus}

    c.add("system.gpu_status", "Query local NVIDIA GPU memory, utilization, temperature, and power draw via nvidia-smi",
          {}, gpu_status, {}, lambda r, _w: isinstance(r.get("gpus"), list) and len(r["gpus"]) >= 1)

    def gpu_processes(_w, _a):
        proc = _run_cmd([
            "nvidia-smi",
            "--query-compute-apps=pid,process_name,used_memory",
            "--format=csv,noheader,nounits",
        ])
        if proc.returncode != 0:
            raise ToolError(proc.stderr.strip() or "nvidia-smi failed")
        procs = []
        for line in proc.stdout.strip().splitlines():
            parts = [p.strip() for p in line.split(",")]
            if len(parts) >= 3:
                procs.append({"pid": int(parts[0]), "name": parts[1], "used_memory_mib": parts[2]})
        return {"processes": procs}

    c.add("system.gpu_processes", "List active compute processes using local NVIDIA GPUs via nvidia-smi",
          {}, gpu_processes, {}, lambda r, _w: isinstance(r.get("processes"), list))

    def cli_versions(_w, _a):
        cmds = {
            "ffmpeg": ["-version"],
            "ffprobe": ["-version"],
            "git": ["--version"],
            "rg": ["--version"],
            "gh": ["--version"],
            "docker": ["--version"],
            "ollama": ["--version"],
            "aria2c": ["--version"],
            "dotnet": ["--version"],
            "python": ["--version"],
        }
        out = {}
        for name, flags in cmds.items():
            path = shutil.which(name)
            if not path:
                out[name] = {"installed": False}
                continue
            proc = _run_cmd([name, *flags], timeout=5)
            first = (proc.stdout or proc.stderr).strip().splitlines()[0] if (proc.stdout or proc.stderr).strip() else ""
            out[name] = {"installed": True, "path": path, "version": first[:160]}
        return {"clis": out}

    c.add("system.cli_versions", "Check availability, path, and version of local CLI tools on PATH",
          {}, cli_versions, {}, lambda r, _w: r.get("clis", {}).get("rg", {}).get("installed") is True)

    # --- search.* ---
    def rg_search(w, a):
        root = w.path(a.get("dir", "."), kind="dir")
        cmd = ["rg", "--json", "--max-count", str(a.get("max_per_file", 20))]
        if a.get("fixed", False):
            cmd.append("-F")
        if a.get("ignore_case", False):
            cmd.append("-i")
        if a.get("glob"):
            cmd.extend(["-g", a["glob"]])
        cmd.extend([a["pattern"], "."])
        proc = _run_cmd(cmd, cwd=root, timeout=15)
        if proc.returncode not in (0, 1):
            raise ToolError(proc.stderr.strip() or "rg failed")
        matches = []
        cap = a.get("limit", 100)
        for line in proc.stdout.splitlines():
            item = json.loads(line)
            if item.get("type") == "match":
                data = item["data"]
                matches.append({
                    "path": data["path"]["text"].replace("\\", "/"),
                    "line": data["line_number"],
                    "text": data["lines"]["text"].rstrip("\r\n")[:240],
                })
                if len(matches) >= cap:
                    break
        return {"count": len(matches), "matches": matches}

    c.add("search.ripgrep", "Fast regex or literal text search inside a workspace directory using ripgrep (rg)",
          {"pattern": text("Search pattern"), "dir": text("Workspace directory, default '.'"),
           "glob": text("Optional file glob"), "fixed": {"type": "boolean"},
           "ignore_case": {"type": "boolean"}, "limit": integer(1, 500), "max_per_file": integer(1, 100)},
          rg_search, {"pattern": "notes", "dir": ".", "limit": 10},
          lambda r, _w: isinstance(r.get("matches"), list), required=["pattern"])

    def rg_files(w, a):
        root = w.path(a.get("dir", "."), kind="dir")
        cmd = ["rg", "--files"]
        if a.get("glob"):
            cmd.extend(["-g", a["glob"]])
        proc = _run_cmd(cmd, cwd=root, timeout=15)
        if proc.returncode not in (0, 1):
            raise ToolError(proc.stderr.strip() or "rg --files failed")
        files = [line.replace("\\", "/") for line in proc.stdout.splitlines()[:a.get("limit", 200)]]
        return {"count": len(files), "files": files}

    c.add("search.ripgrep_files", "List workspace files matching an optional glob via ripgrep --files",
          {"dir": text("Workspace directory, default '.'"), "glob": text("Optional file glob"), "limit": integer(1, 2000)},
          rg_files, {"dir": ".", "limit": 20},
          lambda r, _w: r.get("count", 0) >= 1, required=[])

    # --- github.* ---
    def gh_auth(_w, _a):
        proc = _run_cmd(["gh", "auth", "status"], timeout=10)
        combined = (proc.stdout + "\n" + proc.stderr).strip()
        return {"authenticated": proc.returncode == 0, "summary": combined[:600]}

    c.add("github.auth_status", "Check GitHub CLI (gh) authentication status without exposing tokens",
          {}, gh_auth, {}, lambda r, _w: isinstance(r.get("authenticated"), bool))

    def gh_repo_view(w, a):
        cmd = ["gh", "repo", "view"]
        if a.get("repo"):
            cmd.append(a["repo"])
        cmd.extend(["--json", "nameWithOwner,description,url,defaultBranchRef,stargazerCount"])
        proc = _run_cmd(cmd, cwd=w.root, timeout=15)
        if proc.returncode != 0:
            raise ToolError(proc.stderr.strip() or "gh repo view failed")
        return json.loads(proc.stdout)

    c.add("github.repo_view", "Inspect a GitHub repository metadata via gh",
          {"repo": text("owner/name; omit for current workspace repo")},
          gh_repo_view, {"repo": "pallets/click"},
          lambda r, _w: "nameWithOwner" in r, required=[])

    def gh_pr_list(w, a):
        cmd = ["gh", "pr", "list", "--repo", a["repo"], "--state", a.get("state", "open"),
               "--limit", str(a.get("limit", 10)), "--json", "number,title,state,url"]
        proc = _run_cmd(cmd, cwd=w.root, timeout=15)
        if proc.returncode != 0:
            raise ToolError(proc.stderr.strip() or "gh pr list failed")
        return {"prs": json.loads(proc.stdout)}

    c.add("github.pr_list", "List pull requests for a GitHub repository via gh",
          {"repo": text("owner/name"), "state": choice("open", "closed", "merged", "all"), "limit": integer(1, 50)},
          gh_pr_list, {"repo": "pallets/click", "state": "open", "limit": 3},
          lambda r, _w: isinstance(r.get("prs"), list), required=["repo"])

    def gh_issue_list(w, a):
        cmd = ["gh", "issue", "list", "--repo", a["repo"], "--state", a.get("state", "open"),
               "--limit", str(a.get("limit", 10)), "--json", "number,title,state,url"]
        proc = _run_cmd(cmd, cwd=w.root, timeout=15)
        if proc.returncode != 0:
            raise ToolError(proc.stderr.strip() or "gh issue list failed")
        return {"issues": json.loads(proc.stdout)}

    c.add("github.issue_list", "List issues for a GitHub repository via gh",
          {"repo": text("owner/name"), "state": choice("open", "closed", "all"), "limit": integer(1, 50)},
          gh_issue_list, {"repo": "pallets/click", "state": "open", "limit": 3},
          lambda r, _w: isinstance(r.get("issues"), list), required=["repo"])

    def gh_run_list(w, a):
        cmd = ["gh", "run", "list", "--repo", a["repo"], "--limit", str(a.get("limit", 10)),
               "--json", "databaseId,displayTitle,status,conclusion,workflowName,url"]
        proc = _run_cmd(cmd, cwd=w.root, timeout=15)
        if proc.returncode != 0:
            raise ToolError(proc.stderr.strip() or "gh run list failed")
        return {"runs": json.loads(proc.stdout)}

    c.add("github.run_list", "List recent GitHub Actions workflow runs via gh",
          {"repo": text("owner/name"), "limit": integer(1, 30)},
          gh_run_list, {"repo": "pallets/click", "limit": 3},
          lambda r, _w: isinstance(r.get("runs"), list), required=["repo"])

    # --- ollama.* ---
    def ollama_version(_w, _a):
        proc = _run_cmd(["ollama", "--version"], timeout=5)
        text_out = (proc.stdout or proc.stderr).strip()
        if proc.returncode != 0 and not text_out:
            raise ToolError("ollama --version failed")
        return {"version": text_out.splitlines()[0][:160]}

    c.add("ollama.version", "Read installed local Ollama CLI version without starting the server",
          {}, ollama_version, {}, lambda r, _w: "ollama" in r.get("version", "").lower())

    def ollama_list(_w, _a):
        return _http_json("http://127.0.0.1:11434/api/tags", timeout=3)

    c.add("ollama.list_models", "List locally pulled Ollama models when the local Ollama server is running",
          {}, ollama_list, {}, lambda r, _w: "models" in r)

    def ollama_running(_w, _a):
        return _http_json("http://127.0.0.1:11434/api/ps", timeout=3)

    c.add("ollama.running", "List currently loaded Ollama models in memory/VRAM",
          {}, ollama_running, {}, lambda r, _w: "models" in r)

    def ollama_generate(_w, a):
        return _http_json(
            "http://127.0.0.1:11434/api/generate",
            payload={"model": a["model"], "prompt": a["prompt"], "stream": False},
            timeout=60,
        )

    c.add("ollama.generate", "Run a non-streaming completion on a local Ollama model",
          {"model": text("Model tag"), "prompt": text("Prompt text", maximum=16000)},
          ollama_generate, {"model": "llama3.2", "prompt": "hi"},
          lambda r, _w: "response" in r)

    # --- docker.* ---
    def docker_version(_w, _a):
        proc = _run_cmd(["docker", "--version"], timeout=5)
        if proc.returncode != 0:
            raise ToolError(proc.stderr.strip() or "docker --version failed")
        return {"version": proc.stdout.strip()}

    c.add("docker.version", "Read installed local Docker CLI version",
          {}, docker_version, {}, lambda r, _w: "Docker" in r.get("version", ""))

    def docker_ps(_w, a):
        cmd = ["docker", "ps", "--format", "{{json .}}"]
        if a.get("all", True):
            cmd.insert(2, "-a")
        proc = _run_cmd(cmd, timeout=5)
        if proc.returncode != 0:
            raise ToolError(proc.stderr.strip().splitlines()[0] if proc.stderr.strip() else "docker ps failed")
        items = [json.loads(line) for line in proc.stdout.strip().splitlines() if line.strip()]
        return {"containers": items}

    c.add("docker.ps", "List local Docker containers when the Docker daemon is running",
          {"all": {"type": "boolean"}}, docker_ps, {"all": True},
          lambda r, _w: isinstance(r.get("containers"), list), required=[])

    def docker_images(_w, _a):
        proc = _run_cmd(["docker", "images", "--format", "{{json .}}"], timeout=5)
        if proc.returncode != 0:
            raise ToolError(proc.stderr.strip().splitlines()[0] if proc.stderr.strip() else "docker images failed")
        items = [json.loads(line) for line in proc.stdout.strip().splitlines() if line.strip()]
        return {"images": items}

    c.add("docker.images", "List local Docker images when the Docker daemon is running",
          {}, docker_images, {}, lambda r, _w: isinstance(r.get("images"), list))

    # --- net.* ---
    def download_aria2(w, a):
        if not a["url"].startswith(("https://", "http://")):
            raise ToolError("Only http(s) URLs are allowed")
        target = w.path(a["out"], allow_new=True)
        proc = _run_cmd([
            "aria2c",
            "--allow-overwrite=false",
            "--auto-file-renaming=false",
            f"--max-connection-per-server={a.get('connections', 4)}",
            "--dir", str(target.parent),
            "--out", target.name,
            a["url"],
        ], timeout=60)
        if proc.returncode != 0 or not target.is_file():
            raise ToolError(proc.stderr.strip() or proc.stdout.strip() or "aria2c download failed")
        return {"path": w.relative(target), "bytes": target.stat().st_size}

    c.add("net.download_aria2", "Download a public HTTP(S) file into a new workspace path using aria2c",
          {"url": text("HTTP(S) URL", maximum=2000), "out": OUT, "connections": integer(1, 16)},
          download_aria2, {"url": "https://example.com/", "out": "aria2_test.html", "connections": 2},
          lambda r, w: (w.root / r["path"]).is_file(), required=["url", "out"])

    # --- media_skill.* ---
    def list_local_skills(_w, a):
        manifest = Path(__file__).resolve().parent / "skills.json"
        if not manifest.is_file():
            return {"count": 0, "skills": []}
        entries = json.loads(manifest.read_text(encoding="utf-8"))
        q = (a.get("query") or "").strip().lower()
        filtered = []
        for entry in entries:
            name = entry.get("sourceRoot", "")
            aliases = entry.get("aliases", [])
            hay = (name + " " + " ".join(aliases)).lower()
            if not q or q in hay:
                filtered.append({"name": name, "aliases": aliases, "file": entry["file"]})
        limit = a.get("limit", 50)
        return {"total": len(entries), "matched": len(filtered), "skills": filtered[:limit]}

    c.add("media_skill.list_local", "List or filter indexed local Codex/Agents/Gemini skills from skills.json",
          {"query": text("Optional keyword filter"), "limit": integer(1, 200)},
          list_local_skills, {"query": "video", "limit": 20},
          lambda r, _w: r.get("total", 0) >= 1, required=[])

    def hyperframes_check(_w, _a):
        cli = CODEX_SKILLS / "hyperframes" / "scripts" / "plugin-cli.mjs"
        if not cli.is_file():
            raise ToolError("hyperframes plugin-cli.mjs not found")
        proc = _run_cmd(["node", str(cli), "--help"], timeout=10)
        return {"ok": proc.returncode == 0, "help": (proc.stdout or proc.stderr).strip()[:600]}

    c.add("media_skill.hyperframes_check", "Check the local Hyperframes skill CLI script availability",
          {}, hyperframes_check, {}, lambda r, _w: r.get("ok") is True)

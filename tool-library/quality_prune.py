"""Apply verified, version-matched removals to the active tool catalogue."""
import argparse
from contextlib import closing, contextmanager, nullcontext
import json
import os
from pathlib import Path
import subprocess
from tempfile import NamedTemporaryFile, TemporaryDirectory

from core import digest, ROOT
from quality import implementation_hash, load_json, node_run, read_inventory, REPO
from quality_scores import connect, json_text, now, score, THRESHOLD


MANIFEST = "quality-retired-tools.json"


def selected(rows, inventory, prerequisites, retired):
    result = {}
    for row in rows:
        key = row["tool_key"]
        item = inventory.get(key)
        if key in retired:
            state = "already_removed" if retired[key]["toolVersion"] == row["tool_version"] else "version_changed"
        elif item is None or item["version"] != row["tool_version"]:
            state = "version_changed"
        elif item["origin"] == "native_loaded":
            state = "native_protected"
        else:
            state = "ready"
        result[key] = {"key": key, "toolVersion": row["tool_version"], "upperScore": row["upper_score"], "state": state}

    while True:
        removing = {key for key, row in result.items() if row["state"] == "ready"}
        blockers = {}
        for dependent, required in prerequisites.items():
            if dependent in inventory and dependent not in removing:
                for key in required:
                    if key in removing:
                        blockers.setdefault(key, []).append(dependent)
        if not blockers:
            return result
        for key, dependents in blockers.items():
            result[key].update(state="protected_dependency", dependents=sorted(dependents))


def host_active(repo):
    if os.name != "nt":
        return True
    # Return just a count. Process arguments can contain private configuration.
    root = str(repo).replace("'", "''")
    script = (
        f"$repo = '{root}'; $slash = $repo.Replace('\\', '/'); "
        "$processes = Get-CimInstance Win32_Process -ErrorAction Stop; "
        "$matching = @($processes | Where-Object { "
        "$_.Name -match '^(node|electron|dsh|DeepSeek.?Harness).*\\.exe$' -and "
        "($_.CommandLine -like ('*' + $repo + '*') -or $_.CommandLine -like ('*' + $slash + '*') "
        "-or $_.CommandLine -match '--profile[ =]+(host|desktop|acp)\\b') }); "
        "$matching.Count"
    )
    try:
        result = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], timeout=25, check=True,
                                capture_output=True, text=True, creationflags=subprocess.CREATE_NO_WINDOW)
        return int(result.stdout.strip()) > 0
    except (ValueError, OSError, subprocess.SubprocessError):
        return True


def owned_target(path, expected, library, retained_roots, claims):
    """Resolve one explicitly owned file before unlinking it."""
    source = Path(path)
    if source.is_absolute() or source.drive or ".." in source.parts or any(":" in part for part in source.parts) or claims != 1:
        return None
    managed = library / "managed"
    lexical = managed / source
    if not lexical.is_file() or lexical.is_symlink():
        return None
    managed_root = managed.resolve(strict=True)
    resolved = lexical.resolve(strict=True)
    if managed_root != managed or resolved != lexical or not resolved.is_relative_to(managed_root):
        return None
    info = resolved.stat()
    if info.st_nlink != 1 or any(resolved == item or resolved.is_relative_to(item) for item in retained_roots):
        return None
    return resolved if digest(resolved) == expected else None


def write_atomic(path, value):
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, prefix=path.name + ".", delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(json_text(value) + "\n")
            stream.close()
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)


@contextmanager
def catalogue_lock(library):
    lock = library / ".quality-retirement.lock"
    with lock.open("x", encoding="utf-8") as stream:
        try:
            stream.write(str(os.getpid()) + "\n")
            stream.flush()
            yield
        finally:
            stream.close()
            lock.unlink()


def remove_owned(rows, ownership, command_inventory):
    all_claims = [entry for files in ownership.values() for entry in files]
    removed = {row["key"] for row in rows if row["state"] in ("removed", "already_removed")}
    retained_roots = {Path(item["path"]).resolve().parent for key, item in command_inventory.items()
                      if key not in removed and item.get("path")}
    # Suppressed and inactive registrations still own their source directories.
    for skill in load_json(ROOT / "skills.json"):
        tag = (skill.get("aliases") or ["skill"])[0]
        if "skills:" + tag not in removed:
            retained_roots.add((ROOT / Path(skill["sourceRoot"]).expanduser()).resolve())
    for row in rows:
        if row["state"] not in ("removed", "already_removed"):
            continue
        row["files"] = []
        for item in ownership.get(row["key"], []):
            claimed = sum(os.path.normcase(other["path"]) == os.path.normcase(item["path"]) for other in all_claims)
            target = owned_target(item["path"], item["sha256"], ROOT, retained_roots, claimed)
            if target:
                target.unlink()
            row["files"].append({"path": item["path"], "state": "deleted" if target else "retained"})


def current_catalogue(db, node, output):
    local = {row[0] for row in db.execute("SELECT DISTINCT tool_key FROM evaluations WHERE case_id='registered-example'")}
    with TemporaryDirectory(dir=output, prefix="catalogue-") as directory:
        stage = Path(directory).resolve(strict=True)
        if stage.parent != output:
            raise ValueError("Catalogue verification must use the audit directory")
        snapshot_path = stage / "catalogue.json"
        node_run(str(node), [ROOT / "quality-index.mjs", snapshot_path])
        snapshot = load_json(snapshot_path)
        inventory = read_inventory(snapshot, local, implementation_hash())
        return inventory, snapshot["hardToolPrerequisites"]


def prune(database, node, apply, owned):
    output = database.parent
    manifest_path = ROOT / MANIFEST
    ownership = load_json(owned) if owned else {}
    with closing(connect(database, False)) as db:
        rows = db.execute("""
            SELECT * FROM quality_score_current
            WHERE removal_status='eligible' AND upper_score<? AND attributable_failures>=2 ORDER BY tool_key
        """, (THRESHOLD,)).fetchall()
        result = {"assessed": db.execute("SELECT COUNT(*) FROM quality_score_current").fetchone()[0],
                  "eligible": len(rows), "applied": apply, "tools": []}
        if rows:
            for row in rows:
                records = db.execute("""
                    SELECT source,facts_json FROM quality_observations
                    WHERE assessment_id=? AND tool_key=? AND tool_version=? ORDER BY rowid
                """, (row["assessment_id"], row["tool_key"], row["tool_version"]))
                fresh_score = score(row, [(record["source"], json.loads(record["facts_json"])) for record in records])
                if fresh_score["removal"] != "eligible" or fresh_score["upper"] != row["upper_score"]:
                    raise ValueError("Retirement evidence does not reproduce the saved score")
            original = load_json(manifest_path) if manifest_path.is_file() else {"version": 1, "tools": []}
            retired = {row["key"]: row for row in original["tools"]}
            inventory, prerequisites = current_catalogue(db, node, output)
            decisions = selected(rows, inventory, prerequisites, retired)
            result["tools"] = list(decisions.values())
            if apply and any(row["state"] in ("ready", "already_removed") for row in decisions.values()):
                if host_active(REPO):
                    for row in decisions.values():
                        if row["state"] in ("ready", "already_removed"):
                            row["state"] = "active_host"
                else:
                    for row in decisions.values():
                        if row["state"] == "ready":
                            retired[row["key"]] = {"key": row["key"], "toolVersion": row["toolVersion"],
                                                   "assessment": rows[0]["assessment_id"]}
                    staged = {"version": 1, "tools": sorted(retired.values(), key=lambda row: row["key"])}
                    if staged != original:
                        write_atomic(manifest_path, staged)
                    for row in decisions.values():
                        if row["state"] == "ready":
                            row["state"] = "removed"
                    if ownership and not host_active(REPO):
                        remove_owned(result["tools"], ownership, inventory)
                    with db:
                        db.executemany("INSERT OR IGNORE INTO quality_removal_events VALUES (?,?,?,?,?)",
                            [(rows[0]["assessment_id"], row["key"], row["toolVersion"], now(), json_text(row))
                             for row in decisions.values() if row["state"] in ("removed", "already_removed")])
        result["removed"] = sum(row["state"] == "removed" for row in result["tools"])
        result["filesDeleted"] = sum(file["state"] == "deleted" for row in result["tools"] for file in row.get("files", []))
        write_atomic(output / "removal.json", result)
    print(json_text(result), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("--node", type=Path, default=REPO / ".cache/lean-toolchain/node-v24.22.3-win-x64/node.exe")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--owned-files", type=Path)
    args = parser.parse_args()
    with catalogue_lock(ROOT) if args.apply else nullcontext():
        prune(args.database.resolve(strict=True), args.node.resolve(strict=True), args.apply,
              args.owned_files and args.owned_files.resolve(strict=True))

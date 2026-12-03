"""Index all local Codex, Agents, and Gemini skills into tool-library/skills.json."""
import json
import os
from pathlib import Path
import re
import yaml

ROOT = Path(__file__).resolve().parent
EXTERNAL_SKILLS_DIR = ROOT.parent / "external-skills"


def get_skill_roots():
    roots = [
        ("codex", Path.home() / ".codex" / "skills"),
        ("agents", Path.home() / ".agents" / "skills"),
        ("gemini", Path.home() / ".gemini" / "config" / "skills"),
    ]
    if EXTERNAL_SKILLS_DIR.is_dir():
        for repo_dir in sorted(EXTERNAL_SKILLS_DIR.iterdir()):
            if repo_dir.is_dir() and not repo_dir.name.startswith("."):
                roots.append((f"github:{repo_dir.name}", repo_dir))
    return roots


def parse_frontmatter(path):
    raw = path.read_text(encoding="utf-8", errors="replace").lstrip("\ufeff")
    match = re.match(r"^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)", raw)
    if not match:
        return None
    try:
        meta = yaml.safe_load(match.group(1))
    except Exception:
        return None
    if not isinstance(meta, dict):
        return None
    name = meta.get("name")
    desc = meta.get("description")
    if not isinstance(name, str) or not name.strip() or not isinstance(desc, str) or not desc.strip():
        return None
    return {"name": name.strip(), "description": desc.strip()}


def main():
    seen_names = set()
    entries = []
    skipped = 0
    for source, base in get_skill_roots():
        if not base.is_dir():
            continue
        for skill_md in sorted(base.rglob("SKILL.md")):
            if any(part in {".system", ".git", "node_modules"} for part in skill_md.parts):
                continue
            folder = skill_md.parent
            meta = parse_frontmatter(skill_md)
            if not meta:
                skipped += 1
                continue
            skill_name = meta["name"]
            if skill_name in seen_names:
                continue
            seen_names.add(skill_name)
            aliases = [folder.name, source]
            if skill_name != folder.name:
                aliases.append(skill_name)
            entries.append({
                "file": catalog_path(skill_md),
                "sourceRoot": catalog_path(folder),
                "origin": "local",
                "aliases": aliases,
                "routes": {},
            })
    out = ROOT / "skills.json"
    out.write_text(json.dumps(entries, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {len(entries)} skills to {out} (skipped {skipped} without valid frontmatter)")


def catalog_path(path):
    try:
        return "~/" + path.relative_to(Path.home()).as_posix()
    except ValueError:
        return Path(os.path.relpath(path, ROOT)).as_posix()


if __name__ == "__main__":
    main()

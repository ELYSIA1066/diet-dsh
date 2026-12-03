"""Find and publish duplicate Skills whose retained entry covers the same files."""
import argparse
from collections import defaultdict
from contextlib import closing
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import stat

import yaml

from core import ROOT, digest
from quality import implementation_hash, read_inventory
from quality_prune import MANIFEST, REPO, catalogue_lock, host_active, selected, write_atomic
from quality_scores import connect, export_csv, json_text


FRONTMATTER = re.compile(r"\A---[ \t]*\n(.*?)\n---[ \t]*(?:\n|$)", re.S)
PUBLIC = REPO.parent / "LocalMcpHub/external-skills"
ALIAS = re.compile(r"Compatibility alias of `([a-z0-9_.-]+)`; use that ID for new references when no existing contract requires this one\. ")
PRIMARY = "Primary editorial path for this compatibility group. "
NOTICE_END = ("\nPreserve the callable ID when an existing manifest or client configuration uses it."
              "\nModified in AAS on 2026-09-05; original metadata and license notices are retained.")
NOTICE_PROCEDURES = (
    "The full instructions and support files remain local so existing installations\ncontinue to work offline. ",
    "The instruction-only procedure remains local; no executable support files are bundled so existing installations\n"
    "continue to work offline. ",
)
SHARED_PROCEDURE = "This is one shared procedure, not an additional capability."
HOSTED_PROCEDURE = ("This compatibility guide documents the hosted-agent procedure, not an additional capability; "
                    "older copies may use retired preview names.")
IMPORT_COPIES = {
    "react-import-notes": {
        "skills:react-ui-patterns": "99cb65bb02c2c95fb9f1aaa887d9f26bf7ff41ac8dfa5afda9e0bd5c334ea2b1",
        "skills:code-showcase-react-ui-patterns": "00d09c5061534934eeee59a10327c4b6c5b77dd325bc158e0844aabbfe471f39",
    },
    "testing-import-fixes": {
        "skills:code-showcase-testing-patterns": "47a7b681cf0fa3248cbc80d7bdb68dee349cd607491f8c8962cd821f341b13ce",
        "skills:testing-patterns": "8f9f47fba3a6c160d5d869df0bfec17ade359b054af121ea1100f7588387aafe",
    },
}
IMPORT_FIELDS = {"source", "source_repo", "source_type", "date_added", "license", "license_source"}


def normalized_header(source):
    match = FRONTMATTER.match(source)
    if not match:
        return None
    try:
        header = yaml.safe_load(match.group(1))
    except yaml.YAMLError:
        return None
    if not isinstance(header, dict) or not all(isinstance(key, str) for key in header):
        return None
    header = {k: v for k, v in header.items() if k not in ("name", "description")}
    nested = header.get("metadata")
    # The two importers put these same package fields at different YAML levels.
    if isinstance(nested, dict) and set(nested) <= {"author", "dependencies", "tags", "version"}:
        if any(key in header and header[key] != value for key, value in nested.items()):
            return None
        del header["metadata"]
        header.update(nested)
    elif isinstance(nested, dict) and set(nested) == {"aas-source", "aas-date-added", "aas-risk"}:
        fields = {"source": nested["aas-source"], "date_added": nested["aas-date-added"], "risk": nested["aas-risk"]}
        if any(key in header and header[key] != value for key, value in fields.items()):
            return None
        del header["metadata"]
        header.update(fields)
    return source[match.end():].strip(), header


def identity_notice(body):
    """Remove an exact catalogue identity notice while retaining all business instructions."""
    paragraphs = body.split("\n\n")
    occurrences = []
    for index, paragraph in enumerate(paragraphs):
        alias = ALIAS.match(paragraph)
        prefix = alias.group() if alias else PRIMARY
        if not paragraph.startswith(prefix):
            continue
        endings = (SHARED_PROCEDURE, HOSTED_PROCEDURE) if alias else (SHARED_PROCEDURE,)
        suffix = paragraph[len(prefix):]
        if suffix in {start + end + NOTICE_END for start in NOTICE_PROCEDURES for end in endings}:
            occurrences.append((index, f"skills:{alias.group(1)}" if alias else None))
    if len(occurrences) != 1:
        return body, None, None
    index, alias_target = occurrences[0]
    notice = paragraphs.pop(index)
    return "\n\n".join(paragraphs), alias_target, notice


def first_entries():
    entries = {}
    for row in json.loads((ROOT / "skills.json").read_text(encoding="utf-8")):
        if row.get("aliases"):
            entries.setdefault("skills:" + row["aliases"][0], row)
    return entries


def attachment_tree(root, main):
    def checked(file):
        status = file.lstat()
        if (file.is_symlink() or getattr(status, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT or
                not file.resolve(strict=True).is_relative_to(root)):
            raise ValueError("Attachment path is redirected")
        return status

    result = {}
    for folder, directories, files in os.walk(root, followlinks=False):
        local = Path(folder)
        for name in directories:
            checked(local / name)
        for name in files:
            path = local / name
            if path == main:
                continue
            if not stat.S_ISREG(checked(path).st_mode):
                raise ValueError("Unexpected attachment type")
            result[path.relative_to(root).as_posix()] = digest(path)
    return result


def covers_attachments(candidate, retained):
    """Check every old attachment address against the retained tree."""
    paths = retained["attachments"]
    if os.name == "nt":
        by_case = {path.casefold(): version for path, version in paths.items()}
        if len(by_case) != len(paths):
            return False
        return all(by_case.get(path.casefold()) == version and (retained["root"] / path).is_file()
                   for path, version in candidate["attachments"].items())
    return all(paths.get(path) == version for path, version in candidate["attachments"].items())


def compatible_metadata(candidate, retained):
    old, keep = candidate["header"], retained["header"]
    if old == keep:
        return True
    if (candidate["alias_target"] != retained["key"] or not retained["notice"] or retained["alias_target"] is not None):
        return False
    if "license" in old and old["license"] != keep.get("license"):
        return False
    return ({key: value for key, value in old.items() if key not in IMPORT_FIELDS} ==
            {key: value for key, value in keep.items() if key not in IMPORT_FIELDS})


def copy_groups(file):
    """Load explicit, disjoint copy-edit pairs for the current catalogue review."""
    result = {}
    if file:
        for pair in json.loads(file.read_text(encoding="utf-8")):
            key, keep, mode = (pair[field] for field in ("key", "replacement", "mode"))
            if (key in result or keep in result or key == keep or mode not in ("usd-label", "scope-label", "table-design-note", *IMPORT_COPIES) or
                    not all(re.fullmatch(r"skills:[a-z0-9_.-]+", name) for name in (key, keep))):
                raise ValueError("Invalid or overlapping copy-edit pair")
            if mode in IMPORT_COPIES and (key, keep) != tuple(IMPORT_COPIES[mode]):
                raise ValueError("Reviewed import changes only apply to their two frozen sources")
            result[key] = result[keep] = (key, keep, mode)
    return result


def normalize_copy(body, key, mode):
    if mode == "usd-label":
        return re.sub(r"\bUSD (?=[0-9])", "$", body)
    if mode == "scope-label":
        title = key.split(":", 1)[1].replace("-", " ")
        original = "- The task is unrelated to " + title
        if body.splitlines().count(original) == 1:
            return "\n".join("- The task is unrelated to this Skill" if part == original else part for part in body.split("\n"))
    if mode == "table-design-note":
        availability = " Self-hosted and on Tiger Cloud."
        return "\n".join(line.rstrip().removesuffix(availability) if line.startswith("- **`timescaledb`**:") else line.rstrip()
                         for line in body.splitlines() if line.strip())
    if mode in IMPORT_COPIES:
        start = "## Core Principles\n" if mode == "react-import-notes" else "## Testing Philosophy\n"
        community = key in ("skills:react-ui-patterns", "skills:testing-patterns")
        end = "\n\n## When to Use\n" if community else "\n\n## Limitations\n"
        body = body[body.index(start):body.rindex(end)]
        if mode == "testing-import-fixes":
            body = re.sub(r"(?m)^( +)it\(('[^'\n]+'), (?:async )?\(\) => \{\}\);$", r"\1it.todo(\2);", body)
            body = body.replace("import { fireEvent, screen } from '@testing-library/react-native';",
                                "import { fireEvent, screen, waitFor } from '@testing-library/react-native';")
            body = body.replace("// async-appearance-example: await the element, not the Promise\n", "")
        return body
    return body


def choose_pairs(entries, inventory, approved, copies=None):
    copies = copies or {}
    public = PUBLIC.resolve(strict=True)
    by_body = defaultdict(list)
    for key in approved:
        item = inventory.get(key)
        expected = entries.get(key)
        if not item or not expected or item["origin"] != "skill":
            continue
        root = (ROOT / Path(expected["sourceRoot"]).expanduser()).resolve(strict=True)
        main = (ROOT / Path(expected["file"]).expanduser()).resolve(strict=True)
        if not main.is_relative_to(root) or not root.is_relative_to(public) or main != Path(item["path"]).resolve(strict=True):
            continue
        text = main.read_bytes()
        document_hash = sha256(text).hexdigest()
        if document_hash != item.get("contentFingerprint"):
            raise ValueError(f"Skill changed since the catalogue capture: {key}")
        try:
            normalized = normalized_header(text.decode("utf-8-sig").replace("\r\n", "\n"))
        except UnicodeError:
            continue
        if normalized and normalized[0]:
            body, header = normalized
            body, alias_target, notice = identity_notice(body)
            old, keep, mode = copies.get(key, ("", "", ""))
            if mode in IMPORT_COPIES:
                if IMPORT_COPIES[mode].get(key) != document_hash:
                    continue
                header = {k: v for k, v in header.items() if k not in IMPORT_FIELDS}
            if mode:
                body = normalize_copy(body, key, mode)
            body_hash = sha256(body.encode("utf-8")).hexdigest()
            by_body[(body_hash, old, keep, mode)].append((key, root, main, header, expected.get("routes", {}), document_hash, alias_target, notice))

    decisions = []
    for (body_hash, copy_old, copy_keep, mode), members in sorted(by_body.items()):
        if len(members) < 2:
            continue
        candidates = []
        for key, root, main, header, routes, document_hash, alias_target, notice in members:
            try:
                tree = attachment_tree(root, main)
            except (OSError, ValueError):
                continue
            candidates.append({"key": key, "header": header, "routes": routes, "root": root, "attachments": tree,
                               "document": main.relative_to(root).as_posix(), "doc_sha256": document_hash,
                               "alias_target": alias_target, "notice": notice})
        candidates.sort(key=lambda row: (row["key"] == copy_old, row["alias_target"] is not None,
                                         -len(row["attachments"]), len(row["key"]), row["key"]))
        keepers = []
        for item in candidates:
            matches = [keep for keep in keepers if all(item[k] == keep[k] for k in ("routes", "document")) and
                       compatible_metadata(item, keep) and
                       (not mode or item["key"] == copy_old and keep["key"] == copy_keep) and
                       (item["notice"] is None and keep["notice"] is None or
                        item["alias_target"] == keep["key"] and keep["notice"] is not None and keep["alias_target"] is None) and
                       covers_attachments(item, keep)]
            if not matches:
                keepers.append(item)
                continue
            keep = matches[0]
            key = item["key"]
            if inventory[key]["declaration"] != inventory[keep["key"]]["declaration"]:
                keepers.append(item)
                continue
            if mode == "testing-import-fixes":
                reason = "reproduced_defective_test_examples"
            elif mode:
                reason = "same_procedure_verified_copy_edit"
            elif item["alias_target"]:
                reason = "declared_alias_with_identical_procedure"
            elif item["attachments"] == keep["attachments"]:
                reason = "identical_skill_body_and_attachments"
            else:
                reason = "retained_skill_covers_all_attachments"
            decisions.append({"key": key, "toolVersion": inventory[key]["version"], "replacement": keep["key"],
                              "replacementVersion": inventory[keep["key"]]["version"], "assessment": "same-skill-2026-12-01",
                              "reason": reason, "searchAlias": True, "body_sha256": body_hash,
                              "attachments": item["attachments"], "doc_sha256": item["doc_sha256"],
                              "replacement_doc_sha256": keep["doc_sha256"],
                              "notice": item["notice"], "replacement_notice": keep["notice"], "copy_mode": mode})
    return sorted(decisions, key=lambda row: row["key"]), sum(len(rows) > 1 for rows in by_body.values())


def active_data(catalogue, evidence):
    snapshot = json.loads(catalogue.read_text(encoding="utf-8"))
    inventory = read_inventory(snapshot, set(), implementation_hash())
    with closing(connect(evidence)) as db:
        approved = {row["tool_key"]: row["tool_version"] for row in db.execute("""
            SELECT tool_key, tool_version FROM full_targets WHERE origin='skill'
        """)}
    current = {key: version for key, version in approved.items() if inventory.get(key, {}).get("version") == version}
    return snapshot, inventory, current


def retired_entry(row):
    return {k: row[k] for k in ("key", "replacement", "toolVersion", "assessment", "reason", "searchAlias")}


def run(mode, catalogue, evidence, output, copy_edits=None):
    snapshot, inventory, approved = active_data(catalogue, evidence)
    copies = copy_groups(copy_edits)
    if any(entry[2] == "testing-import-fixes" for entry in copies.values()):
        trials = json.loads((output / "testing-copy-evidence.json").read_text(encoding="utf-8"))
        names = IMPORT_COPIES["testing-import-fixes"]
        if len(trials) != 4 or {(f"skills:{row['name']}", row["round"]) for row in trials} != {(key, n) for key in names for n in (1, 2)}:
            raise ValueError("The testing copy needs both candidates in two independent runtime trials")
        for row in trials:
            keep = row["name"] == "testing-patterns"
            if (row["source_sha256"] != names["skills:" + row["name"]] or row["async_typecheck"] is not keep or
                    row["empty_template_passes"] != (0 if keep else 4) or row["template_todos"] != (4 if keep else 0)):
                raise ValueError("The sample results do not prove the recorded testing fixes")
    pairs, groups = choose_pairs(first_entries(), inventory, approved, copies)
    manifest = ROOT / MANIFEST
    with catalogue_lock(ROOT):
        original = json.loads(manifest.read_text(encoding="utf-8"))
        old = {r["key"]: r for r in original["tools"]}
        eligible = selected([{"tool_key": r["key"], "tool_version": r["toolVersion"], "upper_score": None} for r in pairs],
                            inventory, snapshot["hardToolPrerequisites"], old)
        eligible_pairs = [r for r in pairs if eligible[r["key"]]["state"] == "ready"]
        after = {"version": original["version"], "tools": sorted(original["tools"] + [retired_entry(r) for r in eligible_pairs],
                                                                 key=lambda row: row["key"])}
        result = {"sourceManifest": digest(manifest), "bodyGroups": groups, "activeBefore": len(inventory), "pairs": eligible_pairs}
        if mode == "prepare":
            write_atomic(output / "skill-pairs.json", result)
            write_atomic(output / "retirements-preview.json", after)
        else:
            if result != json.loads((output / "skill-pairs.json").read_text(encoding="utf-8")):
                raise ValueError("Catalogue or Skill files changed since the verified comparison")
            tests = json.loads((output / "skill-runtime.json").read_text(encoding="utf-8"))
            wanted = {(p["key"], p["replacement"]) for p in eligible_pairs}
            verified = {(trial["old"], trial["replacement"]) for trial in tests["pairs"] if trial["rounds"] == 2}
            if (wanted != verified or tests["manifest_sha256"] != digest(output / "retirements-preview.json") or
                    after != json.loads((output / "retirements-preview.json").read_text(encoding="utf-8"))):
                raise ValueError("Twin documents need a verified pair of runtime comparisons")
            if host_active(REPO):
                raise RuntimeError("The project desktop host is running")
            write_atomic(manifest, after)
            export_csv(output / "retired-skills.csv", [retired_entry(row) | {"attachment_count": len(row["attachments"]),
                       "body_sha256": row["body_sha256"]} for row in eligible_pairs],
                       ["key", "replacement", "reason", "attachment_count", "body_sha256", "toolVersion"])
    print(json_text({"bodyGroups": groups, "eligible": len(eligible_pairs), "activeBefore": len(inventory),
                     "retired": len(eligible_pairs) if mode == "apply" else 0}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("prepare", "apply"))
    for field in ("catalogue", "evidence", "output"):
        parser.add_argument(field, type=Path)
    parser.add_argument("--copy-edits", type=Path)
    args = parser.parse_args()
    run(args.mode, *(getattr(args, field).resolve(strict=True) for field in ("catalogue", "evidence", "output")), args.copy_edits)

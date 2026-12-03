"""Schedule public Skills with outstanding artifact acceptance work."""
import argparse
from collections import Counter
import csv
import json
from pathlib import Path
import re

from core import ROOT
from quality_full import PERSONAL_PATH, PRIVATE_KEYS, RISK
from quality_scores import json_text, load_lines


OPEN_REASONS = {
    "open_artifact_oracle", "requires_open-ended-artifact", "requires_dependency-open-ended-artifact",
    "requires_independent_artifact_rubric", "fixture_rejected_by_review",
}
SEMANTIC_REASONS = {"open_artifact_oracle", "review_disagreement", "review_evidence_incomplete", "review_pending"}
NEW_SAMPLE_REASONS = OPEN_REASONS - {"open_artifact_oracle"}
REGULATED = re.compile(r"\b(?:investment[- ]advice|investors?|portfolio[- ]allocation|trading|tax[- ](?:advice|planning)|clinical|mental[- ]health|"
                       r"medical|drug[- ]dosage|diagnosis|pediatric|medicines?|therapy|suicide|weaponry)\b", re.I)
SEMANTIC_EXCLUSIONS = re.compile(r"\b(?:legal advice|lawyer|attorney|advogad\w*|consulta jur[ií]dica|investment|speculative|"
                                 r"patient|medical|treatment|diagnosis|drug|clinical|tax filing|safety critical|financial advice)\b", re.I)


def safe(text):
    return not any(pattern.search(text) for pattern in (PRIVATE_KEYS, PERSONAL_PATH, RISK, REGULATED))


def prepare(root, output, count, pool):
    with (root / "coverage.csv").open(encoding="utf-8-sig", newline="") as data:
        coverage = {int(row["seq"]): row for row in csv.DictReader(data)}
    cards = {r["i"]: r for r in load_lines(root / "cards.ndjson")}
    originals = {r["i"]: r for r in load_lines(root / "plans.ndjson")}
    artifacts = {r["i"]: r for r in load_lines(root / "skill-artifacts.ndjson")}
    reviews = {r["i"]: r["valid"] for r in load_lines(root / "fixture-audits.ndjson")}
    catalogue = json.loads((ROOT / "quality-retired-tools.json").read_text(encoding="utf-8"))
    retired = {r["key"] for r in catalogue["tools"]}
    refused = {i for row in json.loads((root / "confirmed-rejections.json").read_text(encoding="utf-8")) for i in row["ids"]}
    assigned = root / "grounded-designs.ndjson"
    attempted = {r["i"] for r in load_lines(assigned)} if assigned.is_file() else set()
    queued = {}
    reasons = Counter()
    eligible_reasons = {"semantic": SEMANTIC_REASONS, "new-samples": NEW_SAMPLE_REASONS}.get(pool, OPEN_REASONS)
    for i, card in cards.items():
        row = coverage[i]
        reason = row["reason"]
        if (row["task_results"] != "0" or row["tool_key"] in retired or i in refused or
                (pool in ("legacy", "fresh") and i in attempted) or reason not in eligible_reasons):
            continue
        if (pool == "legacy" and reason != "open_artifact_oracle") or (pool == "fresh" and reason == "open_artifact_oracle"):
            continue
        if not row["tool_key"].startswith("skills:") or not safe(json_text(card)):
            reasons["source_scope"] += 1
            continue
        item = {"i": i, "tool": row["tool_key"], "name": card["name"], "reason": reason}
        if pool == "new-samples":
            if i in artifacts or SEMANTIC_EXCLUSIONS.search(json_text(card)):
                continue
            item["new_sample"] = True
        if reason in SEMANTIC_REASONS:
            task = originals.get(i, {}).get("request")
            if not task or len(task) > 2200 or not reviews.get(i) or i not in artifacts or not safe(task):
                reasons["original_task_scope"] += 1
                continue
            if pool == "semantic" and SEMANTIC_EXCLUSIONS.search(json_text(card) + "\n" + task):
                reasons["regulated_case"] += 1
                continue
            item["fixed_task"] = task
        queued[i] = item

    with (root / "guides.ndjson").open(encoding="utf-8") as stream:
        for line in stream:
            guide = json.loads(line)
            if (guide["i"] in queued and len(guide["body"].encode()) <= 40_000 and safe(guide["body"]) and
                    (pool != "new-samples" or not SEMANTIC_EXCLUSIONS.search(guide["body"]))):
                queued[guide["i"]]["guide_sha256"] = guide["guide_sha256"]
    entries = [row for row in queued.values() if row.get("guide_sha256")]
    entries.sort(key=lambda row: (row["fixed_task"] if "fixed_task" in row else "", row["i"]))
    if pool == "new-samples":
        # Rotate across topic prefixes to cover more of the inventory in each tranche.
        rank = Counter()
        for row in entries:
            prefix = row["name"].split("-", 1)[0]
            row["selection_round"] = rank[prefix]
            rank[prefix] += 1
        entries.sort(key=lambda row: (row["selection_round"], row["i"]))
        for row in entries:
            del row["selection_round"]
    chosen = entries[:count]
    with output.open("x", encoding="utf-8") as stream:
        stream.writelines(json_text(row) + "\n" for row in chosen)
    print(json_text({"pool": pool, "available": len(entries), "scheduled": len(chosen), "skipped": dict(reasons),
                     "intake_reasons": dict(Counter(row["reason"] for row in chosen))}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("audit", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--pool", choices=("legacy", "fresh", "semantic", "new-samples"), required=True)
    parser.add_argument("--count", type=int, default=120)
    args = parser.parse_args()
    if args.count < 1:
        parser.error("count must be positive")
    prepare(args.audit.resolve(strict=True), args.output.resolve(), args.count, args.pool)

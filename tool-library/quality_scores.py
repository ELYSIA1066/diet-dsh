"""Build a versioned tool scorecard from local fixtures and settled Luna task evidence."""
import argparse
from collections import Counter, defaultdict
from contextlib import closing
import csv
from datetime import datetime, timezone
from hashlib import sha256
import json
from math import isfinite
from pathlib import Path
import sqlite3
from statistics import mean
from uuid import uuid4


RUBRIC = "verified-tool-quality-v1"
DIRECT_BUDGET = {"calls": 5, "replyKB": 16, "elapsedMs": 60_000}
THRESHOLD = 60
SCHEMA = """
CREATE TABLE IF NOT EXISTS quality_assessments (
    assessment_id TEXT PRIMARY KEY NOT NULL, created_utc TEXT NOT NULL,
    inventory_run_id TEXT NOT NULL REFERENCES runs(run_id),
    rubric TEXT NOT NULL, sources_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS quality_observations (
    assessment_id TEXT NOT NULL REFERENCES quality_assessments(assessment_id),
    inventory_run_id TEXT NOT NULL, tool_key TEXT NOT NULL, tool_version TEXT NOT NULL,
    source TEXT NOT NULL, scenario TEXT NOT NULL, arm TEXT NOT NULL,
    facts_json TEXT NOT NULL CHECK(json_valid(facts_json)),
    PRIMARY KEY(assessment_id,tool_key,source,scenario,arm),
    FOREIGN KEY(inventory_run_id,tool_key,tool_version) REFERENCES inventory(run_id,tool_key,tool_version)
);
CREATE TABLE IF NOT EXISTS quality_totals (
    assessment_id TEXT NOT NULL REFERENCES quality_assessments(assessment_id),
    inventory_run_id TEXT NOT NULL, tool_key TEXT NOT NULL, tool_version TEXT NOT NULL,
    lower_score REAL NOT NULL, upper_score REAL NOT NULL, coverage REAL NOT NULL,
    final_score REAL, dimensions_json TEXT NOT NULL CHECK(json_valid(dimensions_json)),
    task_cases INTEGER NOT NULL, paired_cases INTEGER NOT NULL, attributable_failures INTEGER NOT NULL,
    removal_status TEXT NOT NULL,
    PRIMARY KEY(assessment_id,tool_key),
    FOREIGN KEY(inventory_run_id,tool_key,tool_version) REFERENCES inventory(run_id,tool_key,tool_version)
);
CREATE TABLE IF NOT EXISTS quality_removal_events (
    assessment_id TEXT NOT NULL, tool_key TEXT NOT NULL, tool_version TEXT NOT NULL,
    removed_utc TEXT NOT NULL, result_json TEXT NOT NULL,
    PRIMARY KEY(assessment_id,tool_key),
    FOREIGN KEY(assessment_id,tool_key) REFERENCES quality_totals(assessment_id,tool_key)
);
CREATE VIEW IF NOT EXISTS quality_score_current AS
SELECT t.*,i.origin,i.name,i.entry_status,c.documentation_score,c.skill_load_complete,c.skill_load_pages
FROM quality_totals t
JOIN inventory i ON i.run_id=t.inventory_run_id AND i.tool_key=t.tool_key AND i.tool_version=t.tool_version
JOIN current_tool_quality c ON c.run_id=i.run_id AND c.tool_key=i.tool_key AND c.tool_version=i.tool_version
WHERE t.assessment_id=(SELECT assessment_id FROM quality_assessments ORDER BY created_utc DESC,rowid DESC LIMIT 1);
"""


def connect(path, readonly=True):
    uri = path.resolve(strict=readonly).as_uri()
    db = sqlite3.connect(uri + ("?mode=ro" if readonly else ""), uri=True)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    return db


def json_text(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def load_lines(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]


def now():
    return datetime.now(timezone.utc).isoformat()


def term(values, weight, minimum):
    """Credit a share of a dimension for each distinct required observation."""
    values = [float(value) for value in values if value is not None]
    if any(not isfinite(value) or not 0 <= value <= 1 for value in values):
        raise ValueError("Score observation is outside its defined range")
    verified = weight * min(1, len(values) / minimum)
    return {"points": verified * mean(values) if verified else None,
            "verified_weight": verified, "weight": weight, "samples": len(values)}


def efficiency(row, name):
    if row.get("correct") is None:
        return None
    if not row["correct"]:
        return 0
    used = row.get(name)
    if used is None:
        return None
    limit = row["budget"][name]
    if not isfinite(used) or used < 0 or not isfinite(limit) or limit <= 0:
        raise ValueError("Invalid measurement or case budget")
    return min(1, limit / used) if used else 1


def score(tool, evidence):
    tasks = {}
    paired = defaultdict(dict)
    boundaries = {}
    runs_by_case = defaultdict(dict)
    failures = set()
    for source, row in evidence:
        case = row["case"]
        if "boundary" in row:
            boundaries[case] = row["boundary"]
        if source == "luna":
            if not row["verified"] or (row["arm"] == "enabled" and not row["attempted"]):
                continue
            paired[case][row["arm"]] = row
            if row["arm"] != "enabled":
                continue
        if row.get("correct") is None:
            continue
        tasks[case] = row
        if row.get("operated") is not None:
            runs_by_case[case][row.get("independent", source)] = row["operated"]
        if row.get("attributedFailure") and row["correct"] is False:
            failures.add(row["independent"])
    trials = list(tasks.values())
    repeats = [all(runs.values()) for runs in runs_by_case.values() if len(runs) >= 2]
    # Independent fixtures also test repeat operation when an identical fixture was exercised only once.
    if not repeats and len(trials) >= 2:
        operating = [row["operated"] for row in trials if row.get("operated") is not None]
        if len(operating) >= 2:
            repeats = [mean(operating)]
    gains = []
    for arms in paired.values():
        if "enabled" in arms and "disabled" in arms:
            gains.append((0.5 if arms["disabled"]["correct"] else 1) if arms["enabled"]["correct"] else 0)
    documentation = tool["documentation_score"]
    dimensions = {
        "correctness": term([row.get("correct") for row in trials], 50, 2),
        "repeat_operation": term(repeats, 7.5, 1),
        "boundary_handling": term(list(boundaries.values()), 7.5, 1),
        "return_locator": term([row.get("locator") for row in trials], 5, 2),
        "return_readback": term([row.get("readback") for row in trials], 5, 2),
        "call_efficiency": term([efficiency(row, "calls") for row in trials], 4, 2),
        "return_efficiency": term([efficiency(row, "replyKB") for row in trials], 4, 2),
        "time_efficiency": term([efficiency(row, "elapsedMs") for row in trials], 2, 2),
        "paired_utility": term(gains, 10, 2),
        "documentation": term([documentation / 3] if documentation is not None else [], 5, 1),
    }
    lower = sum(row["points"] or 0 for row in dimensions.values())
    coverage = sum(row["verified_weight"] for row in dimensions.values())
    upper = min(100, lower + 100 - coverage)
    if tool["origin"] == "native_loaded":
        removal = "native_protected"
    elif upper >= THRESHOLD:
        removal = "retained" if coverage == 100 else "pending_evidence"
    else:
        removal = "eligible" if len(failures) >= 2 else "pending_reproduction"
    return {"lower": lower, "upper": upper, "coverage": coverage, "final": lower if coverage == 100 else None,
            "dimensions": dimensions, "task_cases": len(trials), "paired_cases": len(gains),
            "failures": len(failures), "removal": removal}


def stored_observation(record, suite):
    case = record["case_id"]
    facts = json.loads(record["evidence_json"])
    row = {"case": case, "arm": "local", "source_run": record["run_id"],
           "suite": suite, "function_status": record["function_status"], "previous_task_ok": record["task_ok"]}
    if case == "skill.load-document":
        return row | {"entry_complete": record["task_ok"] == 1, "pages": record["calls"],
                      "replyKB": record["reply_kb"], "elapsedMs": record["elapsed_ms"]}
    if case == "reject-unknown-field":
        return row | {"boundary": record["function_status"] == "passed"}
    if case == "delivery-disabled" or record["function_status"] != "passed" or record["task_ok"] is None:
        return row
    readback = facts.get("readback")
    inline = not facts.get("spill")
    reply_kb = record["reply_kb"]
    if readback and reply_kb is not None:
        reply_kb += readback["replyKB"]
    correct = record["task_ok"] == 1 or (not inline and bool(readback))
    return row | {"correct": correct, "operated": True,
                  "locator": correct if inline else True, "readback": correct if inline else bool(readback and readback["complete"]),
                  "calls": record["calls"], "replyKB": reply_kb, "elapsedMs": record["elapsed_ms"] if inline else None,
                  "budget": DIRECT_BUDGET, "independent": suite + ":" + record["run_id"]}


def load_local(db, path, tools, evidence):
    if not path:
        return
    with closing(connect(path)) as fresh:
        run_id = fresh.execute("SELECT run_id FROM runs ORDER BY created_utc DESC LIMIT 1").fetchone()[0]
        identities = dict(fresh.execute("SELECT tool_key,tool_version FROM inventory WHERE run_id=?", (run_id,)))
        if identities != {key: tool["tool_version"] for key, tool in tools.items()}:
            raise ValueError("Fresh inventory and scored tool versions differ")
        for row in fresh.execute("SELECT * FROM evaluations WHERE run_id=? ORDER BY case_id", (run_id,)):
            evidence[row["tool_key"]].append(("local-stdio", stored_observation(row, "fresh")))
        # Preserve the referenced results even when the generated report is moved away from the runner.
        db.execute("ATTACH DATABASE ? AS fresh_quality", (path.resolve(strict=True).as_uri() + "?mode=ro",))
        for table in ("runs", "inventory", "servers", "suppressed_skill_aliases", "evaluations", "comparisons"):
            db.execute(f"INSERT INTO {table} SELECT * FROM fresh_quality.{table} WHERE run_id=?", (run_id,))


def gather_paid(root, regrade):
    if root is None:
        return [], [], {}
    summary = json.loads((root / "summary.json").read_text(encoding="utf-8"))
    if summary["mode"] != "paid":
        raise ValueError("Real execution scores require a paid, settled runner receipt")
    original = load_lines(root / "pairs.ndjson")
    arms = load_lines(regrade) if regrade else original
    fields = ("tool", "case", "arm", "independent", "verified", "attempted", "requests", "artifactHash")
    if [[row.get(key) for key in fields] for row in arms] != [[row.get(key) for key in fields] for row in original]:
        raise ValueError("Regraded artifacts do not match the original paid task records")
    pairs = {(row["case"], row["arm"]): row for row in arms}
    if len(pairs) != len(arms):
        raise ValueError("The paid runner produced duplicate task arms")
    wires = []
    for path in sorted(root.glob("*/wire.ndjson")):
        events = load_lines(path)
        dispatches = {row["request"]: row for row in events if row["kind"] == "dispatched"}
        finished = {row["request"]: row for row in events if row["kind"] == "finished"}
        if any(finished[num]["sent"] is not True for num in dispatches.keys() & finished.keys()):
            raise ValueError("Paid ledger contains inconsistent dispatch records")
        for num in sorted(dispatches.keys() | finished.keys()):
            row = finished.get(num) or dispatches[num]
            arm = pairs.get((row["case"], row["group"]))
            wires.append(row | {"tool": arm["tool"] if arm else None})
    spend = sum(row.get("costUSD") or 0 for row in wires)
    budget = summary["budget"]
    if abs(spend - budget["settledCostUSD"]) > 1e-8 or sum(row["sent"] for row in wires) != budget["requests"]:
        raise ValueError("Paid request ledger and budget do not settle to the same totals")
    by_arm = defaultdict(list)
    for row in wires:
        by_arm[row["case"], row["group"]].append(row)
    if budget["requests"] > 450 or spend + budget["heldUSD"] > 20 or any(len(v) > 6 for v in by_arm.values()):
        raise ValueError("Paid generation exceeded its request or money limit")
    for arm in arms:
        trail = by_arm[arm["case"], arm["arm"]]
        if arm["verified"] and (len(trail) != arm["requests"] or not trail or any(
            row.get("actualModel") != summary.get("verifiedModel") or row.get("costUSD") is None or
            row.get("reasoningEffort") != "medium" or row.get("outputLimit") != 4096 for row in trail
        )):
            raise ValueError("A verified task arm lacks matching terminal usage")
    return arms, wires, summary


def export_csv(path, rows, fields):
    with path.open("w", encoding="utf-8-sig", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)


def export(output, db, arms, wires, paid):
    rows = [dict(row) for row in db.execute("SELECT * FROM quality_score_current ORDER BY tool_key")]
    dimension_names = list(json.loads(rows[0]["dimensions_json"]))
    table = [row | {metric: detail["points"] for metric, detail in json.loads(row["dimensions_json"]).items()} for row in rows]
    export_csv(output / "tool-scores.csv", table, ["tool_key", "tool_version", "origin", "name",
        "final_score", "lower_score", "upper_score", "coverage", *dimension_names, "task_cases", "paired_cases",
        "skill_load_complete", "skill_load_pages", "entry_status", "removal_status", "attributable_failures"])
    def tool_interrupts(row):
        pending = set()
        failures = retries = 0
        for call in row["trace"]:
            name = call["name"]
            if name in pending:
                retries += 1
                pending.remove(name)
            if not call["ok"]:
                pending.add(name)
                failures += 1
        return row | {"tool_errors": failures, "tool_retries": retries}

    export_csv(output / "luna-pairs.csv", [tool_interrupts(row) for row in arms],
        ["tool", "case", "arm", "verified", "attempted", "correct", "locator", "readback", "issue", "calls",
         "tool_errors", "tool_retries", "replyKB", "elapsedMs", "requests", "model", "artifactHash"])
    export_csv(output / "luna-requests.csv", [row | (row.get("units") or {}) for row in wires],
        ["tool", "case", "group", "request", "status", "sent", "actualModel", "reasoningEffort", "outputLimit",
         "requestKB", "durationMs", "input", "ordinary", "read", "write30m", "write12h", "output", "reasoning",
         "costUSD", "reserveUSD", "errorType", "blocked", "terminal"])
    counts = Counter(row["origin"] for row in rows)
    statuses = Counter(row["removal_status"] for row in rows)
    completed = Counter(row["origin"] for row in rows if row["final_score"] is not None)
    task_evidence = Counter(row["origin"] for row in rows if row["task_cases"])
    budget = paid.get("budget", {})
    phase = [f"| {origin} | {counts[origin]:,} | {task_evidence[origin]:,} | {completed[origin]:,} |"
             for origin in ("skill", "mcp", "native_loaded")]
    verified = [row for row in arms if row["verified"] and (row["arm"] == "disabled" or row["attempted"])]
    pairs = defaultdict(dict)
    for row in verified:
        pairs[(row["tool"], row["case"])][row["arm"]] = row["correct"]
    comparisons = Counter((v["enabled"], v["disabled"]) for v in pairs.values() if len(v) == 2)
    included = {key for key, values in pairs.items() if len(values) == 2}
    group_costs = defaultdict(Counter)
    for row in wires:
        if not row["sent"] or (row["tool"], row["case"]) not in included:
            continue
        group = group_costs[row["group"]]
        group.update(row["units"] or {})
        group["requests"] += 1
        group["costUSD"] += row["costUSD"]
    dollars = "$"
    cost_table = [f"| {name} | {g['requests']:,} | {g['input']:,} | {g['read']:,} | {g['write30m']:,} | "
                  f"{g['output']:,} | {dollars}{g['costUSD']:.6f} |"
                  for arm, name in (("enabled", "启用"), ("disabled", "禁用")) for g in [group_costs[arm]]]
    report = [
        "# 工具质量评分",
        "",
        f"当前目录共 **{len(rows):,} 条**。单一总分要求全部指标具备证据，其余记录显示上下界。",
        "",
        "| 工具类型 | 总数 | 有任务结果证据 | 有正式总分 |",
        "|---|---:|---:|---:|",
        *phase,
        "",
        "产物正确性 50 分，可靠性 15 分，返回可用性、开销和启用收益各 10 分，文档 5 分。",
        "本机结果按独立用例记账。Skill 文档读取为入口证据，原生试验复用实际文本读取和搜索渲染。",
        "",
        f"Luna 配对共记录 {len(arms):,} 条会话，完成 **{sum(comparisons.values())} 组**可核对的配对。",
        f"两边通过 {comparisons[True, True]} 组，仅启用通过 {comparisons[True, False]} 组，"
        f"仅禁用通过 {comparisons[False, True]} 组，两边失败 {comparisons[False, False]} 组。",
        f"已发生成请求 **{sum(row['sent'] for row in wires):,} 条**，已结算 **{dollars}{budget.get('settledCostUSD', 0):.6f}**，"
        f"待结算预留 **{dollars}{budget.get('heldUSD', 0):.6f}**。",
        "",
        "下表仅汇总两边都可核对的配对任务。",
        "",
        "| 组别 | 请求 | 输入 token | 缓存读 | 缓存写 | 输出 token | 费用 |",
        "|---|---:|---:|---:|---:|---:|---:|",
        *cost_table,
        "",
        f"有 {sum(not row['verified'] for row in arms)} 条会话的交付过程未完整核验。逐请求账本仍列出其费用。",
        "",
        f"评分达到删除门槛的条目 **{statuses['eligible']} 条**，需要复现关键任务失败的条目 {statuses['pending_reproduction']} 条。",
        "删除结果与保留依据见同目录的 removal.json。评分数据可通过 SQLite 的 quality_score_current 查询。",
        "",
    ]
    (output / "report.md").write_text("\n".join(report), encoding="utf-8")
    return {"inventory": len(rows), "complete": dict(completed), "taskEvidence": dict(task_evidence),
            "verifiedPairs": sum(comparisons.values()), "statuses": dict(statuses), "budget": budget}


def assess(source, output, local_db, fixtures, paid_dir, regrade=None):
    output.mkdir(parents=True, exist_ok=False)
    dest = output / "tool-quality.sqlite"
    with closing(connect(source)) as baseline, closing(connect(dest, False)) as db:
        baseline.backup(db)
        db.executescript(SCHEMA)
        tools = {row["tool_key"]: row for row in db.execute("SELECT * FROM current_tool_quality ORDER BY tool_key")}
        if not tools:
            raise ValueError("The source has no current tool catalogue")
        inventory_run, = {row["run_id"] for row in tools.values()}
        evidence = defaultdict(list)
        for row in db.execute("""
            SELECT e.* FROM evaluations e JOIN current_tool_quality q
            ON e.run_id=q.execution_run_id AND e.tool_key=q.tool_key AND e.tool_version=q.tool_version
            ORDER BY e.tool_key,e.case_id
        """):
            evidence[row["tool_key"]].append(("historical", stored_observation(row, "historical")))
        arms, wires, paid = gather_paid(paid_dir, regrade)
        with db:
            load_local(db, local_db, tools, evidence)
            if fixtures:
                for row in load_lines(fixtures / "local-cases.ndjson"):
                    evidence[row["tool"]].append(("local-fixture", row))
            for row in arms:
                evidence[row["tool"]].append(("luna", row))
            unknown = evidence.keys() - tools.keys()
            if unknown:
                raise ValueError("Unknown tools in the scored evidence")
            assessment = uuid4().hex
            sources = {"historical": str(source), "local_db": str(local_db) if local_db else None,
                       "fixtures": str(fixtures) if fixtures else None, "paid": str(paid_dir) if paid_dir else None,
                       "regrade": str(regrade) if regrade else None}
            samples = [file for file in (fixtures / "local-cases.ndjson" if fixtures else None,
                paid_dir / "pairs.ndjson" if paid_dir else None, regrade) if file]
            sources["case_receipts"] = {str(file): sha256(file.read_bytes()).hexdigest() for file in samples}
            db.execute("INSERT INTO quality_assessments VALUES (?,?,?,?,?)",
                       (assessment, now(), inventory_run, RUBRIC, json_text(sources)))
            for key, tool in tools.items():
                identity = (assessment, inventory_run, key, tool["tool_version"])
                records = evidence[key]
                db.executemany("INSERT INTO quality_observations VALUES (?,?,?,?,?,?,?,?)",
                               [identity + (source_type, row["case"], row["arm"], json_text(row))
                                for source_type, row in records])
                result = score(tool, records)
                db.execute("INSERT INTO quality_totals VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                           identity + (result["lower"], result["upper"], result["coverage"], result["final"],
                           json_text(result["dimensions"]), result["task_cases"], result["paired_cases"],
                           result["failures"], result["removal"]))
        if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok" or db.execute("PRAGMA foreign_key_check").fetchone():
            raise ValueError("The scorecard failed SQLite integrity checks")
        result = export(output, db, arms, wires, paid)
    print(json_text(result), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--local-db", type=Path)
    parser.add_argument("--fixtures", type=Path)
    parser.add_argument("--paid", type=Path)
    parser.add_argument("--regrade", type=Path)
    args = parser.parse_args()
    assess(args.source.resolve(strict=True), args.output.resolve(),
           args.local_db and args.local_db.resolve(strict=True),
           args.fixtures and args.fixtures.resolve(strict=True), args.paid and args.paid.resolve(strict=True),
           args.regrade and args.regrade.resolve(strict=True))

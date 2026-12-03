"""Stage minimized review cards and import the Harness Luna's settled judgments."""
import argparse
from collections import Counter
from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import re
import sqlite3

from build_skills_manifest import parse_frontmatter


GRADE = {"unusable": 0, "vague": 1, "partial": 2, "clear": 3}
OUTPUTS = {"value", "artifact", "locator", "instructions", "state", "mixed", "unknown"}
MODEL = "gpt-6-luna"
SCORING_RULE = "documented-capability-v1"
REVIEW_SCHEMA = """
CREATE TABLE IF NOT EXISTS luna_reviews (
    run_id TEXT NOT NULL, tool_key TEXT NOT NULL, tool_version TEXT NOT NULL,
    scoring_rule TEXT NOT NULL, model TEXT NOT NULL,
    documentation_score INTEGER NOT NULL CHECK(documentation_score BETWEEN 0 AND 3),
    grade TEXT NOT NULL, declared_output TEXT NOT NULL, example_task TEXT,
    request_number INTEGER NOT NULL, batch_id TEXT NOT NULL, session_hash TEXT NOT NULL,
    card_json TEXT NOT NULL, evidence_source TEXT NOT NULL,
    PRIMARY KEY(run_id, tool_key, scoring_rule),
    FOREIGN KEY(run_id, tool_key, tool_version) REFERENCES inventory(run_id,tool_key,tool_version)
);
CREATE TABLE IF NOT EXISTS luna_review_requests (
    run_id TEXT NOT NULL REFERENCES runs(run_id), request_number INTEGER NOT NULL,
    batch_id TEXT NOT NULL, status INTEGER, model TEXT NOT NULL,
    request_kb REAL NOT NULL, input_tokens INTEGER NOT NULL, cached_tokens INTEGER NOT NULL,
    cache_write_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cost_usd REAL NOT NULL,
    PRIMARY KEY (run_id, request_number)
);
CREATE VIEW IF NOT EXISTS luna_tool_quality AS
SELECT i.run_id, i.tool_key, i.tool_version, i.origin, i.server, i.name, c.function_evidence,
       r.documentation_score, r.grade, r.declared_output, r.example_task, r.model, r.request_number
FROM inventory i JOIN tool_coverage c USING (run_id, tool_key, tool_version)
LEFT JOIN luna_reviews r
  ON r.run_id=i.run_id AND r.tool_key=i.tool_key AND r.tool_version=i.tool_version
  AND r.scoring_rule='documented-capability-v1';
"""


def compact(value, limit=320):
    text = " ".join(str(value or "").split())
    text = re.sub(r"(?i)(?:https?|file)://[^\s)\]>\"']+", "[link]", text)
    text = re.sub(r"(?i)(?:\b[a-z]:[\\/]|/Users/|/home/)[^\s)\]>\"']+", "[path]", text)
    text = re.sub(r"(?i)\b(?:sk-(?:proj-|svcacct-)?|gh[pousr]_|github_pat_|AIza)[A-Za-z0-9_-]{12,}", "[redacted]", text)
    text = re.sub(r'''(?ix)\b(api[-_\s]?key|access[-_\s]?token|password|secret)\s*[:=]\s*
                  ["']?[A-Za-z0-9_.:/+=-]{12,}''', r"\1=[redacted]", text)
    return text[:limit]


def load_lines(path):
    if not path.is_file():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]


def small_inputs(raw):
    contract = json.loads(raw)
    required = set(contract.get("required", []))
    ordered = sorted(contract.get("properties", {}).items(), key=lambda item: item[0] not in required)
    return [compact(name, 40) + ("!" if name in required else "") +
            (":" + compact(schema.get("type", ""), 12) if isinstance(schema, dict) and schema.get("type") else "")
            for name, schema in ordered[:12]]


def card(row, number, checks):
    tool_key = row["tool_key"]
    result = {
        "i": number, "key": tool_key, "t": {"mcp": "M", "skill": "S", "native_loaded": "N"}[row["origin"]],
        "n": compact(row["name"], 100), "d": compact(row["description"]),
    }
    if row["origin"] == "skill":
        path = Path(row["source_path"])
        meta = parse_frontmatter(path) if path.is_file() else None
        if meta:
            result["n"] = compact(meta["name"], 100)
            result["d"] = compact(meta["description"], 360)
            if result["n"] != row["name"]:
                result["alias"] = compact(row["name"], 60)
        if row["entry_status"] != "present":
            result["entry"] = "unavailable"
        # Send short document labels rather than bodies, paths, shell examples or configuration values.
        if path.is_file():
            raw = path.read_bytes()
            if sha256(raw).hexdigest() != row["duplicate_fingerprint"]:
                raise ValueError(f"Skill has changed since the scored inventory: {tool_key}")
            text = raw.decode("utf-8-sig", errors="replace")
            headings = re.findall(r"(?m)^#{1,4}\s+(.{3,90})$", text)
            if headings:
                result["h"] = [compact(heading, 52) for heading in headings[:4]]
    elif row["origin"] == "mcp":
        result["p"] = small_inputs(row["schema_json"])
    if checks:
        result["e"] = checks
    return result


def prepare(source, output):
    output.mkdir(parents=True, exist_ok=False)
    destination = output / "tool-quality.sqlite"
    with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as original, closing(sqlite3.connect(destination)) as db:
        original.backup(db)
        db.row_factory = sqlite3.Row
        run_id = db.execute("SELECT run_id FROM runs ORDER BY created_utc DESC LIMIT 1").fetchone()[0]
        display = db.execute(
            "SELECT * FROM inventory WHERE run_id=? ORDER BY CASE origin WHEN 'mcp' THEN 0 WHEN 'native_loaded' THEN 1 ELSE 2 END,tool_key",
            [run_id],
        ).fetchall()
        existing = {}
        for row in db.execute(
            "SELECT tool_key,case_id,function_status,result_score FROM evaluations WHERE run_id=? "
            "AND case_id!='reject-unknown-field' ORDER BY tool_key,case_id", [run_id],
        ):
            evidence = f"{row['case_id']} {row['function_status']}"
            if row["result_score"] is not None:
                evidence += f" {row['result_score']}/3"
            existing.setdefault(row["tool_key"], []).append(evidence)
        cards = [card(row, i, existing.get(row["tool_key"], [])) for i, row in enumerate(display, 1)]
        (output / "review-cards.json").write_text(json.dumps(cards, ensure_ascii=False, separators=(",", ":")) + "\n",
                                                  encoding="utf-8")
        plan = {"sourceRun": run_id, "scoringRule": SCORING_RULE, "model": MODEL, "count": len(cards)}
        (output / "review-plan.json").write_text(json.dumps(plan, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Prepared {len(cards)} tool cards.", flush=True)


def store_skill_loads(db, run_id, versions, output):
    loads = load_lines(output / "skill-loads.ndjson")
    if not loads:
        return 0
    skills = dict(db.execute("SELECT tool_key,duplicate_fingerprint FROM inventory WHERE run_id=? AND origin='skill'", [run_id]))
    if len(loads) != len(skills) or {row["key"] for row in loads} != set(skills):
        raise ValueError("Skill loader trials do not cover the inventory")
    records = []
    for row in loads:
        key = row["key"]
        status = row["status"]
        if status == "passed" and row["sourceHash"] != skills[key]:
            raise ValueError("Skill changed during the loader evaluation")
        pages = row.get("pages")
        complete = status == "passed" and (row["whole"] or pages is not None)
        if status != "passed":
            score = 0
        elif row["whole"]:
            score = 3
        else:
            score = 2 if pages == 2 else 1
        evidence = {name: row[name] for name in row if name not in {"key", "status", "replyKB", "elapsedMs"}}
        records.append((run_id, key, versions[key], "skill.load-document", "embedded-hub-read",
                        status, complete, score, pages or 1, row.get("replyKB"), row.get("elapsedMs"), json.dumps(evidence)))
    db.executemany("INSERT OR REPLACE INTO evaluations VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", records)
    return len(loads)


def recovered_rows(text, allowed):
    # Each inner row must parse as ordinary JSON and match a card the request contained.
    decoder = json.JSONDecoder()
    found = {}
    conflicting = set()
    for match in re.finditer(r"\[\s*(\d+)\s*,", text):
        key = int(match[1])
        if key not in allowed:
            continue
        try:
            row, _end = decoder.raw_decode(text, match.start())
        except json.JSONDecodeError:
            continue
        if not isinstance(row, list) or len(row) != 4:
            continue
        i, grade, kind, task = row
        if not isinstance(grade, str) or grade not in GRADE:
            continue
        if allowed[i]["t"] == "S":
            kind = "instructions"
        if not isinstance(kind, str) or kind not in OUTPUTS or (
            task is not None if grade == "unusable" else
            not isinstance(task, str) or not 3 <= len(task) <= 100 or "\n" in task or "\r" in task
        ):
            continue
        candidate = [i, grade, kind, task]
        if i in found and found[i] != candidate:
            conflicting.add(i)
        found[i] = candidate
    return [row for i, row in found.items() if i not in conflicting]


def batch_membership(output, cards, judgments):
    plans = {row["id"]: row["ids"] for row in load_lines(output / "luna-batches.ndjson")}
    pilot = next((batch for batch in judgments if batch["id"].startswith("luna-pilot-")), None)
    if not pilot:
        return plans
    if pilot:
        first_tag = pilot["id"].removeprefix("luna-pilot-")
        pilot_ids = {row[0] for row in pilot["rows"]}
        unscheduled = [card["i"] for card in cards if card["i"] not in pilot_ids]
    plans.setdefault(pilot["id"], list(pilot_ids))
    for number, offset in enumerate(range(0, len(unscheduled), 128), 1):
        name = f"luna-{first_tag}-{number}"
        ids = unscheduled[offset:offset + 128]
        plans.setdefault(name, ids)
        for retry in range(0, len(ids), 32):
            plans.setdefault(f"{name}-retry-{retry}", ids[retry:retry + 32])
    return plans


def salvage(output, check_only):
    cards = json.loads((output / "review-cards.json").read_text(encoding="utf-8"))
    by_id = {card["i"]: card for card in cards}
    judgments_path = output / "luna-judgments.ndjson"
    existing = load_lines(judgments_path)
    covered = {row[0] for batch in existing for row in batch["rows"]}
    plans = batch_membership(output, cards, existing)
    usage = {row["request"]: row for row in load_lines(output / "luna-wire.ndjson")
             if row["kind"] == "finished" and row.get("sent") and row.get("actualModel") == MODEL
             and row.get("terminal") == "response.completed" and isinstance(row.get("costUSD"), (int, float))}
    recovered = []
    initial_coverage = len(covered)
    for attempt in load_lines(output / "luna-invalid.ndjson"):
        request = usage.get(attempt["request"])
        batch = attempt["batch"]
        if not request or request["turn"] != batch:
            continue
        ids = plans.get(batch)
        if not ids or len(ids) != request["cardCount"]:
            continue
        rows = [row for row in recovered_rows(attempt["response"], {i: by_id[i] for i in ids}) if row[0] not in covered]
        if rows:
            recovered.append({"id": batch, "request": request["request"], "sessionHash": attempt.get("sessionHash", ""),
                              "evidenceSource": "recovered-json-rows", "rows": rows})
            covered.update(row[0] for row in rows)
    if not check_only and recovered:
        with (output / "luna-judgments.ndjson").open("a", encoding="utf-8") as stream:
            for batch in recovered:
                stream.write(json.dumps(batch, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(json.dumps({"accepted": initial_coverage, "recoverable": len(covered) - initial_coverage,
                      "remaining": len(cards) - len(covered), "persisted": not check_only}), flush=True)


def finalize(output, partial):
    plan = json.loads((output / "review-plan.json").read_text(encoding="utf-8"))
    cards = json.loads((output / "review-cards.json").read_text(encoding="utf-8"))
    by_id = {row["i"]: row for row in cards}
    judgments = load_lines(output / "luna-judgments.ndjson")
    ledger = load_lines(output / "luna-wire.ndjson")
    dispatched = [row for row in ledger if row["kind"] == "dispatched"]
    usage = {row["request"]: row for row in ledger
             if row["kind"] == "finished" and row.get("sent") and isinstance(row.get("costUSD"), (int, float))}
    if not partial and (len(usage) != len(dispatched) or set(usage) != {row["request"] for row in dispatched} or
        any(row["actualModel"] != MODEL or row["tools"] or row["additionalTools"] or row["hasPrev"] for row in usage.values())):
        raise ValueError("Request ledger is incomplete")
    plans = batch_membership(output, cards, judgments)
    run_id = plan["sourceRun"]
    with closing(sqlite3.connect(output / "tool-quality.sqlite")) as db:
        db.execute("PRAGMA foreign_keys=ON")
        versions = dict(db.execute("SELECT tool_key,tool_version FROM inventory WHERE run_id=?", [run_id]))
        if len(versions) != len(by_id) or set(versions) != {row["key"] for row in cards}:
            raise ValueError("Audit coverage and reviewed cards do not match")
        accepted = {}
        for batch in judgments:
            request = usage[batch["request"]]
            expected = plans[batch["id"]]
            if request["actualModel"] != MODEL or request["terminal"] != "response.completed" or request["turn"] != batch["id"]:
                raise ValueError("Review lacks a completed, matching Luna request")
            if len(expected) != request["cardCount"] or not {row[0] for row in batch["rows"]}.issubset(expected):
                raise ValueError("Review contains entries outside its approved input")
            for i, grade, result, task in batch["rows"]:
                data = by_id[i]
                if i in accepted or grade not in GRADE or result not in OUTPUTS or (data["t"] == "S" and result != "instructions"):
                    raise ValueError("Ungradable or duplicate tool row")
                if (grade == "unusable" and task is not None or grade != "unusable" and
                    (not isinstance(task, str) or not 3 <= len(task) <= 100)):
                    raise ValueError("Unusable task scenario")
                key = data["key"]
                accepted[i] = (run_id, key, versions[key], SCORING_RULE, MODEL, GRADE[grade], grade, result, task,
                               batch["request"], batch["id"], batch["sessionHash"], json.dumps(data, ensure_ascii=False),
                               batch.get("evidenceSource", "validated-batch"))
        if len(accepted) != len(versions) and not partial:
            raise ValueError(f"Reviewed {len(accepted)} of {len(versions)} entries")
        db.executescript(REVIEW_SCHEMA)
        with db:
            if not partial:
                db.execute("DELETE FROM luna_reviews WHERE run_id=? AND scoring_rule=?", [run_id, SCORING_RULE])
                db.execute("DELETE FROM luna_review_requests WHERE run_id=?", [run_id])
            db.executemany("INSERT OR REPLACE INTO luna_reviews VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", accepted.values())
            db.executemany("INSERT OR REPLACE INTO luna_review_requests VALUES (?,?,?,?,?,?,?,?,?,?,?)", [
                (run_id, row["request"], row["turn"], row["status"], row["actualModel"], row["requestKB"],
                 row["units"]["input"], row["units"]["read"], row["units"]["write30m"],
                 row["units"]["output"], row["costUSD"]) for row in usage.values()
            ])
            checked_skills = store_skill_loads(db, run_id, versions, output)
        if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok" or db.execute("PRAGMA foreign_key_check").fetchone():
            raise ValueError("Review database failed integrity checks")
        coverage = db.execute(
            "SELECT origin,COUNT(*),COUNT(documentation_score) FROM luna_tool_quality WHERE run_id=? GROUP BY origin", [run_id]
        ).fetchall()
        distribution = db.execute(
            "SELECT origin,documentation_score,COUNT(*) FROM luna_tool_quality WHERE run_id=? "
            "AND documentation_score IS NOT NULL GROUP BY origin,documentation_score ORDER BY origin,documentation_score DESC",
            [run_id],
        ).fetchall()
        runtime = db.execute(
            "SELECT origin,function_evidence,COUNT(*) FROM luna_tool_quality WHERE run_id=? GROUP BY origin,function_evidence",
            [run_id],
        ).fetchall()
        skill_scores = db.execute(
            "SELECT result_score,task_ok,COUNT(*) FROM evaluations WHERE run_id=? AND case_id='skill.load-document' "
            "GROUP BY result_score,task_ok",
            [run_id],
        ).fetchall()
        costs = db.execute(
            "SELECT COUNT(*),SUM(input_tokens),SUM(cached_tokens),SUM(cache_write_tokens),SUM(output_tokens),SUM(cost_usd) "
            "FROM luna_review_requests WHERE run_id=?", [run_id],
        ).fetchone()
    write_report(output, len(accepted), len(versions), coverage, distribution, runtime, checked_skills, skill_scores, costs)
    print(json.dumps({"reviewed": len(accepted), "total": len(versions), "skillLoads": checked_skills,
                      "skillScores": skill_scores, "requests": costs[0], "costUSD": costs[-1]}), flush=True)


def write_report(output, completed, total, coverage, distribution, runtime, skill_total, skill_scores, cost):
    labels = {"skill": "Skill", "mcp": "MCP", "native_loaded": "原生工具"}
    lines = [
        "# Luna 工具质量复核", "",
        f"DeepSeek Harness 的 GPT-6 Luna 经 ACP 复核 **{completed:,}/{total:,}** 条工具。每条保留登记版本、"
        "所依据的工具卡片、主用途、声明的返回类型和请求编号。", "",
        "| 来源 | 已审条目 | 总条目 | 3 分 | 2 分 | 1 分 | 0 分 |",
        "|---|---:|---:|---:|---:|---:|---:|",
    ]
    dist = {(origin, score): n for origin, score, n in distribution}
    for origin, count, reviewed in coverage:
        lines.append("| " + " | ".join([labels[origin], f"{reviewed:,}", f"{count:,}",
                                          *[f"{dist.get((origin, score), 0):,}" for score in (3, 2, 1, 0)]]) + " |")
    lines.extend([
        "", "Luna 的分数依据已知说明评估能力和返回是否明确。3 分表示动作、步骤或输入以及预期结果清楚。"
        "2 分表示存在明确用途，仍缺必要前置条件或返回细节。1 分表示用途含糊。0 分表示入口不可用或用途无法识别。",
        "", "## 执行证据", "",
    ])
    for origin, status, count in runtime:
        name = {"failed": "有失败用例", "case_verified": "有对应实际用例", "unverified": "执行待验证"}[status]
        lines.append(f"- {labels[origin]} {count:,} 条{name}。")
    if skill_total:
        scores = Counter({(score, complete): count for score, complete, count in skill_scores})
        lines.extend(["",
            f"通过实际 Hub 加载入口复核 {skill_total:,} 份 Skill。{scores[3, 1]:,} 份一次读全，"
            f"{scores[2, 1]:,} 份续读一次后读全，{scores[1, 1]:,} 份续读多次后读全，"
            f"{scores[1, 0]:,} 份缺明确续读位置，{scores[0, 0]:,} 份读取失败。"
            "该用例核对文档加载，完成文档中的业务流程仍需使用场景验收。"])
    count, tokens, read, writes, out, usd = (value or 0 for value in cost)
    lines.extend([
        "", "## 用量", "",
        f"核验 {count} 条请求。输入 {tokens:,} token，缓存读 {read:,}，缓存写 {writes:,}，"
        f"输出 {out:,} token，费用 **${usd:.6f}**。 [Luna 费率](https://developers.openai.com/api/docs/models/gpt-6-luna)",
        "", "SQLite 的 `luna_tool_quality` 可按工具查分数和执行证据，`luna_reviews` 保存逐项判定，"
        "`luna_review_requests` 保存逐请求用量。原 0–3 分返回验收仍记录在 `evaluations`。", "",
    ])
    (output / "report.md").write_text("\n".join(lines), encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="mode", required=True)
    stage = sub.add_parser("prepare")
    stage.add_argument("source", type=Path)
    stage.add_argument("output", type=Path)
    complete = sub.add_parser("finalize")
    complete.add_argument("output", type=Path)
    complete.add_argument("--partial", action="store_true")
    recover = sub.add_parser("salvage")
    recover.add_argument("output", type=Path)
    recover.add_argument("--check-only", action="store_true")
    args = parser.parse_args()
    if args.mode == "prepare":
        prepare(args.source.resolve(strict=True), args.output.resolve())
    elif args.mode == "finalize":
        finalize(args.output.resolve(strict=True), args.partial)
    else:
        salvage(args.output.resolve(strict=True), args.check_only)


if __name__ == "__main__":
    main()

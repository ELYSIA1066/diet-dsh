"""Audit the desktop index and score reproducible local tool cases in SQLite."""
import argparse
import asyncio
from collections import Counter
import csv
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from hashlib import sha256
import io
import json
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
from time import perf_counter
from uuid import uuid4

from jsonschema import SchemaError
from jsonschema.validators import validator_for

from core import ROOT, Workspace, digest, encoded
from deployment import server_name, session, write_json
from fixtures import create
from registry import DOMAINS, build


REPO = ROOT.parent
CALL_TIMEOUT = timedelta(seconds=70)
SCHEMA_VERSION = 1
RUNNER_SCOPE = "stdio-fixed-fixture"
NATIVE_SCOPE = "native-renderer-replay"
PRIMARY_CASE = "registered-example"
DELIVERY = "codex.send_message"
DB_SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY, created_utc TEXT NOT NULL, revision TEXT NOT NULL,
  output_path TEXT NOT NULL, implementation_hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS inventory (
  run_id TEXT NOT NULL REFERENCES runs(run_id), tool_key TEXT NOT NULL,
  tool_version TEXT NOT NULL, origin TEXT NOT NULL, server TEXT NOT NULL,
  name TEXT NOT NULL, description TEXT NOT NULL, schema_json TEXT NOT NULL,
  contract_status TEXT NOT NULL, entry_status TEXT NOT NULL, source_path TEXT,
  metadata_status TEXT, duplicate_fingerprint TEXT, shadowed INTEGER NOT NULL,
  PRIMARY KEY (run_id, tool_key),
  UNIQUE (run_id, tool_key, tool_version)
);
CREATE TABLE IF NOT EXISTS servers (
  run_id TEXT NOT NULL REFERENCES runs(run_id), server TEXT NOT NULL, checks_json TEXT NOT NULL,
  PRIMARY KEY (run_id, server)
);
CREATE TABLE IF NOT EXISTS suppressed_skill_aliases (
  run_id TEXT NOT NULL REFERENCES runs(run_id), name TEXT NOT NULL,
  selected_path TEXT NOT NULL, suppressed_path TEXT NOT NULL, comparison TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS evaluations (
  run_id TEXT NOT NULL, tool_key TEXT NOT NULL, tool_version TEXT NOT NULL,
  case_id TEXT NOT NULL, scope TEXT NOT NULL,
  function_status TEXT NOT NULL CHECK (function_status IN ('passed','failed','unverified')),
  task_ok INTEGER CHECK (task_ok IN (0,1)), result_score INTEGER CHECK (result_score BETWEEN 0 AND 3),
  calls INTEGER NOT NULL, reply_kb REAL, elapsed_ms REAL, evidence_json TEXT NOT NULL,
  PRIMARY KEY (run_id, tool_key, case_id),
  FOREIGN KEY (run_id, tool_key, tool_version)
    REFERENCES inventory(run_id, tool_key, tool_version)
);
CREATE TABLE IF NOT EXISTS comparisons (
  run_id TEXT NOT NULL REFERENCES runs(run_id), case_id TEXT NOT NULL, variant TEXT NOT NULL,
  task_ok INTEGER NOT NULL, calls INTEGER NOT NULL, reply_kb REAL NOT NULL,
  evidence_json TEXT NOT NULL,
  PRIMARY KEY (run_id, case_id, variant)
);
CREATE VIEW IF NOT EXISTS tool_coverage AS
SELECT i.run_id, i.tool_key, i.tool_version, i.origin, i.contract_status, i.entry_status,
       CASE WHEN MAX(CASE WHEN e.function_status = 'failed' THEN 1 ELSE 0 END) = 1 THEN 'failed'
            WHEN MAX(CASE WHEN e.function_status = 'passed' AND e.result_score IS NOT NULL THEN 1 ELSE 0 END) = 1
              THEN 'case_verified' ELSE 'unverified' END AS function_evidence
FROM inventory i LEFT JOIN evaluations e
  ON e.run_id = i.run_id AND e.tool_key = i.tool_key
GROUP BY i.run_id, i.tool_key;
"""


def load_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def fingerprint(value):
    data = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return sha256(data.encode("utf-8")).hexdigest()


def implementation_hash():
    scripts = {"verify", "fixtures", "deployment", "configure"}
    sources = {path.name: digest(path) for path in sorted(ROOT.glob("*.py"))
               if path.stem not in scripts and not path.stem.startswith(("build_", "quality", "test_"))}
    return fingerprint(sources)


@lru_cache(maxsize=4096)
def check_schema(serialized):
    schema = json.loads(serialized)
    try:
        validator_for(schema).check_schema(schema)
        return "valid"
    except SchemaError:
        return "invalid"


def read_inventory(snapshot, local_tools, bundle_hash):
    native_runtime = {
        "read": ["packages/fs/tool-fs/src/read.ts", "packages/fs/tool-fs/src/read-render.ts"],
        "grep": ["packages/fs/tool-fs-search/src/grep.ts", "packages/fs/tool-fs-search/src/search-core.ts"],
    }
    rows = {}
    for item in snapshot["items"]:
        key = item["key"]
        if key in rows:
            raise ValueError(f"Duplicate indexed identity: {key}")
        origin = item["origin"]
        declaration = json.dumps(item["schema"], ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        description = item["description"].strip()
        if key in local_tools:
            runtime = bundle_hash
        elif origin == "skill":
            runtime = item.get("contentFingerprint")
        elif origin == "native_loaded":
            runtime = fingerprint({path: digest(REPO / path) for path in native_runtime.get(item["name"], [])})
        else:
            runtime = item.get("sourceFingerprint")
        duplicate = item.get("contentFingerprint") if origin == "skill" else (
            fingerprint([" ".join(description.lower().split()), declaration]) if origin == "mcp" and description else None)
        metadata = None
        if origin == "skill" and item["entry"] == "present":
            metadata = "present" if item.get("hasNamedDescription") else "name_or_description_missing"
        row = {**item, "version": fingerprint([key, description, declaration, runtime]),
               "contract": "native_index_only" if origin == "native_loaded" else check_schema(declaration),
               "declaration": declaration, "duplicate": duplicate, "metadata": metadata}
        rows[key] = row
    return rows


def reply_text(response):
    return "".join(part.text for part in response.content if part.type == "text")


def case_row(key, case, status, *, scope=RUNNER_SCOPE, score=None, task_ok=None, calls=0, kb=None, elapsed=None, evidence):
    return dict(key=key, case=case, scope=scope, status=status, score=score, task_ok=task_ok,
                calls=calls, kb=kb, elapsed=elapsed, evidence=evidence)


async def rejection(client, key, name, arguments, case, expected):
    started = perf_counter()
    try:
        reply = await client.call_tool(name, arguments, read_timeout_seconds=CALL_TIMEOUT)
        text = reply_text(reply)
        passed = reply.isError and expected in text
        return case_row(key, case, "passed" if passed else "failed", calls=1, kb=len(text.encode("utf-8")) / 1000,
                        elapsed=(perf_counter() - started) * 1000,
                        evidence={"expected_error": expected, "returned": text[:600]})
    except Exception as error:
        return case_row(key, case, "failed", calls=1, evidence={"error": f"{type(error).__name__}: {str(error)[:260]}"})


async def execute_case(client, key, spec, args, expect, workspace, case=PRIMARY_CASE):
    started = perf_counter()
    evidence = {"arguments": args, "check": "registered Spec.expect" if case == PRIMARY_CASE else "independent case oracle"}
    try:
        reply = await client.call_tool(spec.id, args, read_timeout_seconds=CALL_TIMEOUT)
        elapsed = (perf_counter() - started) * 1000
        raw = reply_text(reply)
        evidence["reply_sha256"] = sha256(raw.encode("utf-8")).hexdigest()
        evidence["reply"] = raw[:1200]
        kb = len(raw.encode("utf-8")) / 1000
        if reply.isError:
            return case_row(key, case, "failed", score=0, task_ok=False, calls=1, kb=kb, elapsed=elapsed, evidence=evidence)
        data = json.loads(raw)
        if isinstance(data, dict) and "result" in data and "preview" in data:
            reference = data["result"]
            spill = workspace.path(reference["path"])
            if digest(spill) != reference["sha256"]:
                raise ValueError("Saved result fingerprint differs from the response")
            evidence["spill"] = str(spill)
            evidence["spill_kb"] = spill.stat().st_size / 1000
            data = json.loads(workspace.read(reference["path"]))
        passed = bool(expect(data, workspace))
        return case_row(key, case, "passed" if passed else "failed", score=(None if "spill" in evidence else 3) if passed else 0,
                        task_ok=(None if "spill" in evidence else True) if passed else False, calls=1, kb=kb,
                        elapsed=elapsed, evidence=evidence)
    except Exception as error:
        evidence["error"] = f"{type(error).__name__}: {str(error)[:260]}"
        return case_row(key, case, "failed", score=0, task_ok=False, calls=1, evidence=evidence)


def create_case_files(workspace):
    def write_rows(name, rows):
        with (workspace / name).open("w", encoding="utf-8", newline="") as stream:
            writer = csv.writer(stream)
            writer.writerow(["id", "memo"])
            writer.writerows(rows)

    write_rows("tally-small.csv", [(index, "ready") for index in range(3)])
    write_rows("tally-multiline.csv", [(index, f"review {index}\n" + "record evidence " * 12) for index in range(1024)])
    write_rows("tally-wide.csv", [(1, "x" * 5250 + "WIDE-EVIDENCE"), (2, "ready")])
    archive = {"type": "user/message", "seq": 19,
               "data": {"content": ("reviewed clip. " * 341 + "\nCase 10021/17 filed evidence EV-A9128\n" + "notes. " * 7300)}}
    (workspace / "archive-evidence.jsonl").write_bytes(encoded(archive) + b"\n")


async def domain_results(domain, workspace, specs, index):
    name = server_name(domain)
    local = Workspace(workspace)
    rows = []
    launch = {"command": sys.executable, "args": ["-B", "-X", "utf8", str(ROOT / "serve.py"),
              "--domain", domain, "--workspace", str(workspace)]}
    try:
        async with session(launch) as client:
            declared = {tool.name: tool for tool in (await client.list_tools()).tools}
            if set(declared) != set(specs):
                raise ValueError("Live stdio tool names differ from the local registry")
            for spec in specs.values():
                key = f"{name}:{spec.id}"
                catalog = index[key]
                actual = declared[spec.id]
                same = actual.inputSchema == spec.schema == catalog["schema"] and actual.description == catalog["description"]
                if not same:
                    rows.append(case_row(key, "published-contract", "failed",
                                         evidence={"issue": "Stdio declaration and indexed contract differ"}))
                if spec.id == DELIVERY:
                    rows.append(case_row(key, PRIMARY_CASE, "unverified",
                                         evidence={"issue": "No live external delivery during local evaluation"}))
                    rows.append(await rejection(client, key, spec.id, spec.example, "delivery-disabled",
                                                "Codex delivery is disabled for this process"))
                else:
                    rows.append(await execute_case(client, key, spec, spec.example, spec.expect, local))
                bad_args = {**spec.example, "quality_unexpected_field": True}
                rows.append(await rejection(client, key, spec.id, bad_args, "reject-unknown-field",
                                            "Input contract violation at input: additionalProperties"))
            if domain == "data":
                create_case_files(workspace)
                for filename, expected, case in [
                    ("tally-small.csv", 3, "csv.small-count"),
                    ("tally-multiline.csv", 1024, "csv.multiline-count"),
                ]:
                    for tool_id in ["csv.row_count", "csv.inspect"]:
                        def expect(value, _workspace):
                            observed = value["value"]
                            return (observed["rows"] if isinstance(observed, dict) else observed) == expected
                        row = await execute_case(client, f"{name}:{tool_id}", specs[tool_id], {"src": filename}, expect, local, case)
                        row["evidence"]["expected_rows"] = expected
                        rows.append(row)
                rows.append(await execute_case(client, f"{name}:csv.inspect", specs["csv.inspect"],
                                               {"src": "tally-wide.csv"}, lambda value, _w:
                                               value["value"]["preview"][0]["memo"].endswith("WIDE-EVIDENCE"),
                                               local, "csv.wide-return"))
    except Exception as error:
        checked = {row["key"] for row in rows if row["case"] == PRIMARY_CASE}
        for spec in specs.values():
            key = f"{name}:{spec.id}"
            if key not in checked:
                rows.append(case_row(key, PRIMARY_CASE, "unverified",
                                     evidence={"issue": f"Stdio unavailable: {type(error).__name__}: {str(error)[:260]}"}))
    return rows


def node_run(node, argv):
    subprocess.run([node, *map(str, argv)], cwd=REPO, stdin=subprocess.DEVNULL, check=True, timeout=180,
                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


def scoring_cases(native, cases):
    comparisons = []
    reproduction = []
    for result in native["csv"]:
        case = result["caseId"]
        expected = {"csv.small-count": 3, "csv.multiline-count": 1024}[case]
        parsed = list(csv.reader(io.StringIO(result["recovered"])))
        observed = len(parsed) - 1
        complete = result["complete"] and observed == expected and parsed[0] == ["id", "memo"]
        calls = result["calls"]
        evidence = {"expected_rows": expected, "observed_rows": observed, "complete": result["complete"]}
        rows = [{
            "case": case, "variant": "native:read", "task_ok": complete, "calls": calls,
            "kb": result["replyKB"], "evidence": evidence,
        }]
        reproduction.append(case_row("native:read", case, "passed" if complete else "failed", scope=NATIVE_SCOPE,
                                     score=(3 if calls == 1 else 2 if calls == 2 else 1) if complete else 0,
                                     task_ok=complete, calls=calls, kb=result["replyKB"],
                                     elapsed=result["elapsedMs"], evidence=evidence))
        for candidate in (item for item in cases if item["case"] == case):
            rows.append({"case": case, "variant": candidate["key"], "task_ok": bool(candidate["task_ok"]),
                         "calls": candidate["calls"], "kb": candidate["kb"] or 0, "evidence": candidate["evidence"]})
        comparisons.extend(rows)

    archive = native["archive"]
    grep, read, reference = archive["grep"], archive["read"], archive["reference"]
    primary = {"record_line": archive["matchLine"], "input_kb": archive["inputKB"],
               "evidence_offset_kb": archive["evidenceOffsetKB"], "expected": archive["expected"]}
    for name, result in [("grep", grep), ("read", read)]:
        correct = result["evidence"]
        reproduction.append(case_row("native:" + name, archive["caseId"], "passed", scope=NATIVE_SCOPE,
                                     score=3 if correct else 1 if name == "grep" and grep["located"] else 0,
                                     task_ok=correct, calls=1, kb=result["replyKB"], elapsed=result["elapsedMs"],
                                     evidence={**primary, **result}))
    comparisons.extend([
        {"case": archive["caseId"], "variant": "native:grep+read",
         "task_ok": grep["evidence"] or read["evidence"], "calls": grep["calls"] + read["calls"],
         "kb": grep["replyKB"] + read["replyKB"], "evidence": primary},
        {"case": archive["caseId"], "variant": "reference:matched-fragment",
         "task_ok": reference["evidence"], "calls": reference["calls"], "kb": reference["replyKB"],
         "evidence": {**primary, "reference": reference["result"]}},
    ])
    for row in (item for item in cases if item["case"] == "csv.wide-return"):
        comparisons.append({
            "case": row["case"], "variant": row["key"], "task_ok": bool(row["task_ok"]), "calls": row["calls"],
            "kb": (row["kb"] or 0) + row["evidence"].get("readback", {}).get("replyKB", 0), "evidence": row["evidence"],
        })
    return reproduction, comparisons


def store_run(db, run_id, output, bundle, index, snapshot, cases, comparisons):
    version = db.execute("PRAGMA user_version").fetchone()[0]
    objects = {name for name, in db.execute(
        "SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND type IN ('table','view')")}
    quality_objects = {"runs", "inventory", "servers", "suppressed_skill_aliases", "evaluations", "comparisons", "tool_coverage"}
    if version == 0 and objects or version == SCHEMA_VERSION and not quality_objects.issubset(objects):
        raise ValueError("Destination is not a tool quality database")
    if version not in (0, SCHEMA_VERSION):
        raise ValueError(f"Unsupported quality database schema: {version}")
    db.execute("PRAGMA foreign_keys = ON")
    db.executescript(DB_SCHEMA)
    db.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip()
    with db:
        db.execute("INSERT INTO runs VALUES (?,?,?,?,?)",
                   [run_id, datetime.now(timezone.utc).isoformat(), head, str(output), bundle])
        db.executemany("INSERT INTO inventory VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
            (run_id, key, row["version"], row["origin"], row["server"], row["name"], row["description"],
             row["declaration"], row["contract"], row["entry"], row.get("path"), row["metadata"], row["duplicate"],
             row["shadowed"]) for key, row in index.items()
        ])
        db.executemany("INSERT INTO servers VALUES (?,?,?)", [
            (run_id, row["name"], json.dumps(row, ensure_ascii=False)) for row in snapshot["servers"]
        ])
        db.executemany("INSERT INTO suppressed_skill_aliases VALUES (?,?,?,?,?)", [
            (run_id, row["name"], row["selected"], row["hidden"], row["comparison"]) for row in snapshot["hiddenSkillAliases"]
        ])
        db.executemany("INSERT INTO evaluations VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", [
            (run_id, row["key"], index[row["key"]]["version"], row["case"], row["scope"], row["status"],
             row["task_ok"], row["score"], row["calls"], row["kb"], row["elapsed"], json.dumps(row["evidence"], ensure_ascii=False))
            for row in cases
        ])
        db.executemany("INSERT INTO comparisons VALUES (?,?,?,?,?,?,?)", [
            (run_id, row["case"], row["variant"], row["task_ok"], row["calls"], row["kb"],
             json.dumps(row["evidence"], ensure_ascii=False)) for row in comparisons
        ])


def report(output, db_path, db, run_id, index, snapshot, cases, comparisons):
    origins = Counter(row["origin"] for row in index.values())
    examples = [row for row in cases if row["case"] == PRIMARY_CASE]
    status = Counter(row["status"] for row in examples)
    scores = Counter(row["score"] for row in examples if row["score"] is not None)
    rejects = Counter(row["status"] for row in cases if row["case"] == "reject-unknown-field")
    issues = Counter((row["origin"], row["entry"]) for row in index.values()
                     if row["entry"] not in {"present", "indexed_native"})
    contract_issues = [row["key"] for row in index.values() if row["contract"] == "invalid"]
    metadata_issues = sum(row["metadata"] == "name_or_description_missing" for row in index.values())
    aliases = Counter(row["comparison"] for row in snapshot["hiddenSkillAliases"])
    registration_issues = sum(row["case"] == "published-contract" and row["status"] == "failed" for row in cases)
    duplicates = db.execute(
        "SELECT origin, COUNT(*), SUM(n) FROM (SELECT origin, COUNT(*) AS n FROM inventory "
        "WHERE run_id=? AND duplicate_fingerprint IS NOT NULL GROUP BY origin, duplicate_fingerprint HAVING n>1) GROUP BY origin",
        [run_id],
    ).fetchall()
    lines = [
        "# 工具质量审计", "",
        f"运行编号 {run_id}。SQLite 数据库位于 `{db_path}`。本轮使用本机合成用例。",
        "", "## 全库静态检查", "",
        "| 索引来源 | 条目 | 检查范围 |", "|---|---:|---|",
        f"| Skill | {origins['skill']:,} | 文件可读性、目录归属、文档头字段及完全相同的内容 |",
        f"| MCP | {origins['mcp']:,} | 启动文件、工作目录、输入契约及相同描述与契约 |",
        f"| 原生索引 | {origins['native_loaded']:,} | 目录存在与定向行为复现 |",
        "",
        f"共 {len(index):,} 条，MCP 服务 {len(snapshot['servers'])} 个。"
        f"输入契约结构检查发现 {len(contract_issues)} 条无效，Skill 文档头缺少名称或描述 {metadata_issues} 条。",
        "",
        f"Skill 源清单另有 {len(snapshot['hiddenSkillAliases']):,} 条因首别名冲突被索引跳过。"
        f"与实际入选文件比较，{aliases['same_content']:,} 条内容相同，"
        f"{aliases['different_content']:,} 条内容不同，{aliases['unavailable']:,} 条无法比对。",
        "",
    ]
    if not duplicates:
        lines.append("- 已索引条目中，Skill 文件内容指纹及 MCP 描述与契约的组合均未发现完全重复。")
    for origin, groups, members in duplicates:
        lines.append(f"- {origin} 有 {groups:,} 组重复候选，覆盖 {members:,} 条。")
    for (origin, issue), count in issues.most_common():
        lines.append(f"- {origin} 有 {count:,} 条的入口检查结果为 `{issue}`。")
    server_warnings = [row for row in snapshot["servers"] if row["workingDirectory"] == "unavailable" or row["missingScripts"]]
    for row in server_warnings:
        lines.append(f"- 服务 `{row['name']}` 的配置工作目录或脚本未找到，详见 SQLite 的 `servers` 表。")
    lines.extend([
        "", "## 本地业务登记", "",
        f"固定样例通过 **{status['passed']}**，失败 **{status['failed']}**，待验证 **{status['unverified']}**。"
        f"未知字段拒绝通过 **{rejects['passed']}**，失败 **{rejects['failed']}**。"
        f"登记与实际 stdio 定义不一致 **{registration_issues}** 项。"
        "桥接发送检查了关闭时的拒绝行为。通过固定样例表示该样例符合现有注册断言。",
        "",
        "| 返回分数 | 条目 | 判定 |", "|---:|---:|---|",
        f"| 3 | {scores[3]} | 一次取得可通过样例判定的返回或交付产物 |",
        f"| 2 | {scores[2]} | 一次明确读回取得可用结果 |",
        f"| 1 | {scores[1]} | 提供线索，仍缺后续所需的结果 |",
        f"| 0 | {scores[0]} | 结果错误或关键信息不可用 |",
        "",
        "## 同任务对照", "",
        "| 用例 | 调用方式 | 得到正确结果 | 本地调用 | 返回 |", "|---|---|---|---:|---:|",
    ])
    for row in comparisons:
        lines.append(f"| {row['case']} | `{row['variant']}` | {'是' if row['task_ok'] else '否'}"
                     f" | {row['calls']} | {row['kb']:.3f} KB |")
    lines.extend(["", "CSV 的原生读法重放当前读取限额并独立解析返回。JSONL 使用真实 ripgrep 和现有原生结果格式。"
                  "匹配片段为本地参照实现。调用数和返回量按本机工具计量，模型回合、费用和端到端成功率待真实配对验证。", ""])
    attention = [row for row in cases if row["status"] == "failed" or row["score"] in (0, 1) or
                 (row["status"] == "unverified" and row["case"] == PRIMARY_CASE)]
    if attention:
        lines.extend(["## 待处理用例", ""])
        for row in attention:
            notes = row["evidence"].get("issue") or row["evidence"].get("error")
            evidence = "" if notes is None else " " + str(notes).replace("\n", " ").replace("\r", " ")
            status_text = {"passed": "通过", "failed": "失败", "unverified": "待验证"}[row["status"]]
            score_text = "未评分" if row["score"] is None else f"{row['score']} 分"
            if "readback" in row["evidence"]:
                evidence += f" 落盘文件 {row['evidence']['spill_kb']:.3f} KB，原生读取未能取回完整结果。"
            lines.append(f"- `{row['key']}`，`{row['case']}`，执行{status_text}，返回{score_text}。{evidence}")
    lines.extend(["", "查看 `tool_coverage` 可按工具筛出执行证据缺口。`evaluations` 保存用例、版本、结果、分数、体积及依据。"
                  "`comparisons` 保存同一任务的调用成本。", ""])
    (output / "report.md").write_text("\n".join(lines), encoding="utf-8")
    return {"inventory": len(index), "examples": dict(status), "scores": dict(scores), "rejections": dict(rejects),
            "invalidContracts": len(contract_issues), "comparisonRows": len(comparisons)}


async def evaluate(output, db_path, node):
    snapshot_path = output / "catalogue.json"
    node_run(node, [ROOT / "quality-index.mjs", snapshot_path])
    snapshot = load_json(snapshot_path)
    specs = {domain: build(domain).tools for domain in DOMAINS}
    local_tools = {f"{server_name(domain)}:{name}" for domain, domain_specs in specs.items() for name in domain_specs}
    bundle = implementation_hash()
    index = read_inventory(snapshot, local_tools, bundle)
    if local_tools - index.keys():
        raise ValueError("Local registered tools are absent from the current index")
    print(f"Inventoried {len(index)} entries across {len(snapshot['servers'])} MCP services.", flush=True)
    base = output / "fixtures"
    create(base, full=True)
    cases = []
    for domain, domain_specs in specs.items():
        workspace = output / "workspaces" / domain
        shutil.copytree(base, workspace)
        results = await domain_results(domain, workspace, domain_specs, index)
        cases.extend(results)
        print(f"{domain}: {sum(row['status'] == 'passed' and row['case'] == PRIMARY_CASE for row in results)}/{len(domain_specs)} "
              "fixed examples verified.", flush=True)
    spills = [row for row in cases if "spill" in row["evidence"] and row["status"] == "passed"]
    create_case_files(base)
    write_json(base / "spills.json", [row["evidence"]["spill"] for row in spills])
    node_run(node, ["--import", "tsx/esm", ROOT / "quality-native.mjs", base])
    native = load_json(base / "native-cases.json")
    for row, readback in zip(spills, native["spills"], strict=True):
        row["score"] = 2 if readback["complete"] else 1
        row["task_ok"] = readback["complete"]
        row["calls"] += 1
        row["evidence"]["readback"] = readback
    reproduction, comparisons = scoring_cases(native, cases)
    cases.extend(reproduction)
    run_id = uuid4().hex
    with sqlite3.connect(db_path) as db:
        store_run(db, run_id, output, bundle, index, snapshot, cases, comparisons)
        summary = report(output, db_path, db, run_id, index, snapshot, cases, comparisons)
        if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok" or db.execute("PRAGMA foreign_key_check").fetchone():
            raise RuntimeError("Quality database did not pass its integrity checks")
    summary["runId"] = run_id
    summary["database"] = str(db_path)
    write_json(output / "summary.json", summary)
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--database", type=Path)
    parser.add_argument("--node", type=Path, default=REPO / ".cache/lean-toolchain/node-v24.22.3-win-x64/node.exe")
    args = parser.parse_args()
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    db = args.database.resolve() if args.database else output / "tool-quality.sqlite"
    summary = asyncio.run(evaluate(output, db, str(args.node.resolve())))
    print(json.dumps(summary, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()

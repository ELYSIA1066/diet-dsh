"""Join peer comparisons to a versioned inventory and apply verified replacements."""
import argparse
from collections import defaultdict
from contextlib import closing
import json
from pathlib import Path
from statistics import median

from core import ROOT, digest
from quality_prune import MANIFEST, REPO, catalogue_lock, current_catalogue, host_active, selected, write_atomic
from quality_scores import connect, export_csv, gather_paid, json_text, load_lines, now


SCHEMA = """
CREATE TABLE peer_cases (
    inventory_run_id TEXT NOT NULL, tool_key TEXT NOT NULL, tool_version TEXT NOT NULL,
    scope TEXT NOT NULL, task TEXT NOT NULL, scenario TEXT NOT NULL,
    valid INTEGER NOT NULL, passed INTEGER NOT NULL, evidence_json TEXT NOT NULL,
    PRIMARY KEY(tool_key,scope,task,scenario),
    FOREIGN KEY(inventory_run_id,tool_key,tool_version) REFERENCES inventory(run_id,tool_key,tool_version)
);
CREATE TABLE peer_replacements (
    tool_key TEXT PRIMARY KEY NOT NULL, tool_version TEXT NOT NULL,
    replacement TEXT NOT NULL, evidence_json TEXT NOT NULL, state TEXT NOT NULL
);
CREATE VIEW quality_active_after_peers AS
SELECT q.*, COALESCE(p.state,'available') AS peer_state,p.replacement
FROM quality_score_current q LEFT JOIN peer_replacements p ON p.tool_key=q.tool_key AND p.tool_version=q.tool_version
WHERE p.state IS NULL OR p.state NOT IN ('removed','already_removed');
"""


def matched_results(rows, task, candidate, replacement):
    matching = defaultdict(dict)
    for row in rows:
        if row["group"] == task and row["tool"] in (candidate, replacement):
            key = (row["repeat"], row["variant"])
            if row["tool"] in matching[key]:
                raise ValueError("Duplicated peer evidence")
            matching[key][row["tool"]] = row
    if len({r for r, _ in matching}) < 2 or any(len(v) != 2 or not all(row["valid"] for row in v.values())
                                                  for v in matching.values()):
        raise ValueError("Peer proof is missing independent matched observations")
    for arms in matching.values():
        old, new = arms[candidate], arms[replacement]
        if old["expected"] != new["expected"] or new["passed"] is not True:
            raise ValueError("A replacement must pass with the same input and expected value")
    return matching


def replacements(rows, details, versions, fs_runtime):
    alias = "filesystem:read_file"
    modern = "filesystem:read_text_file"
    file_rows = matched_results(rows, "filesystem.text_read", alias, modern)
    if len(file_rows) != 18 or any(
        group[alias]["passed"] is not True or group[alias]["reply_hash"] != group[modern]["reply_hash"]
        for group in file_rows.values()
    ):
        raise ValueError("Exact alias equivalence did not reproduce")
    proof = details["alias"]
    if proof["handler_sha256"] != digest(fs_runtime / "dist/server.js"):
        raise ValueError("Filesystem application changed after the comparison")
    expected_schema = json.loads(versions[alias]["schema_json"])
    other_schema = json.loads(versions[modern]["schema_json"])
    if expected_schema != other_schema or "DEPRECATED" not in versions[alias]["description"]:
        raise ValueError("The current index no longer declares the deprecated equivalent")
    for field in ("type", "required", "properties"):
        if proof["input_schema"][field] != expected_schema[field]:
            raise ValueError("The measured filesystem signature differs from the indexed one")
    alias_proof = {"key": alias, "replacement": modern, "task": "filesystem.text_read", "reason": "same_handler_deprecated",
                   "compared_cases": len(file_rows), "runtime": {"version": proof["version"], "handler_sha256": proof["handler_sha256"]}}

    bad = "hub_document:subtitle.overlaps"
    good = "hub_document:subtitle.parse_srt"
    subtitle = matched_results(rows, "subtitle.overlaps", bad, good)
    misses = [group[bad] for group in subtitle.values() if group[bad]["reason"] == "result_mismatch"]
    if len({row["repeat"] for row in misses}) < 2:
        raise ValueError("Subtitle defect needs independent reproduction")
    if versions[bad]["schema_json"] != versions[good]["schema_json"]:
        raise ValueError("The parsed cues must cover the same valid input as the overlap helper")
    subtitle_proof = {"key": bad, "replacement": good, "task": "subtitle.overlaps", "reason": "reproduced_incomplete_result",
                      "compared_cases": len(subtitle), "candidate_failures": len(misses),
                      "replacement_projection": "从完整字幕时段判断当前字幕与此前任一字幕重叠"}
    return [alias_proof, subtitle_proof]


def luna_summary(arms, wires, matrix):
    by_id = {row["id"]: row for row in matrix}
    if len(by_id) != len(matrix) or any(row["tool"] != by_id[row["case"]]["key"] for row in arms):
        raise ValueError("Luna case receipt does not match the comparison matrix")
    bundles = defaultdict(list)
    for row in matrix:
        match = (row["group"], row["variant"])
        bundles[match].append(row["prompt"])
    if any(len(set(prompt)) != 1 for prompt in bundles.values()):
        raise ValueError("Luna alternatives changed the fixed task prompt")
    usage = defaultdict(list)
    for row in wires:
        usage[row["case"]].append(row)
    measures = []
    for row in arms:
        ledger = usage[row["case"]]
        case = by_id[row["case"]]
        valid = bool(row["verified"] and row["attempted"])
        measures.append({"group": case["group"], "variant": case["variant"] + 1, "tool": row["tool"],
                         "case": row["case"], "valid": valid, "passed": valid and bool(row["correct"]),
                         "artifact_ok": row["correct"], "attempted": row["attempted"],
                         "reason": row.get("issue") or (None if row["attempted"] else "target_not_used"),
                         "requests": row["requests"], "input_tokens": sum((r.get("units") or {}).get("input", 0) for r in ledger),
                         "cached_tokens": sum((r.get("units") or {}).get("read", 0) for r in ledger),
                         "output_tokens": sum((r.get("units") or {}).get("output", 0) for r in ledger),
                         "cost_usd": sum(r.get("costUSD") or 0 for r in ledger), "reply_kb": row["replyKB"],
                         "elapsed_ms": row["elapsedMs"], "artifact_hash": row.get("artifactHash")})
    return measures


def write_peer_report(output, counts, rows, model_rows):
    local = defaultdict(list)
    for row in rows:
        local[row["group"], row["tool"]].append(row)
    models = defaultdict(list)
    for row in model_rows:
        models[row["group"], row["tool"]].append(row)
    dollars = chr(36)
    lines = [
        "# 同类工具对照与淘汰",
        "",
        f"同题实测覆盖 **{counts['tools_total']} 个不同工具**。本机 {counts['local_groups']} 组、"
        f"{counts['local_tools']} 个工具，共 {counts['local_runs']} 次执行。每个业务用例在两个独立工作区复测，按独立预期核对输出。",
        f"Luna 使用同一提示及验收规则对比 {counts['luna_tools']} 个候选，"
        f"{counts['luna_passed']}/{counts['luna_verified']} 次实际使用候选的会话通过。"
        f"另有 {counts['luna_runs'] - counts['luna_verified']} 次会话缺少已核验的目标调用证据，开销照实计入。",
        f"本轮追加 {counts['requests']} 条生成请求，核算 {dollars}{counts['cost_usd']:.6f}。"
        f"两轮合计 {counts['combined_requests']} 条，核算 {dollars}{counts['combined_cost_usd']:.6f}。",
        "",
        "## 同题差异",
        "",
        "| 任务 | 候选 | 通过 | 返回量中位数 |",
        "|---|---|---:|---:|",
    ]
    for task in ("csv.rows", "subtitle.overlaps", "markdown.heading_count", "filesystem.text_read"):
        for (group, tool), batch in sorted(local.items()):
            if group != task:
                continue
            returned = median(row["reply_kb"] + row["readback_kb"] for row in batch)
            lines.append(f"| {task} | {tool.split(':', 1)[1]} | {sum(row['passed'] for row in batch)}/{len(batch)} | {returned:.3f} KB |")
    lines += [
        "",
        "表中开销包含实际读回。",
        "",
        "| Luna 任务 | 候选 | 通过 | 输入 token | 核算费用 |",
        "|---|---|---:|---:|---:|",
    ]
    for (group, tool), batch in sorted(models.items()):
        if group not in ("markdown.html", "mermaid.flowchart", "video.trim"):
            continue
        verified = [row for row in batch if row["valid"]]
        if len(verified) != 2:
            continue
        lines.append(f"| {group} | {tool.split(':', 1)[1]} | {sum(row['passed'] for row in verified)}/2 | "
                     f"{sum(row['input_tokens'] for row in verified):,} | {dollars}{sum(row['cost_usd'] for row in verified):.6f} |")
    lines += ["", "表中 Luna 汇总只比较两个相同用例都有目标调用证据的候选。", "",
              "## 清理结果", ""]
    for decision in counts["removals"]:
        lines.append(f"- `{decision['key']}` → `{decision['replacement']}`，状态 `{decision['state']}`。")
    lines += [
        "",
        "文件读取的旧入口标记为弃用，和保留入口共用同一个处理函数，18 个对照结果逐项相同。",
        "窄用途字幕检测在两处独立工作区重复漏报嵌套区间。保留的路径读取完整字幕时段再判断重叠。",
        "`subtitle.validate_srt` 还有时长和末尾时间等独立检查。`markdown.outline` 可返回高于四级的标题级别和标题文本。两项保留并记录失效用例。",
        "",
        "清理作用于 Hub 活动目录。SQLite 的 `peer_cases` 保存逐项证据，`peer_replacements` 保存实际清理状态和替代项。",
        "",
    ]
    (output / "report.md").write_text("\n".join(lines), encoding="utf-8")


def publish(output, source, node, runtime, luna, apply):
    rows = load_lines(output / "cases.ndjson")
    details = json.loads((output / "summary.json").read_text(encoding="utf-8"))
    arms, wires, paid = gather_paid(luna, None)
    matrix = json.loads((luna / "matrix.json").read_text(encoding="utf-8"))
    model_rows = luna_summary(arms, wires, matrix)
    aggregate_requests = paid["budget"]["requests"] + paid["previous"]["requests"]
    aggregate_cost = paid["budget"]["settledCostUSD"] + paid["previous"]["settledCostUSD"]
    if aggregate_requests > 450 or aggregate_cost + paid["budget"]["heldUSD"] > 20:
        raise ValueError("Comparison did not respect the existing shared budget")
    ready = output / "tool-quality.sqlite"
    if ready.exists():
        raise FileExistsError(ready)
    with closing(connect(source)) as original, closing(connect(ready, False)) as db:
        original.backup(db)
        versions = {row["tool_key"]: row for row in db.execute("""
            SELECT c.*,i.schema_json,i.description FROM current_tool_quality c JOIN inventory i USING(run_id,tool_key,tool_version)
        """)}
        inventory, dependencies = current_catalogue(db, node, output)
        for key in {row["tool"] for row in rows + model_rows}:
            if inventory[key]["version"] != versions[key]["tool_version"]:
                raise ValueError(f"Tool version changed during the peer trial: {key}")
        proposed = replacements(rows, details, versions, runtime)
        manifest = ROOT / MANIFEST
        before = json.loads(manifest.read_text(encoding="utf-8")) if manifest.is_file() else {"version": 1, "tools": []}
        retired = {row["key"]: row for row in before["tools"]}
        decisions = selected([{"tool_key": d["key"], "tool_version": versions[d["key"]]["tool_version"], "upper_score": None}
                              for d in proposed], inventory, dependencies, retired)
        if any(retirement["replacement"] in retired or retirement["replacement"] in decisions for retirement in proposed):
            raise ValueError("A replacement must remain independently callable")
        audit = "peer-" + digest(output / "cases.ndjson")[:16]
        db.executescript(SCHEMA)
        with db:
            for scope, trials in [("stdio", rows), ("luna", model_rows)]:
                for row in trials:
                    version = versions[row["tool"]]
                    scenario = f"{row['repeat']}:{row['variant']}" if scope == "stdio" else row["case"]
                    db.execute("INSERT INTO peer_cases VALUES (?,?,?,?,?,?,?,?,?)",
                               (version["run_id"], row["tool"], version["tool_version"], scope, row["group"],
                                scenario, row["valid"], row["passed"], json_text(row)))
        if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok" or db.execute("PRAGMA foreign_key_check").fetchone():
            raise ValueError("Peer database verification failed")
        if apply and host_active(REPO):
            for row in decisions.values():
                if row["state"] == "ready":
                    row["state"] = "active_host"
        elif apply:
            for proof in proposed:
                decision = decisions[proof["key"]]
                if decision["state"] != "ready":
                    continue
                retired[proof["key"]] = {"key": proof["key"], "toolVersion": decision["toolVersion"],
                    "assessment": audit, "replacement": proof["replacement"], "reason": proof["reason"]}
                decision["state"] = "removed"
            after = {"version": 1, "tools": sorted(retired.values(), key=lambda row: row["key"])}
            if after != before:
                write_atomic(manifest, after)
        changes = []
        with db:
            for proof in proposed:
                row = proof | decisions[proof["key"]] | {"assessment": audit, "utc": now()}
                changes.append(row)
                db.execute("INSERT INTO peer_replacements VALUES (?,?,?,?,?)",
                           (row["key"], row["toolVersion"], row["replacement"], json_text(row), row["state"]))
    export_csv(output / "luna-peers.csv", model_rows, ["group", "variant", "tool", "case", "valid", "passed", "attempted",
        "artifact_ok", "reason", "requests", "input_tokens", "cached_tokens", "output_tokens", "cost_usd",
        "reply_kb", "elapsed_ms", "artifact_hash"])
    export_csv(output / "luna-requests.csv", [row | (row.get("units") or {}) for row in wires], ["tool", "case", "request",
        "actualModel", "status", "sent", "reasoningEffort", "outputLimit", "requestKB", "input", "read", "write30m", "output",
        "reasoning", "costUSD", "reserveUSD", "durationMs", "terminal"])
    counts = {"local_tools": details["tools"], "local_groups": details["groups"], "local_runs": details["runs"],
              "luna_tools": len({r["tool"] for r in model_rows if r["valid"]}), "luna_runs": len(model_rows),
              "luna_verified": sum(r["valid"] for r in model_rows), "luna_passed": sum(r["passed"] for r in model_rows),
              "tools_total": len({r["tool"] for r in rows + model_rows if r["valid"]}),
              "requests": paid["budget"]["requests"], "cost_usd": paid["budget"]["settledCostUSD"],
              "combined_requests": aggregate_requests, "combined_cost_usd": aggregate_cost,
              "removals": changes}
    write_atomic(output / "review.json", counts)
    write_peer_report(output, counts, rows, model_rows)
    print(json_text(counts), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--node", required=True, type=Path)
    parser.add_argument("--filesystem", required=True, type=Path)
    parser.add_argument("--luna", required=True, type=Path)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    with catalogue_lock(ROOT):
        publish(args.output.resolve(strict=True), args.source.resolve(strict=True),
                args.node.resolve(strict=True), args.filesystem.resolve(strict=True),
                args.luna.resolve(strict=True), args.apply)

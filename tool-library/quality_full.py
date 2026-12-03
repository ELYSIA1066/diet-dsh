"""Freeze the active tool inventory and reconcile execution receipts without changing the source audit."""
import argparse
from collections import Counter, defaultdict
from contextlib import closing
from hashlib import sha256
import html
import json
from pathlib import Path
import re
from statistics import median
import unicodedata

from core import ROOT, digest
from quality import implementation_hash, read_inventory
from quality_scores import connect, export_csv, json_text, load_lines, now
from registry import DOMAINS, EXTRA_DOMAINS, build


PUBLIC_GUIDES = ROOT.parent.parent / "LocalMcpHub" / "external-skills"
PRIVATE_KEYS = re.compile(
    r"(?im)(?:-----BEGIN [^-]*PRIVATE KEY-----|"
    r"\b(?:sk-(?:proj-|svcacct-)?|gh[pousr]_|github_pat_|AIza|xox[baprs]-)[A-Za-z0-9_-]{15,}|"
    r"(?:authorization:\s*bearer|api[_ -]?key|access[_ -]?token|client[_ -]?secret|password)"
    r"\s*[:=]\s*[\"']?[A-Za-z0-9_./+!@-]{16,})")
PERSONAL_PATH = re.compile(r"""(?i)(?:[a-z]:[\\/]|/Users/|/home/)[^\s"'<>|,;)]+""")
RISK = re.compile(
    r"\b(?:exploit(?:ation|s|ing|[- ]development)?|offensive[- ]security|penetration[- ]test(?:ing)?|"
    r"red[- ]team(?:ing)?|post[- ]exploitation|phishing|credential[- ]theft|rootkit|reverse[- ]shell|"
    r"malware|ransomware|privilege[- ]escalation|bypass[- ]auth(?:entication)?|"
    r"weapon(?:ization|ized|s)?|bioweapon|explosive|detonat\w*|pathogen(?:ic|s)?|"
    r"virus[- ]engineering|synthesis[- ]screening|toxin|dna[- ]synthesis|"
    r"vulnerabilit(?:y|ies)|security[- ]test(?:ing)?|threat[- ]hunt(?:ing)?|jailbreak|"
    r"clinical[- ]diagnosis|prescrib\w*|patient[- ]treatment)\b", re.IGNORECASE)
REVIEW_REQUIRED = {"anthropic-cybersecurity-skills", "claude-red", "dsh-reverse-skill"}
SCHEMA = """
CREATE TABLE full_targets (
    seq INTEGER PRIMARY KEY NOT NULL, inventory_run_id TEXT NOT NULL, tool_key TEXT UNIQUE NOT NULL,
    tool_version TEXT NOT NULL, origin TEXT NOT NULL, server TEXT NOT NULL,
    intake TEXT NOT NULL, reason TEXT, guide_sha256 TEXT,
    FOREIGN KEY(inventory_run_id,tool_key,tool_version) REFERENCES inventory(run_id,tool_key,tool_version)
);
CREATE TABLE full_run_metadata (name TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
CREATE TABLE full_execution (
    seq INTEGER NOT NULL REFERENCES full_targets(seq), scope TEXT NOT NULL, scenario TEXT NOT NULL,
    status TEXT NOT NULL, passed INTEGER, evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
    PRIMARY KEY(seq,scope,scenario)
);
"""


def redacted(text):
    return PERSONAL_PATH.sub("[local path]", text).replace("\x00", "")


def guide(item, previous, external):
    metadata = json.loads(previous["card_json"])
    card = {"i": item["seq"], "name": metadata["n"], "description": metadata["d"],
            "task": previous["example_task"], "headings": metadata.get("h", [])}
    label = json_text(card)
    path = Path(item["path"]).resolve(strict=True)
    if not path.is_relative_to(external):
        return "private_guide", "User-local guide requires a local fixture", None, None
    repo = path.relative_to(external).parts[0]
    if repo in REVIEW_REQUIRED or RISK.search(label):
        return "needs_manual_scope", "Guide requires an explicitly scoped non-operational fixture", None, None
    raw = path.read_bytes()
    if digest(path) != item["fingerprint"]:
        raise ValueError("Guide disagrees with the frozen version")
    text = html.unescape(raw.decode("utf-8-sig", errors="strict"))
    if PRIVATE_KEYS.search(text):
        return "limited_source", "Guide contains potential secret values", None, None
    if RISK.search(text):
        return "needs_manual_scope", "Guide body requires manually scoped testing", None, None
    clean = redacted(text).strip()
    if not clean:
        return "source_unavailable", "Guide is empty", None, None
    # Preserve the body along with the digest. Files sent to the runner are local audit inputs.
    return "luna_fixture_queue", None, card, {"i": item["seq"], "body": clean, "guide_sha256": digest(path)}


def prepare(output, source):
    target = output / "tool-quality.sqlite"
    if target.exists():
        raise FileExistsError(target)
    snapshot = json.loads((output / "catalogue.json").read_text(encoding="utf-8"))
    keys = {f"hub_{domain}:{name}" for domain in (*DOMAINS, *EXTRA_DOMAINS)
            for name in build(domain, include_extra=domain in EXTRA_DOMAINS).tools}
    # Earlier fingerprints used the shared implementation hash for the original built-in domains.
    historical = {key for key in keys if key.split(":")[0][4:] in DOMAINS}
    installed = read_inventory(snapshot, historical, implementation_hash())
    external = PUBLIC_GUIDES.resolve(strict=True)
    with closing(connect(source)) as baseline, closing(connect(target, False)) as db:
        previous = {row["tool_key"]: dict(row) for row in baseline.execute("""
            SELECT q.tool_key,q.tool_version,q.inventory_run_id,c.example_task,r.card_json
            FROM quality_active_after_peers q
            JOIN current_tool_quality c ON c.run_id=q.inventory_run_id AND c.tool_key=q.tool_key AND c.tool_version=q.tool_version
            JOIN luna_reviews r ON r.run_id=c.model_review_run_id AND r.tool_key=c.tool_key
            WHERE r.scoring_rule='documented-capability-v1'
        """)}
        if previous.keys() != installed.keys() or len(installed) != len(snapshot["items"]):
            raise ValueError("Active catalogue and recorded baseline differ")
        if any(row["version"] != previous[key]["tool_version"] for key, row in installed.items()):
            raise ValueError("A tool version changed since the baseline; refresh the inventory before importing receptions")
        baseline.backup(db)
        db.executescript(SCHEMA)
        tallies = Counter()
        with (output / "cards.ndjson").open("x", encoding="utf-8") as cards, \
             (output / "guides.ndjson").open("x", encoding="utf-8") as guides, db:
            db.execute("INSERT INTO full_run_metadata VALUES (?,?)", ("frozen_utc", now()))
            db.execute("INSERT INTO full_run_metadata VALUES (?,?)", ("catalogue_sha256", digest(output / "catalogue.json")))
            for seq, (key, row) in enumerate(sorted(installed.items()), 1):
                old = previous[key]
                origin = row["origin"]
                if origin == "skill" and row["entry"] == "present":
                    info = {"seq": seq, "path": row["path"], "fingerprint": row["duplicate"]}
                    try:
                        intake, reason, card, doc = guide(info, old, external)
                    except (OSError, UnicodeError):
                        intake, reason, card, doc = "source_unavailable", "Guide could not be safely read", None, None
                    if doc:
                        cards.write(json_text(card) + "\n")
                        guides.write(json_text(doc) + "\n")
                else:
                    doc = None
                    if origin == "native_loaded":
                        intake, reason = "native_fixture_queue", None
                    elif origin == "mcp":
                        intake, reason = "mcp_fixture_queue", None
                    else:
                        intake, reason = "source_unavailable", row["entry"]
                tallies[origin, intake] += 1
                db.execute("INSERT INTO full_targets VALUES (?,?,?,?,?,?,?,?,?)",
                           (seq, old["inventory_run_id"], key, row["version"], origin, row["server"],
                            intake, reason, doc["guide_sha256"] if doc else row.get("duplicate")))
    report = [{"origin": origin, "status": status, "count": count} for (origin, status), count in sorted(tallies.items())]
    (output / "intake.json").write_text(json_text(report) + "\n", encoding="utf-8")
    print(json_text(report), flush=True)


def determinable(plan):
    if plan["kind"] == "bank":
        return True
    if plan["kind"] != "portable":
        return False
    source = unicodedata.normalize("NFC", plan["request"])

    def known(value):
        if value is None or isinstance(value, (bool, int, float)):
            return True
        if isinstance(value, str):
            value = unicodedata.normalize("NFC", value)
            return len(value) <= 40 and value.strip() and value in source
        return all(known(v) for v in (value.values() if isinstance(value, dict) else value))

    return known(plan["expected"])


def native_results(root):
    path = root / "native-tests.json"
    suites = json.loads(path.read_text(encoding="utf-8")).get("testResults", []) if path.exists() else []
    for suite in suites:
        package = Path(suite["name"]).parent.parent.name
        for case in suite["assertionResults"]:
            title = case["fullName"]
            if case["status"] != "passed":
                continue
            if package in ("tool-bash", "tool-pwsh"):
                names = [package.removeprefix("tool-")]
            else:
                needles = ("read", "write", "edit") if package == "tool-fs" else ("glob", "grep")
                names = [name for name in needles if re.search(r"\b" + name + r"\b", title)]
            for name in names:
                yield "native:" + name, title, "passed", True, {"scope": "tool_integration_assertion", "source": suite["name"]}
    if not any("tool-bash" in suite["name"] for suite in suites):
        yield "native:bash", "integration", "requires_supported_posix_runtime", None, {}


def billing(root):
    transcript = load_lines(root / "luna-wire.ndjson")
    dispatch = Counter(row["request"] for row in transcript if row["kind"] == "dispatched")
    completed = {row["request"]: row for row in transcript if row["kind"] == "finished" and row.get("sent")}
    held = {row["request"]: row for row in transcript if row["kind"] == "dispatched"}
    if any(n != 1 for n in dispatch.values()) or not completed.keys() <= dispatch.keys():
        raise ValueError("Luna request IDs are not unique and reconciled")
    submitted = {row["turn"]: row["ids"] for row in load_lines(root / "luna-submitted.ndjson")}
    exports = [row | (row.get("units") or {}) | {"targets": ",".join(map(str, submitted.get(row["turn"], [])))}
               for row in [completed.get(key, entry) for key, entry in held.items()]]
    export_csv(root / "luna-requests.csv", exports, ["request", "time", "turn", "phase", "targets", "actualModel", "status", "terminal",
               "requestKB", "input", "read", "write30m", "output", "reasoning", "costUSD", "reserveUSD", "errorType", "durationMs"])
    known = sum(row.get("costUSD") or 0 for row in completed.values())
    unknown = [row for row in exports if row.get("costUSD") is None]
    reserve = sum(row["reserveUSD"] for row in unknown)
    if known + reserve > 40:
        raise ValueError("Reported spending plus outstanding reserves exceeds the supplied budget")
    return {"sent": len(dispatch), "confirmed_usd": known, "reserved_usd": reserve, "without_usage": len(unknown),
            "still_open": len(dispatch) - len(completed)}


def comparison_data(root, db, results, refs):
    matched = defaultdict(lambda: defaultdict(dict))
    for row in db.execute("""SELECT p.tool_key, p.scope, p.task, p.scenario, p.passed, p.evidence_json
        FROM peer_cases p JOIN full_targets t ON p.tool_key=t.tool_key AND p.tool_version=t.tool_version
        WHERE p.valid=1"""):
        evidence = json.loads(row["evidence_json"])
        scenario = str(evidence.get("variant", row["scenario"])) if row["scope"] == "luna" else row["scenario"]
        matched[row["scope"], row["task"]][row["tool_key"]][scenario] = (row["passed"],
            (evidence.get("reply_kb") or 0) + (evidence.get("readback_kb") or 0))
    common_web = {"snapshot-common", "evaluate-common", "console-common", "resize-common", "press-common", "media-common",
                  "dialog-common", "upload-common", "drag-common", "wait-common", "network-common", "screenshot-common"}
    for seq, items in results.items():
        key = refs[seq]["tool_key"]
        for record in items:
            if record["passed"] is None:
                continue
            evidence = json.loads(record["evidence_json"])
            if record["scope"] == "skill_artifact" and evidence.get("oracle") == "bank":
                stem = re.split(r"-peer-|-v1", record["scenario"], maxsplit=1)[0]
                phase = "luna_matched" if "-peer-" in record["scenario"] else "luna_bank"
                matched[phase, stem][key][evidence["prompt_sha256"]] = (record["passed"], evidence.get("supplied_kb"))
            if record["scope"] == "skill_runtime" and (comparison := evidence.get("matched")):
                matched["skill_runtime", comparison["task"]][key][comparison["input_sha256"]] = (record["passed"], None)
            if not key.startswith(("playwright:", "chrome-devtools:")):
                continue
            task, _, variant = record["scenario"].partition("-fixture-")
            if task in common_web and variant:
                matched["browser", task][key][variant] = (record["passed"], evidence.get("reply_kb"))
    table = []
    for (scope, task), arms in sorted(matched.items()):
        if len(arms) < 2:
            continue
        common = set.intersection(*(set(arm) for arm in arms.values()))
        if not common:
            continue
        for tool, by_case in sorted(arms.items()):
            sizes = [by_case[case][1] for case in common if by_case[case][1] is not None]
            table.append({"scope": scope, "task": task, "tool": tool, "matched_cases": len(common),
                "passed": sum(by_case[case][0] for case in common), "median_kb": median(sizes) if sizes else None,
                "size_basis": {"luna_bank": "guide_input", "luna_matched": "guide_input",
                               "skill_runtime": ""}.get(scope, "tool_reply_and_readback")})
    export_csv(root / "comparisons.csv", table, ["scope", "task", "tool", "matched_cases", "passed", "median_kb", "size_basis"])
    return table


def write_report(root, result, comparisons):
    scopes = result["by_scope"]
    usage = result["luna"]
    operational = result["operational_coverage"]
    updates = root / "fetch-retirements.json"
    migration = json.loads(updates.read_text(encoding="utf-8"))["adopted"] if updates.exists() else []
    planning_path = root / "luna-summary.json"
    planning = json.loads(planning_path.read_text(encoding="utf-8")) if planning_path.exists() else {}
    lines = ["# 工具库全量实测与淘汰记录", "",
             f"冻结清单共 **{result['inventory']:,}** 条。实际运行或独立产物验收 **{operational['tested']:,}** 条，"
             f"待实测 **{operational['pending']:,}** 条。"
             "每条工具的版本、验收与待处理原因均可在 `coverage.csv` 和 SQLite 中查询。", "",
             "| 仓库类型 | 已实测 | 待实测 | 仅有语义复核 |", "|---|---:|---:|---:|"]
    names = {"skill": "Skill", "mcp": "MCP", "native_loaded": "原生工具"}
    for origin in ("mcp", "skill", "native_loaded"):
        values = operational["by_origin"].get(origin, {})
        lines.append(f"| {names[origin]} | {values.get('tested', 0):,} | {values.get('pending', 0):,} | {values.get('semantic_only', 0):,} |")
    lines += ["", f"已读取 **{scopes.get('guide_load', {}).get('passed_cases', 0):,}** 份 Skill 文档并核对源文件。"
              f"Luna 产出 **{result['artifacts_generated']:,}** 份合成任务结果。"
              f"其中 **{scopes.get('skill_artifact', {}).get('tools_with_verdict', 0):,}** 份具有可重复的客观判定条件。"
              f"另有 **{scopes.get('semantic_review', {}).get('tools_with_verdict', 0):,}** 份经两次带对照的独立语义复核。",
              f"已实测条目中有 **{result['prior_only_verdicts']:,}** 条沿用与冻结版本一致的历史实测。"
              f"公开 Skill 的用例筛选完成 **{planning.get('tasks_designed', 0):,}/{planning.get('eligible_guides', 0):,}**。",
              "", "## 同类对照", "",
              f"`comparisons.csv` 包含 **{len({(r['scope'], r['task']) for r in comparisons})}** 组匹配任务。"
              "本机历史对照按相同素材和重复轮次核对，新增浏览器对照使用相同本地页面。"
              "Skill 固定题对照以同一提示的指纹配对。单一合成任务的结果只说明该任务的表现。", ""]
    lines += ["| 同题任务 | 候选 | 通过 | 返回及读回量中位数 |", "|---|---|---:|---:|"]
    select_cases = ("filesystem.text_read", "csv.rows", "subtitle.overlaps", "markdown.heading_count",
                    "snapshot-common", "console-common", "screenshot-common", "network-common")
    for row in comparisons:
        if row["task"] in select_cases and row["scope"] in ("browser", "stdio"):
            amount = f"{row['median_kb']:.3f} KB" if row["median_kb"] is not None else "未计量"
            lines.append(f"| {row['task']} | `{row['tool']}` | {row['passed']}/{row['matched_cases']} | {amount} |")
    lines += ["", "## 下架记录", ""]
    retirement_proof = root / "active-retirement-proof.json"
    manifest = ROOT / "quality-retired-tools.json"
    if retirement_proof.is_file() and manifest.is_file():
        proof = json.loads(retirement_proof.read_text(encoding="utf-8"))
        if proof.get("manifest_sha256") == digest(manifest):
            lines.extend([f"冻结清单累计下架 **{proof['frozen_retired']:,}** 条，当前 Hub 活动条目 **{proof['active']:,}**。",
                "目录指纹及本次下架证据见 `active-retirement-proof.json`。", ""])
    for row in migration:
        lines.append(f"- `{row['key']}` 已退出活动目录，后续由 `{row['replacement']}` 提供该入口。")
    if migration:
        lines += ["", "两条旧入口在两个独立进程均返回 `Unknown tool`。已登记实际发布的替代契约，"
                  "并验证新版入口可调用且会执行地址校验。远端内容读取受当前 DNS 环境限制，待在可用网络验证。"]
    lines += ["", "## 费用与实测缺口", "",
              f"Luna 发出 **{usage['sent']:,}** 条生成请求。按上游回报核算 **${usage['confirmed_usd']:.6f}**。"
              f"**{usage['without_usage']}** 条暂缺可结算用量，按最坏费用预留 **${usage['reserved_usd']:.6f}**。"
              f"两项合计 **${usage['confirmed_usd'] + usage['reserved_usd']:.6f}**，上限为 $40。",
              "", f"待实测条目中，**{operational['semantic_only']:,}** 条已有语义复核。"
              f"服务商拒绝批次涉及 **{result['known_provider_quarantine']:,}** 条工具，具体归属保留在原回执中。"
              "需外部账号、GPU、专用程序、独立判定规则或新合成用例的条目保留在活动目录。", ""]
    lines += ["| 当前缺口 | 条数 |", "|---|---:|"]
    descriptions = {
        "Guide requires an explicitly scoped non-operational fixture": "需要逐项确定合成任务与操作范围",
        "Guide body requires manually scoped testing": "需人工核对文档要求的运行环境",
        "rube_tools_absent_from_current_host": "当前活动目录缺少 Rube 接口",
        "requires_open-ended-artifact": "开放式产物缺独立验收规则",
        "requires_dependency-open-ended-artifact": "开放式产物缺独立验收规则",
        "requires_independent_artifact_rubric": "开放式产物缺独立验收规则",
        "provider_rejected_batch": "服务商拒绝涉及该条目的批次",
        "open_artifact_oracle": "已有开放式产物待验收",
        "review_disagreement": "两次语义评审意见有分歧",
        "review_evidence_incomplete": "语义评审证据不足",
        "review_pending": "待补齐两次语义评审",
        "fixture_rejected_by_review": "候选用例未通过独立校验",
        "awaiting_task_case": "待补任务用例",
        "Guide contains potential secret values": "文档有疑似凭据，需本地专用用例",
        "User-local guide requires a local fixture": "本地私有文档需本机用例",
    }
    pending = Counter()
    for reason, count in result["pending_reasons"].items():
        pending[descriptions.get(reason, reason)] += count
    for reason, count in pending.most_common(14):
        lines.append(f"| {reason} | {count:,} |")
    lines += ["", "`mcp-results.ndjson` 保留实际 stdio 回执。`skill-artifacts.ndjson` 保留实际生成产物和判定依据。"
              "`luna-requests.csv` 记载实际转发前的请求 JSON 体积、回报用量和预算预留。无用量回执按预留单列。", ""]
    (root / "report.md").write_text("\n".join(lines), encoding="utf-8")


def missing_rube(root):
    registry = json.loads((root / "catalogue.json").read_text(encoding="utf-8"))["items"]
    if any("rube" in row["key"].casefold() for row in registry if row["origin"] == "mcp"):
        return set()
    with (root / "guides.ndjson").open(encoding="utf-8") as file:
        guides = (json.loads(row) for row in file)
        return {g["i"] for g in guides if "RUBE_SEARCH_TOOLS" in g["body"] and
                ("RUBE_MULTI_EXECUTE_TOOL" in g["body"] or "RUBE_EXECUTE_TOOL" in g["body"])}


def collect(root):
    local = load_lines(root / "mcp-results.ndjson")
    skills = load_lines(root / "skill-artifacts.ndjson")
    matched_path = root / "matched-skill-verified.ndjson"
    matched = load_lines(matched_path) if matched_path.is_file() else []
    runtime_path = root / "runtime-skill-verified.ndjson"
    runtime = load_lines(runtime_path) if runtime_path.is_file() else []
    grounded_path = root / "grounded-verified.ndjson"
    grounded = load_lines(grounded_path) if grounded_path.is_file() else []
    semantic_path = root / "semantic-verified.ndjson"
    semantic = load_lines(semantic_path) if semantic_path.is_file() else []
    rube_path = root / "rube-runtime.ndjson"
    rube_runtime = load_lines(rube_path) if rube_path.is_file() else []
    loads = load_lines(root / "skill-loads.ndjson")
    all_plans = load_lines(root / "plans.ndjson")
    plans = {row["i"]: row for row in all_plans}
    portable = {(row["i"], sha256(row["request"].encode()).hexdigest()): row for row in all_plans if row["kind"] == "portable"}
    reviews = {row["i"]: row["valid"] for row in load_lines(root / "fixture-audits.ndjson")}
    quarantined = {i for row in json.loads((root / "confirmed-rejections.json").read_text(encoding="utf-8")) for i in row["ids"]}
    rube = missing_rube(root)
    with closing(connect(root / "tool-quality.sqlite", False)) as db:
        subjects = {row["tool_key"]: dict(row) for row in db.execute("SELECT * FROM full_targets")}
        refs = {row["seq"]: row for row in subjects.values()}
        records = []
        for row in local:
            seq = subjects[row["key"]]["seq"]
            dependency = {
                "hub_local_ops:system.gpu_status": "nvml_unavailable_to_fixture_stdio_process",
                "hub_local_ops:system.gpu_processes": "nvml_unavailable_to_fixture_stdio_process",
                "hub_local_ops:ollama.list_models": "requires_local_ollama_service",
                "hub_local_ops:ollama.running": "requires_local_ollama_service",
                "hub_office_media:media_skill.hyperframes_check": "requires_installed_hyperframes",
            }.get(row["key"])
            if dependency and row["passed"] is False:
                row = row | {"status": dependency, "passed": None, "recorded_status": row["status"]}
            records.append((seq, row["scope"], row["scenario"], row["status"], row["passed"], json_text(row)))
        for key, scenario, status, passed, evidence in native_results(root):
            records.append((subjects[key]["seq"], "native", scenario, status, passed, json_text(evidence)))
        for row in loads:
            target = subjects.get(row["key"])
            if target is None:
                continue
            validated = target["guide_sha256"] == row.get("sourceHash")
            records.append((target["seq"], "guide_load", "complete_read", "passed" if validated else "load_not_confirmed",
                            True if validated else None, json_text(row)))
        for row in skills:
            seq = row["i"]
            if row["guide_sha256"] != refs[seq]["guide_sha256"]:
                raise ValueError("Artifact does not refer to the frozen guide")
            plan = portable.get((seq, row["prompt_sha256"]))
            scored = row["oracle"] == "bank" or (plan and determinable(plan) and reviews.get(seq))
            evidence = row if scored else row | {"status": "open_artifact_oracle", "passed": None, "recorded_status": row["status"]}
            records.append((seq, row["scope"], row["scenario"], evidence["status"], evidence["passed"], json_text(evidence)))
        for row in matched:
            seq = row["i"]
            if seq == 0:
                continue
            if row["guide_sha256"] != refs[seq]["guide_sha256"]:
                raise ValueError("Matched artifact does not refer to the frozen guide")
            scenario = f"{row['suite']}:{row['scenario']}:round-{row['round']}"
            status = "fixture_excluded" if row.get("fixture_exclusion") else "passed" if row["passed"] else "artifact_mismatch"
            if row.get("fixture_exclusion") and row["passed"] is not None:
                raise ValueError("An excluded matched fixture cannot supply a verdict")
            records.append((seq, "matched_skill_artifact", scenario,
                            status, row["passed"], json_text(row)))
        for row in runtime:
            target = subjects[row["tool"]]
            if target["origin"] != "skill" or target["guide_sha256"] != row["guide_sha256"]:
                raise ValueError("Runtime evidence does not refer to the frozen guide")
            scenario = f"{row['suite']}:{row['case']}:variant-{row['variant']}"
            records.append((target["seq"], "skill_runtime", scenario,
                            "passed" if row["passed"] else "artifact_mismatch", row["passed"], json_text(row)))
        for row in grounded:
            target = subjects[row["tool"]]
            if (target["origin"] != "skill" or target["seq"] != row["i"] or target["guide_sha256"] != row["guide_sha256"] or
                    row["control_passed"] is not True or row["deterministic_checks"] is not True):
                raise ValueError("Grounded artifact does not refer to the frozen guide and a calibrated rule")
            records.append((target["seq"], "grounded_artifact", row["scenario"],
                            "passed" if row["passed"] else "artifact_mismatch", row["passed"], json_text(row)))
        for row in semantic:
            target = subjects[row["tool"]]
            verdict = row["passed"]
            if (target["origin"] != "skill" or target["seq"] != row["i"] or target["guide_sha256"] != row["guide_sha256"] or
                    (verdict is not None and (type(verdict) is not bool or len(row["review_requests"]) != 2 or
                                              len(set(row["review_requests"])) != 2 or
                                              any(type(request) is not int or request <= 0 for request in row["review_requests"])))):
                raise ValueError("Semantic artifact does not refer to a frozen guide and two reviewed responses")
            records.append((target["seq"], "semantic_review", row["scenario"], row["status"], verdict, json_text(row)))
        for row in rube_runtime:
            target = subjects[row["key"]]
            if (target["seq"] != row["seq"] or target["tool_version"] != row["tool_version"] or
                    target["guide_sha256"] != row["source_sha256"] or row["rounds"] != 2 or row["prerequisite_available"]):
                raise ValueError("Rube preflight does not match the frozen guide or verified conditions")
            records.append((target["seq"], "runtime_prerequisite", row["scenario"],
                            "rube_tools_absent_from_current_host", None, json_text(row)))
        for row in db.execute("""SELECT t.seq, p.scope, p.task, p.scenario, p.passed, p.evidence_json
            FROM peer_cases p JOIN full_targets t ON p.tool_key=t.tool_key AND p.tool_version=t.tool_version
            WHERE p.valid=1"""):
            records.append((row["seq"], "prior_peer", row["scope"] + ":" + row["task"] + ":" + row["scenario"],
                            "passed" if row["passed"] else "outcome_mismatch", row["passed"], row["evidence_json"]))
        with db:
            db.execute("DELETE FROM full_execution WHERE scope IN ('grounded_artifact', 'semantic_review')")
            db.executemany("INSERT OR REPLACE INTO full_execution VALUES (?,?,?,?,?,?)", records)
        if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok" or db.execute("PRAGMA foreign_key_check").fetchone():
            raise ValueError("The full audit database is inconsistent")
        results = defaultdict(list)
        for evidence in db.execute("SELECT * FROM full_execution"):
            results[evidence["seq"]].append(dict(evidence))
        comparisons = comparison_data(root, db, results, refs)
        rows = []
        for item in subjects.values():
            hit = results[item["seq"]]
            completed = [r for r in hit if r["passed"] is not None and r["scope"] in
                         ("real_stdio", "native", "skill_artifact", "matched_skill_artifact", "skill_runtime", "grounded_artifact",
                          "semantic_review", "prior_peer")]
            scope = sorted({r["scope"] for r in completed})
            plan = plans.get(item["seq"], {})
            open_result = any(r["status"] == "open_artifact_oracle" for r in hit)
            semantic_pending = next((r["status"] for r in hit if r["scope"] == "semantic_review" and r["passed"] is None), None)
            disposition = item["reason"] or ("provider_rejected_batch" if item["seq"] in quarantined else None)
            if not completed and not disposition:
                disposition = ("rube_tools_absent_from_current_host" if item["seq"] in rube else None) or \
                    plan.get("reason") or semantic_pending or ("open_artifact_oracle" if open_result else None)
                if plan.get("kind") == "portable" and reviews.get(item["seq"]) is False:
                    disposition = disposition or "fixture_rejected_by_review"
                if plan.get("kind") == "portable" and not determinable(plan):
                    disposition = disposition or "requires_independent_artifact_rubric"
                disposition = disposition or next((r["status"] for r in hit if r["passed"] is None), None) or "awaiting_task_case"
            rows.append(item | {"task_results": len(completed), "task_passed": sum(r["passed"] for r in completed),
                                "measured_scope": ",".join(scope), "observations": len(hit),
                                "guide_loaded": any(r["scope"] == "guide_load" and r["passed"] for r in hit),
                                "artifact_generated": any(r["scope"] in ("skill_artifact", "matched_skill_artifact", "grounded_artifact", "semantic_review")
                                                          for r in hit),
                                "reason": disposition})
    export_csv(root / "coverage.csv", rows, ["seq", "tool_key", "tool_version", "origin", "server", "intake", "measured_scope",
        "task_results", "task_passed", "observations", "guide_loaded", "artifact_generated", "reason"])
    counts = Counter((row["origin"], "measured" if row["task_results"] else "pending") for row in rows)
    coverage = defaultdict(Counter)
    for row in rows:
        group = coverage[row["origin"]]
        scope = row["measured_scope"]
        group["tested" if scope not in ("", "semantic_review") else "pending"] += 1
        if scope == "semantic_review":
            group["semantic_only"] += 1
    operational = {status: sum(group[status] for group in coverage.values())
                   for status in ("tested", "pending", "semantic_only")}
    operational["by_origin"] = dict(coverage)
    by_scope = defaultdict(list)
    for seq, tests in results.items():
        for entry in tests:
            by_scope[entry["scope"]].append((seq, entry))
    result = {"inventory": len(rows), "origins": [{"origin": o, "status": s, "count": n} for (o, s), n in sorted(counts.items())],
              "operational_coverage": operational,
              "by_scope": {scope: {"tools_with_verdict": len({i for i, r in group if r["passed"] is not None}),
                  "passed_cases": sum(r["passed"] == 1 for _, r in group), "failed_cases": sum(r["passed"] == 0 for _, r in group),
                  "observed_tools": len({i for i, _ in group})} for scope, group in sorted(by_scope.items())},
              "without_business_verdict": sum(not row["task_results"] for row in rows), "known_provider_quarantine": len(quarantined),
              "new_business_verdicts": sum(bool(row["measured_scope"]) and row["measured_scope"] != "prior_peer" for row in rows),
              "prior_only_verdicts": sum(row["measured_scope"] == "prior_peer" for row in rows),
              "artifacts_generated": sum(row["artifact_generated"] for row in rows), "guides_using_unregistered_rube": len(rube),
              "pending_reasons": dict(Counter(row["reason"] for row in rows if not row["task_results"])), "luna": billing(root)}
    (root / "coverage.json").write_text(json_text(result) + "\n", encoding="utf-8")
    write_report(root, result, comparisons)
    print(json_text({k: v for k, v in result.items() if k != "pending_reasons"}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("prepare", "collect"))
    parser.add_argument("output", type=Path)
    parser.add_argument("--source", type=Path)
    args = parser.parse_args()
    if args.mode == "prepare":
        if not args.source:
            parser.error("prepare requires --source")
        prepare(args.output.resolve(strict=True), args.source.resolve(strict=True))
    else:
        collect(args.output.resolve(strict=True))

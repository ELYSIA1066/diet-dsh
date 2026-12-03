"""Backend API, OpenAPI, auth/JWT/HMAC, cron/regex, SQL, network and log-trace tools."""
import base64
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import re
import shlex
import socket
import sqlite3
import ssl
import time
import uuid

from core import OUT, SRC, ToolError, array, choice, integer, obj, text


def _b64url_decode(segment):
    padded = segment + "=" * ((4 - len(segment) % 4) % 4)
    return base64.urlsafe_b64decode(padded.encode("ascii"))


def register_backend(c):
    # --- api.* ---
    def openapi_summary(w, a):
        spec = json.loads(w.read_text(a["src"]))
        endpoints = []
        for path, methods in (spec.get("paths") or {}).items():
            for method, op in methods.items():
                if method.lower() in ("get", "post", "put", "patch", "delete", "head", "options"):
                    endpoints.append({
                        "method": method.upper(),
                        "path": path,
                        "summary": (op.get("summary") or op.get("operationId") or "")[:120],
                        "tags": op.get("tags", []),
                    })
        return {"title": (spec.get("info") or {}).get("title"), "version": (spec.get("info") or {}).get("version"),
                "endpoint_count": len(endpoints), "endpoints": endpoints}

    c.add("api.openapi_summary", "Summarize endpoints, methods, tags, and metadata from an OpenAPI JSON spec",
          {"src": SRC}, openapi_summary, {"src": "openapi.json"}, lambda r, _w: "endpoints" in r)

    def openapi_diff(w, a):
        old = json.loads(w.read_text(a["old"]))
        new = json.loads(w.read_text(a["new"]))
        def keys(spec):
            return {f"{m.upper()} {p}" for p, ms in (spec.get("paths") or {}).items()
                    for m in ms if m.lower() in ("get", "post", "put", "patch", "delete", "head", "options")}
        k1, k2 = keys(old), keys(new)
        return {"added": sorted(k2 - k1), "removed_breaking": sorted(k1 - k2), "unchanged": len(k1 & k2)}

    c.add("api.openapi_diff", "Diff two OpenAPI JSON specs to highlight added and removed (breaking) endpoints",
          {"old": SRC, "new": SRC}, openapi_diff, {"old": "v1.json", "new": "v2.json"},
          lambda r, _w: "added" in r and "removed_breaking" in r)

    def curl_to_http(_w, a):
        tokens = shlex.split(a["command"])
        if not tokens or tokens[0] != "curl":
            raise ToolError("Command must start with curl")
        method, url, headers, data = None, None, {}, None
        i = 1
        while i < len(tokens):
            tok = tokens[i]
            if tok in ("-X", "--request") and i + 1 < len(tokens):
                method = tokens[i + 1].upper(); i += 2
            elif tok in ("-H", "--header") and i + 1 < len(tokens):
                if ":" in tokens[i + 1]:
                    k, v = tokens[i + 1].split(":", 1)
                    headers[k.strip()] = v.strip()
                i += 2
            elif tok in ("-d", "--data", "--data-raw", "--data-binary") and i + 1 < len(tokens):
                data = tokens[i + 1]; method = method or "POST"; i += 2
            elif tok.startswith(("http://", "https://")):
                url = tok; i += 1
            else:
                i += 1
        return {"method": method or "GET", "url": url, "headers": headers, "body": data}

    c.add("api.curl_to_http", "Parse a cURL command string into structured HTTP method, URL, headers, and body",
          {"command": text("cURL command string", maximum=4000)}, curl_to_http,
          {"command": "curl -X POST https://api.example.com/v1/items -H 'Content-Type: application/json' -d '{\"a\":1}'"},
          lambda r, _w: r.get("method") == "POST")

    # --- auth.* ---
    def jwt_decode(_w, a):
        parts = a["token"].strip().split(".")
        if len(parts) not in (2, 3):
            raise ToolError("Invalid JWT format")
        header = json.loads(_b64url_decode(parts[0]).decode("utf-8"))
        payload = json.loads(_b64url_decode(parts[1]).decode("utf-8"))
        exp = payload.get("exp")
        expired = isinstance(exp, (int, float)) and exp < time.time()
        return {"header": header, "payload": payload, "expired": expired}

    c.add("auth.jwt_decode", "Decode a JWT header and payload offline without verifying signature",
          {"token": text("JWT string", maximum=4000)}, jwt_decode,
          {"token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NSJ9.sig"},
          lambda r, _w: r.get("payload", {}).get("sub") == "12345")

    def hmac_sign(_w, a):
        digest_fn = getattr(hashlib, a.get("algorithm", "sha256"))
        sig = hmac.new(a["secret"].encode("utf-8"), a["payload"].encode("utf-8"), digest_fn).hexdigest()
        return {"algorithm": a.get("algorithm", "sha256"), "signature": sig}

    c.add("auth.hmac_sign", "Compute an HMAC-SHA256/SHA512 hex signature for webhook or API payload verification",
          {"secret": text("Secret key", maximum=1000), "payload": text("Payload body", maximum=16000), "algorithm": choice("sha256", "sha512")},
          hmac_sign, {"secret": "k", "payload": "hello", "algorithm": "sha256"},
          lambda r, _w: len(r.get("signature", "")) == 64, required=["secret", "payload"])

    def bcrypt_hash(_w, a):
        import bcrypt
        if a.get("verify_hash"):
            ok = bcrypt.checkpw(a["password"].encode("utf-8"), a["verify_hash"].encode("utf-8"))
            return {"valid": ok}
        hashed = bcrypt.hashpw(a["password"].encode("utf-8"), bcrypt.gensalt(rounds=a.get("rounds", 10))).decode("utf-8")
        return {"hash": hashed}

    c.add("auth.password_hash", "Hash a password or verify an existing bcrypt hash",
          {"password": text("Plaintext password", maximum=200), "verify_hash": text("Optional bcrypt hash to verify"), "rounds": integer(4, 14)},
          bcrypt_hash, {"password": "secret", "rounds": 4}, lambda r, _w: "hash" in r or "valid" in r, required=["password"])

    # --- env.* & ops.* ---
    def env_diff_keys(w, a):
        def keys(path):
            out = set()
            for line in w.read_text(path).splitlines():
                s = line.strip()
                if s and not s.startswith("#") and "=" in s:
                    out.add(s.split("=", 1)[0].strip())
            return out
        k1, k2 = keys(a["template"]), keys(a["actual"])
        return {"missing_in_actual": sorted(k1 - k2), "extra_in_actual": sorted(k2 - k1), "matched": len(k1 & k2)}

    c.add("env.diff_templates", "Compare key names between .env.example and .env without exposing secret values",
          {"template": SRC, "actual": SRC}, env_diff_keys, {"template": ".env.example", "actual": ".env"},
          lambda r, _w: "missing_in_actual" in r)

    def cron_explain(_w, a):
        fields = a["expression"].strip().split()
        if len(fields) != 5:
            raise ToolError("Cron expression must have 5 space-separated fields")
        names = ["minute", "hour", "day_of_month", "month", "day_of_week"]
        return {"fields": dict(zip(names, fields)), "summary": f"Runs at minute={fields[0]}, hour={fields[1]}, dom={fields[2]}, month={fields[3]}, dow={fields[4]}"}

    c.add("ops.cron_explain", "Parse and explain a standard 5-field cron expression",
          {"expression": text("5-field cron expression")}, cron_explain, {"expression": "*/15 9-18 * * 1-5"},
          lambda r, _w: r.get("fields", {}).get("minute") == "*/15")

    def regex_test(_w, a):
        flags = re.IGNORECASE if a.get("ignore_case") else 0
        pat = re.compile(a["pattern"], flags)
        results = []
        for sample in a["samples"]:
            m = pat.search(sample)
            results.append({"sample": sample, "matched": bool(m), "match": m.group(0) if m else None, "groups": list(m.groups()) if m else []})
        return {"results": results}

    c.add("ops.regex_test", "Test a regular expression against sample strings and inspect captured groups",
          {"pattern": text("Regex pattern", maximum=1000), "samples": array(text("Sample string", maximum=2000), 1, 50), "ignore_case": {"type": "boolean"}},
          regex_test, {"pattern": r"^v(\d+)\.(\d+)$", "samples": ["v1.2", "bad"]},
          lambda r, _w: r["results"][0]["matched"] is True and r["results"][1]["matched"] is False, required=["pattern", "samples"])

    def port_check(_w, a):
        host = a.get("host", "127.0.0.1")
        port = a["port"]
        t0 = time.perf_counter()
        try:
            with socket.create_connection((host, port), timeout=a.get("timeout", 2)):
                return {"host": host, "port": port, "open": True, "latency_ms": round((time.perf_counter() - t0) * 1000, 2)}
        except OSError as exc:
            return {"host": host, "port": port, "open": False, "error": str(exc)}

    c.add("ops.port_check", "Check whether a local or remote TCP host:port is listening",
          {"host": text("Hostname or IP, default 127.0.0.1"), "port": integer(1, 65535), "timeout": integer(1, 10)},
          port_check, {"host": "127.0.0.1", "port": 65535, "timeout": 1}, lambda r, _w: "open" in r, required=["port"])

    def dns_lookup(_w, a):
        t0 = time.perf_counter()
        infos = socket.getaddrinfo(a["host"], None)
        ips = sorted({info[4][0] for info in infos})
        return {"host": a["host"], "addresses": ips, "latency_ms": round((time.perf_counter() - t0) * 1000, 2)}

    c.add("ops.dns_lookup", "Resolve DNS A/AAAA addresses for a hostname",
          {"host": text("Hostname")}, dns_lookup, {"host": "localhost"}, lambda r, _w: len(r.get("addresses", [])) >= 1)

    def tls_cert_info(_w, a):
        ctx = ssl.create_default_context()
        with socket.create_connection((a["host"], a.get("port", 443)), timeout=5) as sock:
            with ctx.wrap_socket(sock, server_hostname=a["host"]) as ssock:
                cert = ssock.getpeercert()
        not_after = datetime.strptime(cert["notAfter"], "%b %d %H:%M:%S %Y %Z").replace(tzinfo=timezone.utc)
        days_left = (not_after - datetime.now(timezone.utc)).days
        return {"subject": dict(x[0] for x in cert.get("subject", [])),
                "issuer": dict(x[0] for x in cert.get("issuer", [])),
                "not_after": cert["notAfter"], "days_remaining": days_left}

    c.add("ops.tls_cert_info", "Inspect remote HTTPS TLS certificate subject, issuer, and days until expiry",
          {"host": text("Hostname"), "port": integer(1, 65535)}, tls_cert_info, {"host": "example.com"},
          lambda r, _w: "days_remaining" in r, required=["host"])

    def uuid_batch(_w, a):
        kind = a.get("kind", "uuid4")
        count = a.get("count", 5)
        if kind == "uuid4":
            items = [str(uuid.uuid4()) for _ in range(count)]
        else:
            items = [hashlib.sha256(uuid.uuid4().bytes).hexdigest()[:32] for _ in range(count)]
        return {"items": items}

    c.add("ops.uuid_batch", "Generate a batch of UUIDv4 or 32-char hex tokens",
          {"count": integer(1, 100), "kind": choice("uuid4", "hex32")},
          uuid_batch, {"count": 3, "kind": "uuid4"}, lambda r, _w: len(r.get("items", [])) == 3, required=[])

    # --- sql.* & db.* ---
    def sql_format(_w, a):
        keywords = ("SELECT", "FROM", "WHERE", "JOIN", "LEFT JOIN", "INNER JOIN", "ON", "GROUP BY", "ORDER BY", "LIMIT", "INSERT INTO", "VALUES", "UPDATE", "SET", "DELETE FROM")
        sql = re.sub(r"\s+", " ", a["sql"]).strip()
        for kw in sorted(keywords, key=len, reverse=True):
            sql = re.sub(rf"\b{kw}\b", f"\n{kw}", sql, flags=re.IGNORECASE)
        return {"formatted": sql.strip()}

    c.add("sql.format", "Format and normalize SQL query keywords and clause line breaks",
          {"sql": text("SQL query", maximum=16000)}, sql_format, {"sql": "select id, name from users where active = 1 order by id"},
          lambda r, _w: "SELECT" in r.get("formatted", ""))

    def sql_lint_unsafe(w, a):
        sql = w.read_text(a["src"])
        findings = []
        for idx, stmt in enumerate([s.strip() for s in sql.split(";") if s.strip()], 1):
            upper = stmt.upper()
            if (upper.startswith("DELETE") or upper.startswith("UPDATE")) and "WHERE" not in upper:
                findings.append({"statement": idx, "severity": "high", "issue": "DELETE/UPDATE without WHERE"})
            if "DROP TABLE" in upper or "TRUNCATE" in upper:
                findings.append({"statement": idx, "severity": "high", "issue": "Destructive DDL statement"})
            if re.search(r"\bSELECT\s+\*", upper):
                findings.append({"statement": idx, "severity": "low", "issue": "SELECT * used"})
        return {"finding_count": len(findings), "findings": findings}

    c.add("sql.lint_unsafe", "Static-check a workspace .sql file for unguarded DELETE/UPDATE, DROP/TRUNCATE, and SELECT *",
          {"src": SRC}, sql_lint_unsafe, {"src": "query.sql"}, lambda r, _w: "findings" in r)

    def sql_schema_from_json(w, a):
        rows = json.loads(w.read_text(a["src"]))
        if not isinstance(rows, list) or not rows or not isinstance(rows[0], dict):
            raise ToolError("Expected a non-empty JSON array of objects")
        cols = {}
        for row in rows[:100]:
            for k, v in row.items():
                t = "INTEGER" if isinstance(v, int) and not isinstance(v, bool) else "REAL" if isinstance(v, float) else "TEXT"
                cols[k] = "TEXT" if cols.get(k) == "TEXT" else t
        defs = ",\n  ".join(f'"{k}" {t}' for k, t in cols.items())
        return {"ddl": f'CREATE TABLE "{a.get("table", "records")}" (\n  {defs}\n);'}

    c.add("sql.schema_from_json", "Infer a SQL CREATE TABLE DDL statement from a JSON array of objects",
          {"src": SRC, "table": text("Table name")}, sql_schema_from_json,
          {"src": "records.json", "table": "items"}, lambda r, _w: "CREATE TABLE" in r.get("ddl", ""), required=["src"])

    def sqlite_explain(w, a):
        db = sqlite3.connect(str(w.path(a["db"])))
        try:
            plan = [list(row) for row in db.execute(f"EXPLAIN QUERY PLAN {a['sql']}").fetchall()]
            return {"plan": plan, "has_table_scan": any("SCAN" in str(row) and "INDEX" not in str(row) for row in plan)}
        finally:
            db.close()

    c.add("db.sqlite_explain", "Run EXPLAIN QUERY PLAN on a local SQLite database to check index usage vs table scans",
          {"db": SRC, "sql": text("SELECT query", maximum=4000)}, sqlite_explain,
          {"db": "sample.sqlite", "sql": "SELECT 1"}, lambda r, _w: isinstance(r.get("plan"), list))

    def sqlite_stats(w, a):
        db = sqlite3.connect(str(w.path(a["db"])))
        try:
            tables = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall()]
            counts = {t: db.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0] for t in tables}
            page_count = db.execute("PRAGMA page_count").fetchone()[0]
            page_size = db.execute("PRAGMA page_size").fetchone()[0]
            return {"tables": counts, "size_bytes": page_count * page_size}
        finally:
            db.close()

    c.add("db.sqlite_vacuum_stats", "Inspect table row counts and page storage size of a local SQLite database",
          {"db": SRC}, sqlite_stats, {"db": "sample.sqlite"}, lambda r, _w: "tables" in r)

    # --- trace.* ---
    def stacktrace_parse(w, a):
        raw = w.read_text(a["src"])
        errors = re.findall(r"^(?:[A-Za-z0-9_.]+Error|Exception):\s*(.+)$", raw, flags=re.MULTILINE)
        counts = {}
        for msg in errors:
            key = msg.strip()[:120]
            counts[key] = counts.get(key, 0) + 1
        top = sorted(counts.items(), key=lambda kv: kv[1], reverse=True)
        return {"total_errors": len(errors), "unique": len(counts), "top": [{"error": k, "count": v} for k, v in top[:20]]}

    c.add("trace.stacktrace_parse", "Aggregate and rank recurring Error/Exception messages in a workspace log file",
          {"src": SRC}, stacktrace_parse, {"src": "app.log"}, lambda r, _w: "total_errors" in r)

    def http_access_stats(w, a):
        lines = w.read_text(a["src"]).splitlines()
        codes, paths = {}, {}
        for line in lines:
            m = re.search(r'"(?:GET|POST|PUT|DELETE|PATCH)\s+([^\s"]+)[^"]*"\s+(\d{3})', line)
            if m:
                path, code = m.group(1), m.group(2)
                paths[path] = paths.get(path, 0) + 1
                codes[code] = codes.get(code, 0) + 1
        top_paths = sorted(paths.items(), key=lambda kv: kv[1], reverse=True)[:15]
        return {"matched_requests": sum(codes.values()), "status_codes": codes,
                "top_paths": [{"path": k, "count": v} for k, v in top_paths]}

    c.add("trace.http_access_stats", "Summarize HTTP status codes and top requested paths from an access log file",
          {"src": SRC}, http_access_stats, {"src": "access.log"}, lambda r, _w: "status_codes" in r)

"""Validate SQL and JSON Schema artifacts on synthetic inputs in a bounded process."""
from contextlib import closing
import json
import re
import sqlite3
import sys


SQL_FUNCTIONS = {
    "abs", "avg", "coalesce", "count", "dense_rank", "ifnull", "iif", "lower", "max", "min",
    "nullif", "rank", "round", "row_number", "sum", "total", "upper",
}


def verify_sql(job):
    query = job["candidate"]
    if not isinstance(query, str) or not query.strip() or len(query) > 4000:
        return False

    fixture = job["fixture"]
    for rows in fixture["datasets"]:
        with closing(sqlite3.connect(":memory:")) as db:
            db.executescript(fixture["setup"])
            for table, insert in rows.items():
                marks = ",".join("?" for _ in insert[0])
                db.executemany(f"INSERT INTO {table} VALUES ({marks})", insert)

            reference = db.execute(fixture["reference"])
            columns = [field[0] for field in reference.description]
            expected = reference.fetchall()
            db.execute("PRAGMA query_only = ON")

            def authorize(code, arg1, arg2, schema, _source):
                allowed = (code == sqlite3.SQLITE_SELECT or
                           (code == sqlite3.SQLITE_READ and schema in (None, "main") and arg1 in rows) or
                           (code == sqlite3.SQLITE_FUNCTION and arg2 in SQL_FUNCTIONS))
                return sqlite3.SQLITE_OK if allowed else sqlite3.SQLITE_DENY

            operations = 0

            def progress():
                nonlocal operations
                operations += 1000
                return int(operations > 250_000)

            db.set_authorizer(authorize)
            db.set_progress_handler(progress, 1000)
            try:
                actual = db.execute(query)
                if [field[0] for field in actual.description] != columns or actual.fetchmany(len(expected) + 1) != expected:
                    return False
            except (sqlite3.Error, sqlite3.Warning):
                return False
    return True


def verify_schema(job):
    from jsonschema import Draft202012Validator
    from jsonschema.exceptions import SchemaError
    from referencing import Registry
    from referencing.exceptions import Unresolvable

    schema = job["candidate"]
    if not isinstance(schema, dict):
        return False
    try:
        Draft202012Validator.check_schema(schema)
        # An empty registry permits document-local references. There is no external retrieval callback.
        validate = Draft202012Validator(schema, registry=Registry()).is_valid
        return all(validate(row["value"]) == row["valid"] for row in job["fixture"])
    except (SchemaError, Unresolvable, RecursionError):
        return False


def verify_workflow(job):
    import yaml

    class WorkflowLoader(yaml.SafeLoader):
        def construct_mapping(self, node, deep=False):
            result = {}
            for key_node, value_node in node.value:
                key = self.construct_object(key_node, deep=deep)
                if not isinstance(key, str) or key in result:
                    raise ValueError("Workflow mapping keys must be unique strings")
                result[key] = self.construct_object(value_node, deep=deep)
            return result

    WorkflowLoader.yaml_implicit_resolvers = {
        first: [(kind, pattern) for kind, pattern in patterns if kind != "tag:yaml.org,2002:bool"]
        for first, patterns in yaml.SafeLoader.yaml_implicit_resolvers.items()
    }
    WorkflowLoader.add_implicit_resolver("tag:yaml.org,2002:bool", re.compile(r"^(?:true|false)$", re.I), list("tTfF"))

    document = job["candidate"]
    if isinstance(document, str):
        try:
            document = yaml.load(document, Loader=WorkflowLoader)
        except (yaml.YAMLError, ValueError, RecursionError):
            return False
    expected = job["fixture"]
    if not isinstance(document, dict) or document.get("permissions") != {"contents": "read"}:
        return False
    event = document.get("on")
    if isinstance(event, str):
        event = {event: {}}
    elif isinstance(event, list) and all(isinstance(name, str) for name in event):
        event = {name: {} for name in event}
    elif isinstance(event, dict):
        event = {name: {} if value is None else value for name, value in event.items()}
    if isinstance(event, dict):
        for settings in event.values():
            if not isinstance(settings, dict):
                continue
            for field in ("branches", "paths"):
                values = settings.get(field)
                if isinstance(values, list) and all(isinstance(value, str) for value in values):
                    settings[field] = sorted(values)
            # GitHub defines a sole ** branch pattern as the default all-branches behavior.
            if settings.get("branches") == ["**"] and "branches-ignore" not in settings:
                del settings["branches"]
            inputs = settings.get("inputs")
            if isinstance(inputs, dict):
                for spec in inputs.values():
                    if isinstance(spec, dict):
                        spec.pop("description", None)
    if event != expected["on"] or document.get("concurrency") != expected.get("concurrency"):
        return False
    if any(key not in {"name", "run-name", "on", "permissions", "jobs", "concurrency"} for key in document):
        return False
    jobs = document.get("jobs")
    if not isinstance(jobs, dict) or set(jobs) != set(expected["jobs"]):
        return False
    for name, target in expected["jobs"].items():
        live = jobs[name]
        if not isinstance(live, dict) or set(live) - {"name", "runs-on", "needs", "steps", "strategy", "timeout-minutes"}:
            return False
        needs = live.get("needs", [])
        if isinstance(needs, str):
            needs = [needs]
        strategy = live.get("strategy")
        if isinstance(strategy, dict) and isinstance(strategy.get("matrix"), dict):
            versions = strategy["matrix"].get("python-version")
            if isinstance(versions, list) and all(isinstance(version, str) for version in versions):
                strategy["matrix"]["python-version"] = sorted(versions)
        if needs != target.get("needs", []) or live.get("runs-on") != target["runs-on"] or strategy != target.get("strategy"):
            return False
        steps = live.get("steps")
        if not isinstance(steps, list) or not all(isinstance(step, dict) for step in steps):
            return False
        actual = [{key: val for key, val in step.items() if key != "name"} for step in steps]
        if actual != target["steps"]:
            return False
    return True


if __name__ == "__main__":
    job = json.load(sys.stdin)
    from quality_matched_artifacts import verify_workbook, verify_openapi, verify_readme
    from quality_matched_office import verify_pdfpages, verify_slides, verify_word
    check = {"sql": verify_sql, "schema": verify_schema, "workflow": verify_workflow,
             "workbook": verify_workbook, "openapi": verify_openapi, "readme": verify_readme,
             "pdfpages": verify_pdfpages, "word": verify_word, "slides": verify_slides}[job["kind"]]
    print(json.dumps(check(job)))

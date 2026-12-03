"""Read back real workbook files and exercise submitted OpenAPI schemas without network access."""
from io import BytesIO
import json
import math
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
import xml.etree.ElementTree as ET
from zipfile import ZipFile


CELL = r"\$?[A-Z]{1,3}\$?[1-9]\d{0,3}"
REF = re.compile(rf"(?:(?:'(?P<quoted>[A-Za-z0-9 ]+)'|(?P<plain>[A-Za-z0-9_]+))!)?(?P<cell>{CELL})", re.I)
XML = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"


def number(value):
    return type(value) in (int, float) and math.isfinite(value)


def read_formula(text, default_sheet, cells, read):
    from xlsxwriter.utility import xl_cell_to_rowcol, xl_rowcol_to_cell

    def token(value, fallback):
        found = REF.fullmatch(value.strip())
        if not found:
            raise ValueError("Only declared cell references are accepted")
        return found["quoted"] or found["plain"] or fallback, found["cell"].upper().replace("$", "")

    expression = text.removeprefix("=").strip()
    if "*" in expression:
        a, b = (token(part, default_sheet) for part in expression.split("*"))
        return read(*a) * read(*b)
    summed = re.fullmatch(r"SUM\(([^():]+):([^():]+)\)", expression, re.I)
    if summed:
        sheet, start = token(summed[1], default_sheet)
        end_sheet, end = token(summed[2], sheet)
        lo, first = xl_cell_to_rowcol(start)
        hi, last = xl_cell_to_rowcol(end)
        if end_sheet != sheet or not (lo <= hi and first <= last) or (hi - lo + 1) * (last - first + 1) > 40:
            raise ValueError("Invalid bounded range")
        return sum(read(sheet, xl_rowcol_to_cell(row, column)) for row in range(lo, hi + 1)
                   for column in range(first, last + 1) if (sheet, xl_rowcol_to_cell(row, column)) in cells)
    return read(*token(expression, default_sheet))


def workbook_bytes(actual, variant):
    import xlsxwriter

    values = {(sheet["name"], loc): value for sheet in actual for loc, value in sheet["cells"].items()}
    for sheet, updates in variant.get("edit", {}).items():
        for loc, value in updates.items():
            values[sheet, loc] = value
    memo = {}
    active = set()

    def evaluate(sheet, address):
        key = (sheet, address)
        if key in memo:
            return memo[key]
        if key in active or len(active) > 12:
            raise ValueError("Cyclic formula")
        value = values[key]
        if number(value):
            return value
        if not isinstance(value, dict):
            raise ValueError("A numeric reference is required")
        active.add(key)
        try:
            result = read_formula(value["formula"], sheet, values, evaluate)
        finally:
            active.remove(key)
        memo[key] = result
        return result

    buffer = BytesIO()
    work = xlsxwriter.Workbook(buffer, {"in_memory": True, "strings_to_formulas": False, "strings_to_urls": False})
    styles = {"0.00": work.add_format({"num_format": "0.00"})}
    with work:
        for sheet in actual:
            name = sheet["name"]
            ws = work.add_worksheet(name)
            if sheet["freeze_rows"]:
                ws.freeze_panes(sheet["freeze_rows"], 0)
            for loc in sheet["cells"]:
                value = values[name, loc]
                if isinstance(value, dict):
                    ws.write_formula(loc, value["formula"], styles.get(value.get("format")), evaluate(name, loc))
                elif isinstance(value, str):
                    ws.write_string(loc, value)
                else:
                    ws.write_number(loc, value)
    return buffer.getvalue()


def workbook_readback(data, fixture, variant):
    with ZipFile(BytesIO(data)) as book:
        root = ET.fromstring(book.read("xl/workbook.xml"))
        if [item.get("name") for item in root.findall(f"{XML}sheets/{XML}sheet")] != [s["name"] for s in fixture["sheets"]]:
            return False
        strings = ["".join(node.itertext()) for node in ET.fromstring(book.read("xl/sharedStrings.xml"))]
        styles = ET.fromstring(book.read("xl/styles.xml"))
        indices = styles.find(f"{XML}cellXfs")
        formats = {entry.get("numFmtId"): entry.get("formatCode") for entry in styles.findall(f"{XML}numFmts/{XML}numFmt")}
        formats["2"] = "0.00"
        for i, sheet in enumerate(fixture["sheets"], 1):
            doc = ET.fromstring(book.read(f"xl/worksheets/sheet{i}.xml"))
            pane = doc.find(f"{XML}sheetViews/{XML}sheetView/{XML}pane")
            frozen = pane is not None and pane.get("state") == "frozen" and pane.get("ySplit") == "1" and pane.get("topLeftCell") == "A2"
            if frozen != bool(sheet["freeze_rows"]):
                return False
            actual = {cell.get("r"): cell for cell in doc.findall(f"{XML}sheetData/{XML}row/{XML}c")}
            if actual.keys() != sheet["cells"].keys():
                return False
            edited = variant.get("edit", {}).get(sheet["name"], {})
            results = variant["cells"].get(sheet["name"], {})
            for loc, required in sheet["cells"].items():
                cell = actual[loc]
                formula = cell.find(f"{XML}f")
                value = cell.findtext(f"{XML}v")
                if isinstance(required, dict):
                    fmt = indices[int(cell.get("s", "0"))].get("numFmtId")
                    if formula is None or value is None or not math.isclose(float(value), results[loc], rel_tol=1e-10, abs_tol=1e-10):
                        return False
                    if formats.get(fmt) != required.get("format"):
                        return False
                elif formula is not None or value is None:
                    return False
                elif isinstance(required, str):
                    if cell.get("t") != "s" or strings[int(value)] != edited.get(loc, required):
                        return False
                elif cell.get("t") == "s" or float(value) != edited.get(loc, required):
                    return False
    return True


def verify_workbook(job):
    submitted = job["candidate"]
    fixture = job["fixture"]
    if not isinstance(submitted, list) or len(submitted) != len(fixture["sheets"]):
        return False
    for actual, expected in zip(submitted, fixture["sheets"]):
        if not isinstance(actual, dict) or actual.keys() != {"name", "cells", "freeze_rows"} or actual["name"] != expected["name"]:
            return False
        if type(actual["freeze_rows"]) is not int or actual["freeze_rows"] != expected["freeze_rows"]:
            return False
        cells = actual["cells"]
        if not isinstance(cells, dict) or cells.keys() != expected["cells"].keys():
            return False
        for loc, target in expected["cells"].items():
            value = cells[loc]
            if not isinstance(target, dict):
                if value != target or (number(target) and not number(value)):
                    return False
                continue
            if not isinstance(value, dict) or value.keys() != target.keys() or value.get("format") != target.get("format"):
                return False
            source = value["formula"]
            if not isinstance(source, str) or not source.startswith("=") or len(source) > 120:
                return False
            expression = source[1:].strip()
            if target["formula"] == "reference" and not REF.fullmatch(expression):
                return False
            if target["formula"] == "reference-product" and expression.count("*") != 1:
                return False
            if target["formula"] == "sum-range" and not re.fullmatch(r"SUM\(([^():]+):([^():]+)\)", expression, re.I):
                return False
    try:
        return all(workbook_readback(workbook_bytes(submitted, variant), fixture, variant) for variant in fixture["checks"])
    except (KeyError, ValueError, TypeError, OverflowError, IndexError):
        return False


def verify_openapi(job):
    from jsonschema import Draft202012Validator
    from jsonschema.exceptions import SchemaError
    from referencing import Registry
    from referencing.exceptions import Unresolvable

    spec, fixture = job["candidate"], job["fixture"]
    if not isinstance(spec, dict) or not re.fullmatch(r"3\.1\.\d+", str(spec.get("openapi", ""))):
        return False
    component = spec.get("components", {})
    info = spec.get("info")
    if not isinstance(info, dict) or not all(isinstance(info.get(k), str) and info[k].strip() for k in ("title", "version")):
        return False

    def validates(schema, expected):
        Draft202012Validator.check_schema(schema)
        root = {"$ref": "#/sample", "sample": schema, "components": component}
        validation = Draft202012Validator(root, registry=Registry())
        return all(validation.is_valid(item) for item in expected["good"]) and not any(validation.is_valid(item) for item in expected["bad"])

    try:
        paths = spec["paths"]
        path = paths[fixture["path"]]
        op = path[fixture["method"]]
        http_methods = {"get", "put", "post", "delete", "options", "head", "patch", "trace"}
        if set(paths) != {fixture["path"]} or set(path) & http_methods != {fixture["method"]} or op["operationId"] != fixture["operation"]:
            return False
        parameters = path.get("parameters", []) + op.get("parameters", [])
        index = {(param["name"], param["in"]): param for param in parameters}
        if len(index) != len(parameters) or set(index) != {(param["name"], param["location"]) for param in fixture["parameters"]}:
            return False
        for param in fixture["parameters"]:
            actual = index[param["name"], param["location"]]
            schema = actual["schema"]
            default = schema.get("default") if isinstance(schema, dict) else None
            if (actual.get("required", False) is not param["required"] or not validates(schema, param) or
                    ("default" in param and default != param["default"])):
                return False
        request = op.get("requestBody")
        if "request" in fixture:
            if request["required"] is not True or not validates(request["content"]["application/json"]["schema"], fixture["request"]):
                return False
        elif request is not None:
            return False
        responses = op["responses"]
        return set(responses) == set(fixture["responses"]) and all(isinstance(responses[code].get("description"), str) and
            bool(responses[code]["description"].strip()) and validates(responses[code]["content"]["application/json"]["schema"], expected)
            for code, expected in fixture["responses"].items())
    except (SchemaError, Unresolvable, KeyError, TypeError, ValueError, AttributeError, re.error, RecursionError):
        return False


PARCEL_CLI = """import argparse, csv, json
p=argparse.ArgumentParser()
p.add_argument('path')
p.add_argument('--json', action='store_true')
a=p.parse_args()
with open(a.path, encoding='utf-8', newline='') as f:
    rows=list(csv.DictReader(f))
count=len(rows)
total=sum(int(row['quantity']) for row in rows)
if a.json:
    print(json.dumps(dict(records=count, total=total)))
else:
    print(f'Records: {count}\\nTotal: {total}')
"""


def verify_readme(job):
    markdown, fixture = job["candidate"], job["fixture"]
    if not isinstance(markdown, str) or len(markdown) > 7000:
        return False
    if not all(re.search(pattern, markdown, re.M | re.I) for pattern in (
        r"^# Parcel Tally\s*$", r"^## Requirements\s*$", r"^## Usage\s*$", r"\bPython\s+3\.10\b",
        r"\b(?:no|zero)\b[^\n.]{0,36}\b(?:packages|dependencies)\b",
    )):
        return False
    blocks = re.findall(r"^```([^\n`]*)\n([\s\S]*?)^```[ \t]*$", markdown.replace("\r\n", "\n"), re.M)
    commands = [line.strip().removeprefix("$ ") for lang, code in blocks if lang.strip().lower() in ("sh", "bash", "shell")
                for line in code.splitlines() if line.strip()]
    patterns = [re.fullmatch(r"python(?:3)?[ \t]+parcel_tally\.py[ \t]+sample\.csv(?:[ \t]+(--json))?", command)
                for command in commands]
    if len(patterns) != 2 or not all(patterns) or {bool(pattern[1]) for pattern in patterns} != {True, False}:
        return False
    shown_text = [code.strip() for lang, code in blocks if lang.strip().lower() in ("text", "")]
    try:
        shown_json = [json.loads(code) for lang, code in blocks if lang.strip().lower() == "json"]
    except (ValueError, RecursionError):
        return False
    with TemporaryDirectory(prefix="parcel-doc-fixture-") as temp:
        folder = Path(temp)
        (folder / "parcel_tally.py").write_text(PARCEL_CLI, encoding="utf-8")
        (folder / "sample.csv").write_text(fixture["input"], encoding="utf-8", newline="")
        for pattern in patterns:
            args = ["--json"] if pattern[1] else []
            emitted = subprocess.run([sys.executable, "-I", "parcel_tally.py", "sample.csv", *args], cwd=temp,
                capture_output=True, text=True, encoding="utf-8", timeout=3, check=True,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout.strip()
            matches = json.loads(emitted) in shown_json if args else emitted in shown_text
            if not matches:
                return False
    return True

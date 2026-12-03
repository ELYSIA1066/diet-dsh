"""Delimited tables, JSON documents and read-only or staged SQLite operations."""
from collections import Counter
import csv
import io
import json
import math
import operator
import sqlite3
from statistics import mean, median
import re

from core import COL, SRC, OUT, ToolError, array, choice, field, integer, number, obj, text, written

TABLE = "media.csv"
JSON = "deliveries.json"
DB = "fixture.db"
COLS = array(COL,1,32)
FILTER = obj({"column":COL,"op":choice("eq","ne","contains","gt","ge","lt","le"),
              "value":{"oneOf":[{"type":"string","maxLength":200},{"type":"number"}]}})
JOIN = obj({"left_key":COL,"right_key":COL,"mode":choice("left","inner"),"right_prefix":text("Prefix for non-key columns.")})
TABLE_NAME = {"type":"string","pattern":"^[A-Za-z_][A-Za-z_0-9]{0,63}$"}
RULE = obj({"name":COL,"type":choice("text","nonempty","integer","number","boolean")})
SQLITE_ROW_CAP = 10000


def read_csv(w,src):
    source=csv.DictReader(io.StringIO(w.read_text(src),newline=""))
    columns=source.fieldnames
    if not columns or len(set(columns))!=len(columns) or any(not item for item in columns):
        raise ToolError("CSV requires a header with unique nonempty column names")
    rows=[]
    for row in source:
        if None in row or None in row.values():
            raise ToolError("CSV rows must match the header width")
        rows.append(row)
    return columns,rows


def write_csv(w,out,names,rows):
    buffer=io.StringIO(newline="")
    writer=csv.DictWriter(buffer,fieldnames=names,lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return w.write_bytes(out,buffer.getvalue().encode("utf-8"))


def need_columns(headers,*keys):
    required=set(keys)-set(headers)
    if required:
        raise ToolError("Required columns missing: "+", ".join(sorted(required))[:140])


def numeric(value):
    result=float(value)
    if not math.isfinite(result):
        raise ToolError("Expected a finite numeric value")
    return result


def test_type(value,kind):
    try:
        if kind=="integer":
            int(value)
            return str(value).strip().lstrip("+-").isdigit()
        if kind=="number":
            numeric(value)
        elif kind=="boolean":
            return str(value).lower() in ("true","false","1","0")
        elif kind=="nonempty":
            return bool(str(value).strip())
        return True
    except (ValueError, TypeError):
        return False


def select_rows(rows,predicate):
    key,value,op=predicate["column"],predicate["value"],predicate["op"]
    if op=="contains":
        return [r for r in rows if str(value).casefold() in r[key].casefold()]
    if op in ("eq","ne"):
        equal= op=="eq"
        return [r for r in rows if (r[key]==str(value))==equal]
    compare={"gt":operator.gt,"ge":operator.ge,"lt":operator.lt,"le":operator.le}[op]
    return [r for r in rows if compare(numeric(r[key]),numeric(value))]


def key_for(row, columns):
    return tuple(row[key] for key in columns)


def duplicates(table,keys):
    names,rows=table
    need_columns(names,*keys)
    frequency=Counter(key_for(row,keys) for row in rows)
    return [{"key":list(key),"count":value} for key,value in frequency.items() if value>1]


def join_tables(left,right,contract):
    left_names,left_rows=left
    right_names,right_rows=right
    lk,rk=contract["left_key"],contract["right_key"]
    need_columns(left_names,lk)
    need_columns(right_names,rk)
    added={key:contract["right_prefix"]+key for key in right_names if key!=rk}
    if set(added.values()) & set(left_names):
        raise ToolError("Join column name conflict")
    lookup={}
    for row in right_rows:
        if row[rk] in lookup:
            raise ToolError("Right join key must be unique")
        lookup[row[rk]]=row
    results=[]
    for row in left_rows:
        other=lookup.get(row[lk])
        if other is not None or contract["mode"]=="left":
            results.append(row|{dst:other.get(src,"") if other else "" for src,dst in added.items()})
    return left_names+list(added.values()),results


def json_load(w,src):
    return json.loads(w.read_text(src),parse_constant=lambda value: (_ for _ in ()).throw(ToolError("Invalid JSON number")))


def pointer(root,path):
    if path=="":
        return root
    if not path.startswith("/"):
        raise ToolError("Expected an RFC 6901 JSON Pointer")
    for part in path.split("/")[1:]:
        key=part.replace("~1","/").replace("~0","~")
        if isinstance(root,list):
            if not key.isascii() or not key.isdecimal() or key!=str(int(key)):
                raise ToolError("Invalid JSON array index")
            root=root[int(key)]
        elif isinstance(root,dict):
            root=root[key]
        else:
            raise ToolError("Pointer extends past a scalar")
    return root


def records_at(root,path):
    rows=pointer(root,path)
    if not isinstance(rows,list) or not all(isinstance(row,dict) for row in rows):
        raise ToolError("Expected array of JSON objects")
    return rows


def table_query(w,src,sql,values=()):
    with sqlite3.connect(w.path(src).as_uri()+"?mode=ro&immutable=1",uri=True) as db:
        db.execute("PRAGMA trusted_schema = OFF")
        result=db.execute(sql,values)
        keys=[str(c[0]) for c in (result.description or [])]
        rows=result.fetchmany(SQLITE_ROW_CAP+1)
        if len(rows)>SQLITE_ROW_CAP:
            raise ToolError("Result exceeds the SQLite row cap")
        return keys,rows


def quote_id(value):
    return '"'+value.replace('"','""')+'"'


def seed_db(w,a):
    def build(target):
        with sqlite3.connect(target) as db:
            for spec in a["tables"]:
                names,rows=read_csv(w,spec["source"])
                table=quote_id(spec["name"])
                db.execute(f"CREATE TABLE {table} ("+",".join(quote_id(k)+" TEXT" for k in names)+")")
                db.executemany(f"INSERT INTO {table} VALUES ("+",".join("?" for _ in names)+")",
                               (tuple(row[key] for key in names) for row in rows))
    return w.write(a["out"],build)


def register_data(c):
    def table_read(key,desc,fn,expected,fields=None,example=None,required=None):
        def run(w,a):
            return {"value":fn(*read_csv(w,a["src"]),a)}
        verify=(lambda r,w:expected(r["value"])) if callable(expected) else field("value",expected)
        c.add("csv."+key,desc,{"src":SRC,**(fields or {})},run,{"src":TABLE,**(example or {})},verify,required=required)
    def table_write(key,desc,fn,verify,fields=None,example=None):
        out="d_"+key+".csv"
        def run(w,a):
            headers,rows=fn(*read_csv(w,a["src"]),a)
            return write_csv(w,a["out"],headers,rows)
        c.add("csv."+key,desc,{"src":SRC,"out":OUT,**(fields or {})},run,{"src":TABLE,"out":out,**(example or {})},
              written(out,lambda p:verify(list(csv.DictReader(io.StringIO(p.read_text(encoding="utf-8")))))))

    def inspect_csv(headers, rows, args):
        report = args.get("report", "summary")
        if report == "row_count":
            return len(rows)
        if report == "columns":
            return headers
        return {"columns": headers, "rows": len(rows), "preview": rows[:2]}

    table_read("inspect", "Inspect CSV columns, row count and first two rows, or return just the requested report",
               inspect_csv, lambda d: d["rows"] == 4 and "duration_s" in d["columns"],
               {"report": choice("summary", "row_count", "columns") | {"description": "CSV report. Defaults to summary."}},
               required=["src"])
    table_read("row_count","Count data rows without counting the CSV header",lambda h,r,a:len(r),4)
    table_read("column_names","List CSV field names in their original order",lambda h,r,a:h,["id","file","duration_s","type"])
    table_read("row_window","Inspect an indexed range of CSV records",lambda h,r,a:r[a["offset"]:a["offset"]+a["limit"]],
               lambda r:r[0]["id"]=="B",{"offset":integer(),"limit":integer(1,100)},{"offset":1,"limit":1})
    table_read("group_count","Count records by the value of a chosen column",lambda h,r,a:dict(Counter(q[a["column"]] for q in r)),
               {"video":3,"image":1},{"column":COL},{"column":"type"})
    table_read("distinct_values","Return sorted unique CSV values for a column",lambda h,r,a:sorted({x[a["column"]] for x in r}),
               ["image","video"],{"column":COL},{"column":"type"})
    table_read("missing_cells","Locate empty cells and their data-row positions",
               lambda h,r,a:[{"row":i,"columns":[k for k in h if not row[k].strip()]} for i,row in enumerate(r,1) if any(not row[k].strip() for k in h)],
               [])
    table_read("numeric_stats","Calculate min, max, mean and median for a numeric CSV column",
               lambda h,r,a:statistics([numeric(x[a["column"]]) for x in r]),lambda q:q["max"]==4.0 and q["min"]==0.0,
               {"column":COL},{"column":"duration_s"})
    table_read("group_sum","Compute numeric totals grouped by a second field",
               lambda h,r,a:group_sums(r,a["group"],a["value"]),{"video":12.0,"image":0.0},
               {"group":COL,"value":COL},{"group":"type","value":"duration_s"})
    table_read("schema_check","Check chosen CSV columns for field presence and value types",
               lambda h,r,a:[{"row":i,"field":rule["name"]} for i,row in enumerate(r,1)
                             for rule in a["rules"] if rule["name"] not in h or not test_type(row[rule["name"]],rule["type"])],
               [],{"rules":array(RULE,1,32)},{"rules":[{"name":"duration_s","type":"number"},{"name":"id","type":"nonempty"}]})
    table_read("value_counts","Rank top CSV values by count rather than alphabetically",
               lambda h,r,a:[list(value) for value in Counter(row[a["column"]] for row in r).most_common(a["limit"])],
               [["video",3]],{"column":COL,"limit":integer(1,30)},{"column":"type","limit":1})
    table_read("duplicate_keys","List duplicated compound CSV keys and their occurrence counts",
               lambda h,r,a:duplicates((h,r),a["keys"]),[{"key":["B"],"count":2}],{"keys":COLS},{"keys":["id"]})

    table_write("filter_rows","Keep rows matching a typed comparison or case-insensitive text substring",
                lambda h,r,a:(h,select_rows(r,a["where"])),lambda rows:len(rows)==3,
                {"where":FILTER},{"where":{"column":"duration_s","op":"gt","value":0}})
    table_write("project_columns","Select and order specific CSV columns",
                lambda h,r,a:(a["columns"],[{k:x[k] for k in a["columns"]} for x in r]),lambda r:list(r[0])==["file","id"],
                {"columns":COLS},{"columns":["file","id"]})
    table_write("rename_column","Rename one CSV column while retaining its position",
                lambda h,r,a:rename(h,r,a["old"],a["new"]),lambda r:"asset_id" in r[0] and "id" not in r[0],
                {"old":COL,"new":COL},{"old":"id","new":"asset_id"})
    table_write("sort","Sort rows by selected text or numeric keys",
                lambda h,r,a:(h,sorted(r,key=lambda row:tuple(numeric(row[x["column"]]) if x["type"]=="number" else row[x["column"]] for x in a["keys"]),
                                      reverse=a["descending"])),lambda r:r[-1]["id"]=="C",
                {"keys":array(obj({"column":COL,"type":choice("text","number")}),1,8),"descending":{"type":"boolean"}},
                {"keys":[{"column":"duration_s","type":"number"}],"descending":True})
    table_write("deduplicate","Keep the first row for each compound CSV key",
                lambda h,r,a:(h,distinct_rows(r,a["keys"])),lambda r:[x["id"] for x in r]==["A","B","C"],
                {"keys":COLS},{"keys":["id"]})
    table_write("trim_spaces","Trim white space around chosen CSV field values",
                lambda h,r,a:(h,[row|{k:row[k].strip() for k in a["columns"]} for row in r]),lambda r:r[0]["id"]=="A",
                {"columns":COLS},{"columns":["id","file"]})
    table_write("fill_missing","Replace empty values in a selected CSV column",
                lambda h,r,a:(h,[row|{a["column"]:row[a["column"]] or a["value"]} for row in r]),lambda r:len(r)==4,
                {"column":COL,"value":text("Replacement for empty values.")},{"column":"id","value":"unknown"})
    table_write("add_row_number","Append a stable one-based sequence in a new column",
                lambda h,r,a:(h+[a["column"]],[row|{a["column"]:i} for i,row in enumerate(r,1)]),lambda r:r[-1]["row_number"]=="4",
                {"column":COL},{"column":"row_number"})
    table_write("replace_values","Map exact categorical field values using a lookup table",
                lambda h,r,a:(h,[x|{a["column"]:next((m["to"] for m in a["mapping"] if m["from"]==x[a["column"]]),x[a["column"]])} for x in r]),
                lambda r:r[0]["type"]=="clip",{"column":COL,"mapping":array(obj({"from":COL,"to":COL}))},
                {"column":"type","mapping":[{"from":"video","to":"clip"}]})
    table_write("round_numeric","Round numeric CSV values to a fixed decimal precision",
                lambda h,r,a:(h,[x|{a["column"]:f'{numeric(x[a["column"]]):.{a["places"]}f}'} for x in r]),
                lambda r:r[0]["duration_s"]=="4.00",{"column":COL,"places":integer(0,8)},{"column":"duration_s","places":2})

    def csv_json(w,a):
        return w.write_json(a["out"],read_csv(w,a["src"])[1])
    c.add("csv.to_json","Convert CSV data rows to JSON records using the header as keys",
          {"src":SRC,"out":OUT},csv_json,{"src":TABLE,"out":"d_csv.json"},
          written("d_csv.json",lambda p:json.loads(p.read_bytes())[0]["id"]=="A"))
    def join(w,a):
        return write_csv(w,a["out"],*join_tables(read_csv(w,a["src"]),read_csv(w,a["other"]),a["join"]))
    c.add("csv.join","Join two CSV tables with an explicit key, left or inner mode, and right column prefix",
          {"src":SRC,"other":SRC,"join":JOIN,"out":OUT},join,
          {"src":"tasks.csv","other":"unique.csv","join":{"left_key":"asset_id","right_key":"id","mode":"left","right_prefix":"media_"},"out":"d_join.csv"},
          written("d_join.csv",lambda p:"media_duration_s" in p.read_text(encoding="utf-8")))
    def append_rows(w,a):
        headers,rows=read_csv(w,a["sources"][0])
        for src in a["sources"][1:]:
            cols,data=read_csv(w,src)
            if cols!=headers:
                raise ToolError("CSV headers differ")
            rows.extend(data)
        return write_csv(w,a["out"],headers,rows)
    c.add("csv.append_tables","Append tables with the same schema in supplied order",{"sources":array(SRC,2,16),"out":OUT},append_rows,
          {"sources":[TABLE,TABLE],"out":"d_append.csv"},written("d_append.csv",lambda p:len(p.read_text().splitlines())==9))
    def duplicate_report(w,a):
        rows=duplicates(read_csv(w,a["src"]),a["keys"])
        return w.write_json(a["out"],{"type":"duplicate_keys","issues":rows})|{"issue_count":len(rows)}
    c.add("csv.write_duplicate_report","Write a JSON anomaly report for duplicate compound keys",
          {"src":SRC,"keys":COLS,"out":OUT},duplicate_report,{"src":TABLE,"keys":["id"],"out":"d_dupes.json"},
          written("d_dupes.json",lambda p:json.loads(p.read_bytes())["issues"][0]["key"]==["B"]))
    def missing(w,a):
        rule=a["ref"]
        left,right=read_csv(w,a["src"]),read_csv(w,a["other"])
        need_columns(left[0],rule["left_key"])
        need_columns(right[0],rule["right_key"])
        index={x[rule["right_key"]] for x in right[1]}
        issues=[{"row":i,"key":row[rule["left_key"]]} for i,row in enumerate(left[1],1) if row[rule["left_key"]] not in index]
        return w.write_json(a["out"],{"type":"missing_ref","issues":issues})|{"issue_count":len(issues)}
    c.add("csv.missing_refs","Audit foreign-key values absent from a reference CSV and save JSON issues",
          {"src":SRC,"other":SRC,"ref":obj({"left_key":COL,"right_key":COL}),"out":OUT},missing,
          {"src":"tasks.csv","other":TABLE,"ref":{"left_key":"asset_id","right_key":"id"},"out":"d_missing.json"},
          written("d_missing.json",lambda p:json.loads(p.read_bytes())["issues"]==[{"row":3,"key":"Z"}]))
    def conflicts(w,a):
        names,data=read_csv(w,a["src"])
        rule=a["rule"]
        need_columns(names,rule["key"],rule["expected"],rule["actual"])
        issues=[]
        for row in data:
            expected,actual=row[rule["expected"]],row[rule["actual"]]
            if expected and actual and abs(numeric(expected)-numeric(actual))>rule["tolerance"]:
                issues.append({"key":row[rule["key"]],"expected":numeric(expected),"actual":numeric(actual)})
        return w.write_json(a["out"],{"type":"numeric_conflict","issues":issues})|{"issue_count":len(issues)}
    mismatch=obj({"key":COL,"expected":COL,"actual":COL,"tolerance":number(0,1000)})
    c.add("csv.duration_conflicts","Compare two duration columns and write a JSON report of differences beyond a tolerance",
          {"src":SRC,"rule":mismatch,"out":OUT},conflicts,
          {"src":"comparison.csv","rule":{"key":"id","expected":"planned","actual":"duration_s","tolerance":0.05},"out":"d_conflict.json"},
          written("d_conflict.json",lambda p:json.loads(p.read_bytes())["issues"]==[{"key":"B","expected":5,"actual":4}]))
    def pivot(w,a):
        _,rows=read_csv(w,a["src"])
        values=sorted({x[a["column"]] for x in rows})
        key=a["row"]
        if key in values:
            raise ToolError("Pivot column conflicts with the row key")
        counts=Counter((x[key],x[a["column"]]) for x in rows)
        return write_csv(w,a["out"],[key,*values],[{key:r}|{v:counts[r,v] for v in values} for r in dict.fromkeys(x[key] for x in rows)])
    c.add("csv.pivot_count","Pivot two categorical fields into a count matrix",{"src":SRC,"row":COL,"column":COL,"out":OUT},pivot,
          {"src":TABLE,"row":"id","column":"type","out":"d_pivot.csv"},written("d_pivot.csv",lambda p:"B,0,2" in p.read_text()))

    def js_read(key,desc,fn,expected,fields=None,example=None):
        def run(w,a):
            return {"value":fn(json_load(w,a["src"]),a)}
        confirm=(lambda r,w:expected(r["value"])) if callable(expected) else field("value",expected)
        c.add("json."+key,desc,{"src":SRC,**(fields or {})},run,{"src":JSON,**(example or {})},confirm)
    def js_write(key,desc,fn,expected,fields=None,example=None):
        out="d_"+key+".json"
        def run(w,a):
            return w.write_json(a["out"],fn(json_load(w,a["src"]),a))
        c.add("json."+key,desc,{"src":SRC,"out":OUT,**(fields or {})},run,{"src":JSON,"out":out,**(example or {})},
              written(out,lambda path:expected(json.loads(path.read_bytes()))))
    ptext={"type":"string","maxLength":200,"description":"RFC 6901 JSON Pointer, for example /items/0/name; empty string selects root."}
    c.add("json.inspect", "Inspect the JSON root, maximum nesting depth, null paths, or value type counts",
          {"src": SRC, "report": choice("root", "max_depth", "null_paths", "value_types", "structure")},
          lambda w, a: {"value": inspect_json(json_load(w, a["src"]), a.get("report", "root"))},
          {"src": JSON}, field("value", {"type": "dict", "keys": ["items", "version"], "size": 2}), required=["src"])
    js_read("pointer","Read a value using a JSON Pointer",lambda x,a:pointer(x,a["pointer"]),"A",{"pointer":ptext},{"pointer":"/items/0/id"})
    js_read("array_size","Count elements at a JSON array pointer",lambda x,a:len(records_at(x,a["pointer"])),2,{"pointer":ptext},{"pointer":"/items"})
    js_read("record_fields","List fields found across selected JSON object records",lambda x,a:sorted({key for row in records_at(x,a["pointer"]) for key in row}),
            ["id","planned"],{"pointer":ptext},{"pointer":"/items"})
    js_read("schema_check","Check JSON record fields for required fields and scalar types",
            lambda x,a:json_issues(records_at(x,a["pointer"]),a["rules"]),[],
            {"pointer":ptext,"rules":array(obj({"name":COL,"type":choice("string","number","integer","boolean")}),1,32)},
            {"pointer":"/items","rules":[{"name":"id","type":"string"},{"name":"planned","type":"number"}]})
    js_read("find_records","Locate JSON records containing a matching scalar in an exact field",
            lambda x,a:[row for row in records_at(x,a["pointer"]) if row.get(a["field"])==a["value"]],
            [{"id":"A","planned":4}],{"pointer":ptext,"field":COL,"value":COL},
            {"pointer":"/items","field":"id","value":"A"})
    js_write("extract_pointer","Save selected JSON subtree as a stand-alone document",
             lambda x,a:pointer(x,a["pointer"]),lambda q:q=={"id":"A","planned":4},{"pointer":ptext},{"pointer":"/items/0"})
    js_write("project_records","Retain selected fields for all JSON records",
             lambda x,a:[{k:r[k] for k in a["fields"]} for r in records_at(x,a["pointer"])],
             lambda q:q==[{"id":"A"},{"id":"B"}],{"pointer":ptext,"fields":COLS},{"pointer":"/items","fields":["id"]})
    js_write("sort_records","Sort a JSON array of records by one text or numeric field",
             lambda x,a:sorted(records_at(x,a["pointer"]),key=lambda r:r[a["field"]],reverse=a["descending"]),
             lambda q:q[0]["id"]=="B",{"pointer":ptext,"field":COL,"descending":{"type":"boolean"}},
             {"pointer":"/items","field":"id","descending":True})
    js_write("index_records","Build a JSON object keyed by a unique field in a record array",
             lambda x,a:index_json(records_at(x,a["pointer"]),a["field"]),lambda q:q["B"]["planned"]==5,
             {"pointer":ptext,"field":COL},{"pointer":"/items","field":"id"})
    js_write("flatten_scalars","Flatten scalar values into a JSON pointer lookup",
             lambda x,a:{p:v for p,v in walk(x) if not isinstance(v,(list,dict))},lambda q:q["/items/1/id"]=="B")
    def jcsv(w,a):
        rows=records_at(json_load(w,a["src"]),a["pointer"])
        names=a["columns"]
        return write_csv(w,a["out"],names,[{k:row[k] for k in names} for row in rows])
    c.add("json.to_csv","Export an array of JSON records as CSV with a fixed column order",
          {"src":SRC,"pointer":ptext,"columns":COLS,"out":OUT},jcsv,{"src":JSON,"pointer":"/items","columns":["id","planned"],"out":"d_json_csv.csv"},
          written("d_json_csv.csv",lambda p:p.read_text().splitlines()==["id,planned","A,4","B,5"]))
    def merge_reports(w,a):
        sources=[json_load(w,p) for p in a["sources"]]
        types=Counter()
        issues=[]
        for source in sources:
            dtype=source["type"]
            lines=source["issues"]
            types[dtype]+=len(lines)
            issues.extend(x|{"type":dtype} for x in lines)
        return w.write_json(a["out"],{"counts":dict(types),"issues":issues})|{"issue_count":len(issues)}
    c.add("json.merge_issue_reports","Merge typed anomaly reports into one issue list and count by anomaly class",
          {"sources":array(SRC,1,24),"out":OUT},merge_reports,{"sources":["example_issues.json"],"out":"d_issues.json"},
          written("d_issues.json",lambda p:json.loads(p.read_bytes())["counts"]=={"sample":1}))
    def compare_json(w,a):
        before=dict(walk(json_load(w,a["src"])))
        after=dict(walk(json_load(w,a["other"])))
        return {"removed":sorted(before.keys()-after.keys()),"added":sorted(after.keys()-before.keys()),
                "changed":sorted(k for k in before.keys()&after.keys() if not isinstance(before[k],(dict,list)) and before[k]!=after[k])}
    c.add("json.compare","Show added, removed and changed JSON paths in two documents",
          {"src":SRC,"other":SRC},compare_json,{"src":JSON,"other":JSON},field("changed",[]))

    c.add("sqlite.import_tables","Build SQLite from named source CSVs in one transaction",
          {"tables":array(obj({"name":TABLE_NAME,"source":SRC}),1,24),"out":OUT},seed_db,
          {"tables":[{"name":"media","source":TABLE}],"out":"d_new.db"},
          written("d_new.db",lambda p:p.read_bytes().startswith(b"SQLite format 3")))
    def sqlite_inspect(key,desc,sql,example,expected):
        def run(w,a):
            statement,values=sql(a)
            keys,rows=table_query(w,a["src"],statement,values)
            return {"columns":keys,"rows":[list(r) for r in rows]}
        c.add("sqlite."+key,desc,{"src":SRC,**example[0]},run,{"src":DB,**example[1]},expected)
    table_def=({"table":TABLE_NAME},{"table":"media"})
    sqlite_inspect("list_tables","List user tables and views in a SQLite database",
                   lambda a:("SELECT name,type FROM sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name",()),
                   ({},{}),field("rows",[["media","table"]]))
    sqlite_inspect("columns","Show column names, declared types, nullability and primary key role",
                   lambda a:("SELECT name,type,\"notnull\",pk FROM pragma_table_info(?)",(a["table"],)),
                   table_def,lambda r,w:r["rows"][0][0]=="id")
    sqlite_inspect("integrity","Run SQLite quick integrity verification",
                   lambda a:("PRAGMA quick_check",()),({},{}),field("rows",[["ok"]]))
    sqlite_inspect("count_rows","Count rows in an exact SQLite table",lambda a:(f'SELECT count(*) FROM {quote_id(a["table"])}',()),
                   table_def,field("rows",[[4]]))
    sqlite_inspect("preview","Return a bounded page from a local SQLite table",
                   lambda a:(f'SELECT * FROM {quote_id(a["table"])} LIMIT ? OFFSET ?',(a["limit"],a["offset"])),
                   (table_def[0]|{"limit":integer(1,50),"offset":integer()},table_def[1]|{"limit":1,"offset":0}),
                   lambda r,w:r["rows"][0][0]=="A")
    sqlite_inspect("where_equal","Query a table by an exact quoted column and bound value",
                   lambda a:(f'SELECT * FROM {quote_id(a["table"])} WHERE {quote_id(a["column"])}=? LIMIT ?',(a["value"],a["limit"])),
                   (table_def[0]|{"column":COL,"value":COL,"limit":integer(1,100)},table_def[1]|{"column":"id","value":"B","limit":10}),
                   lambda r,w:len(r["rows"])==2)
    sqlite_inspect("group_count","Run a SQLite aggregation grouped by one selected column",
                   lambda a:(f'SELECT {quote_id(a["column"])},count(*) FROM {quote_id(a["table"])} GROUP BY 1 ORDER BY 1',()),
                   (table_def[0]|{"column":COL},table_def[1]|{"column":"type"}),field("rows",[["image",1],["video",3]]))
    sqlite_inspect("indexes","Inspect indexes and uniqueness on one SQLite table",
                   lambda a:("SELECT name,\"unique\",origin FROM pragma_index_list(?)",(a["table"],)),
                   table_def,field("rows",[]))
    def sql_export(w,a):
        keys,rows=table_query(w,a["src"],f'SELECT * FROM {quote_id(a["table"])}')
        return write_csv(w,a["out"],keys,(dict(zip(keys,row)) for row in rows))
    c.add("sqlite.export_csv","Export a local SQLite table in its natural row order to CSV",
          {"src":SRC,"table":TABLE_NAME,"out":OUT},sql_export,{"src":DB,"table":"media","out":"d_export.csv"},
          written("d_export.csv",lambda p:len(p.read_text().splitlines())==5))


def rename(names,records,old,new):
    if old not in names or new in names:
        raise ToolError("Old name must exist and the new one must be unique")
    return [new if k==old else k for k in names],[{new if k==old else k:v for k,v in r.items()} for r in records]


def statistics(values):
    if not values:
        raise ToolError("No numeric values")
    return {"min":min(values),"max":max(values),"mean":mean(values),"median":median(values)}


def group_sums(rows,key,value):
    values=Counter()
    for row in rows:
        values[row[key]]+=numeric(row[value])
    return dict(values)


def inspect_json(node, report):
    if report == "root":
        return {
            "type": type(node).__name__,
            "keys": list(node) if isinstance(node, dict) else [],
            "size": len(node) if isinstance(node, (list, dict)) else None,
        }
    tree = walk(node)
    if report == "null_paths":
        return [path for path, value in tree if value is None]
    if report == "max_depth":
        return max(path.count("/") for path, _ in tree)
    if report == "value_types":
        return dict(Counter(type(value).__name__ for _, value in tree))
    deepest = 0
    counts = Counter()
    for path, value in tree:
        deepest = max(deepest, path.count("/"))
        counts[type(value).__name__] += 1
    return {"max_depth": deepest, "value_types": dict(counts)}


def walk(node,path=""):
    yield path,node
    if isinstance(node,dict):
        for key,value in node.items():
            yield from walk(value,path+"/"+key.replace("~","~0").replace("/","~1"))
    elif isinstance(node,list):
        for index,value in enumerate(node):
            yield from walk(value,path+"/"+str(index))


def json_issues(records,rules):
    expected={"string":(str,),"number":(float,int),"integer":(int,),"boolean":(bool,)}
    return [{"row":i,"field":rule["name"]} for i,row in enumerate(records,1)
            for rule in rules if type(row.get(rule["name"])) not in expected[rule["type"]]]


def index_json(records,key):
    result={str(row[key]):row for row in records}
    if len(result)!=len(records):
        raise ToolError("Duplicate JSON record keys")
    return result



def distinct_rows(rows,keys):
    result={}
    for row in rows:
        result.setdefault(key_for(row,keys),row)
    return list(result.values())

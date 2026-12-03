"""Shared contracts, workspace access, and registration for the tool library."""
from dataclasses import dataclass
from hashlib import sha256
import json
import os
from pathlib import Path, PureWindowsPath
import shutil
import subprocess
from tempfile import NamedTemporaryFile
from typing import Callable

from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parent
MAX_TEXT = 16_000_000
INLINE = 2000


class ToolError(ValueError):
    pass


def text(description, *, maximum=200):
    return {"type": "string", "minLength": 1, "maxLength": maximum, "description": description}


SRC = text("Existing workspace-relative input path. 使用工作区相对路径。")
OUT = text("New workspace-relative output path. 父目录须存在，不覆盖文件。")
COL = text("Exact field or column name.", maximum=100)


def integer(minimum=0, maximum=1000000):
    return {"type": "integer", "minimum": minimum, "maximum": maximum}


def number(minimum=0, maximum=1000000):
    return {"type": "number", "minimum": minimum, "maximum": maximum}


def choice(*values):
    return {"type": "string", "enum": list(values)}


def array(items, minimum=1, maximum=64):
    return {"type": "array", "items": items, "minItems": minimum, "maxItems": maximum}


def obj(fields, required=None):
    return {"type": "object", "properties": fields, "required": list(fields if required is None else required),
            "additionalProperties": False}


def encoded(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")


def digest(path):
    hasher = sha256()
    with path.open("rb") as stream:
        for piece in iter(lambda: stream.read(1 << 20), b""):
            hasher.update(piece)
    return hasher.hexdigest()


@dataclass
class Spec:
    id: str
    description: str
    schema: dict
    run: Callable
    example: dict
    expect: Callable
    effect: str
    driver: str

    def definition(self):
        return {
            "id": self.id,
            "search": {"summary": self.description.split(". ")[0].rstrip("."),
                       "description": self.description,
                       "keywords": self.id.replace(".", "_").split("_")},
            "input": self.schema,
            "runtime": {"driver": self.driver, "handler": self.id, "output": "json"},
            "policy": {"cwd": "workspace", "effect": self.effect},
        }


class Catalog:
    def __init__(self):
        self.tools = {}

    def add(self, name, description, fields, handler, example, expected, *,
            required=None, effect=None, driver="python", definitions=None):
        if name in self.tools:
            raise ValueError("Duplicate tool " + name)
        schema = obj(fields, required)
        if definitions:
            schema["$defs"] = definitions
        Draft202012Validator.check_schema(schema)
        Draft202012Validator(schema).validate(example)
        self.tools[name] = Spec(name, description, schema, handler, example, expected,
                                effect or ("write" if "out" in fields else "read"), driver)


class Workspace:
    def __init__(self, root, bridge_dir=None, allow_send=False):
        self.root = Path(root).resolve(strict=True)
        self.bridge_dir = Path(bridge_dir).resolve(strict=True) if bridge_dir else None
        self.allow_send = allow_send
        self.executables = {name: shutil.which(name) for name in ("ffmpeg", "ffprobe", "git")}

    def path(self, name, *, kind="file", allow_new=False):
        if name == "." and kind == "dir":
            return self.root
        path = PureWindowsPath(name)
        invalid = any(
            part in ("..", ".") or part.endswith((" ", ".")) or PureWindowsPath(part).is_reserved()
            or any(ord(char) < 32 or char in ':*?"<>|' for char in part)
            for part in path.parts
        )
        if not path.parts or path.anchor or invalid:
            raise ToolError("Use a relative workspace path")
        candidate = self.root.joinpath(*path.parts).resolve()
        if not candidate.is_relative_to(self.root) or candidate == self.root:
            raise ToolError("Path leaves the workspace")
        if allow_new:
            if candidate.exists() or not candidate.parent.is_dir():
                raise ToolError("Output needs an existing parent and a new file name")
        elif kind == "file" and not candidate.is_file() or kind == "dir" and not candidate.is_dir():
            raise ToolError(f"Missing workspace {kind}: {name}")
        return candidate

    def read(self, name, maximum=MAX_TEXT):
        path = self.path(name)
        with path.open("rb") as stream:
            content = stream.read(maximum + 1)
        if len(content) > maximum:
            raise ToolError("Input over limit; select a smaller file")
        return content

    def read_text(self, name):
        return self.read(name).decode("utf-8-sig")

    def relative(self, path):
        return path.relative_to(self.root).as_posix()

    def publish(self, name, producer):
        target = self.path(name, allow_new=True)
        with NamedTemporaryFile(prefix=".hub-", suffix=target.suffix, dir=target.parent, delete=False) as handle:
            staged = Path(handle.name)
        try:
            producer(staged)
            os.link(staged, target)
        finally:
            staged.unlink(missing_ok=True)
        return target

    def write(self, name, producer):
        target = self.publish(name, producer)
        return {"path": self.relative(target), "kb": round(target.stat().st_size / 1000, 3), "sha256": digest(target)}

    def write_bytes(self, name, value):
        return self.write(name, lambda path: path.write_bytes(value))

    def write_json(self, name, value):
        return self.write_bytes(name, encoded(value) + b"\n")

    def run(self, program, args, *, directory=None, timeout=35, capture=True):
        executable = self.executables.get(program)
        if not executable:
            raise ToolError(f"Missing installed runtime: {program}")
        try:
            result = subprocess.run([executable, *map(str, args)], cwd=directory or self.root,
                                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                                    stderr=subprocess.PIPE, timeout=timeout, check=True,
                                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except subprocess.CalledProcessError as err:
            detail = (err.stderr or b"").decode("utf-8", "replace").strip().splitlines()
            hint = detail[-1][:180].replace(str(self.root), ".") if detail else ""
            raise ToolError(f"{program} exit {err.returncode}. {hint}") from None
        except subprocess.TimeoutExpired:
            raise ToolError(f"{program} timed out") from None
        return result.stdout

    def bounded(self, value):
        data = encoded(value)
        if len(data) <= INLINE:
            return value
        from uuid import uuid4
        return {"result": self.write_bytes(f"hub-result-{uuid4().hex}.json", data),
                "preview": data[:640].decode("utf-8", "ignore")}


def field(key, value):
    return lambda result, _workspace: result.get(key) == value


def contains(key, value):
    return lambda result, _workspace: value in result[key]


def written(expected_path, inspect=None):
    def check(result, workspace):
        path = workspace.path(expected_path)
        return result.get("path") == expected_path and path.stat().st_size > 0 and (
            inspect is None or inspect(path))
    return check

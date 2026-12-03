"""Frontend engineering, CSS/color, SVG/font/asset, React/TS and A11y tools."""
import gzip
import json
import math
from pathlib import Path
import re
from xml.etree import ElementTree as ET

from core import OUT, SRC, ToolError, array, choice, integer, number, obj, text


def _parse_hex(value):
    s = value.strip().lstrip("#")
    if len(s) == 3:
        s = "".join(ch * 2 for ch in s)
    if len(s) != 6 or not re.fullmatch(r"[0-9a-fA-F]{6}", s):
        raise ToolError(f"Invalid hex color: {value}")
    return tuple(int(s[i:i + 2], 16) for i in (0, 2, 4))


def _rel_lum(rgb):
    def chan(c):
        v = c / 255.0
        return v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4
    r, g, b = map(chan, rgb)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def _rgb_to_hsl(r, g, b):
    r, g, b = r / 255.0, g / 255.0, b / 255.0
    mx, mn = max(r, g, b), min(r, g, b)
    l = (mx + mn) / 2.0
    if mx == mn:
        return 0.0, 0.0, l
    d = mx - mn
    s = d / (2.0 - mx - mn) if l > 0.5 else d / (mx + mn)
    if mx == r:
        h = (g - b) / d + (6.0 if g < b else 0.0)
    elif mx == g:
        h = (b - r) / d + 2.0
    else:
        h = (r - g) / d + 4.0
    return h / 6.0, s, l


def _hsl_to_rgb(h, s, l):
    if s == 0:
        v = round(l * 255)
        return v, v, v
    def hue2rgb(p, q, t):
        t = t % 1.0
        if t < 1 / 6:
            return p + (q - p) * 6 * t
        if t < 1 / 2:
            return q
        if t < 2 / 3:
            return p + (q - p) * (2 / 3 - t) * 6
        return p
    q = l * (1 + s) if l < 0.5 else l + s - l * s
    p = 2 * l - q
    return tuple(round(hue2rgb(p, q, h + off) * 255) for off in (1 / 3, 0, -1 / 3))


def register_frontend(c):
    # --- color.* ---
    def color_contrast(_w, a):
        l1 = _rel_lum(_parse_hex(a["fg"]))
        l2 = _rel_lum(_parse_hex(a["bg"]))
        ratio = round((max(l1, l2) + 0.05) / (min(l1, l2) + 0.05), 2)
        return {"ratio": ratio, "aa_normal": ratio >= 4.5, "aa_large": ratio >= 3.0, "aaa_normal": ratio >= 7.0}

    c.add("color.contrast_wcag", "Compute WCAG 2.1 contrast ratio and AA/AAA pass flags for foreground/background hex colors",
          {"fg": text("Foreground hex e.g. #111827"), "bg": text("Background hex e.g. #ffffff")},
          color_contrast, {"fg": "#111827", "bg": "#ffffff"}, lambda r, _w: r.get("aa_normal") is True)

    def color_palette_scale(_w, a):
        h, s, _ = _rgb_to_hsl(*_parse_hex(a["base"]))
        stops = {50: 0.97, 100: 0.93, 200: 0.85, 300: 0.74, 400: 0.62, 500: 0.50, 600: 0.41, 700: 0.33, 800: 0.25, 900: 0.17, 950: 0.10}
        scale = {}
        for stop, lum in stops.items():
            r, g, b = _hsl_to_rgb(h, s, lum)
            scale[str(stop)] = f"#{r:02x}{g:02x}{b:02x}"
        name = a.get("name", "brand")
        css_vars = "\n".join(f"  --color-{name}-{k}: {v};" for k, v in scale.items())
        return {"scale": scale, "css": f":root {{\n{css_vars}\n}}"}

    c.add("color.palette_scale", "Generate a 50-950 Tailwind-style color scale and CSS custom properties from a base hex color",
          {"base": text("Base hex color"), "name": text("CSS variable prefix")},
          color_palette_scale, {"base": "#3b82f6", "name": "primary"},
          lambda r, _w: "500" in r.get("scale", {}), required=["base"])

    def color_hex_convert(_w, a):
        r, g, b = _parse_hex(a["hex"])
        h, s, l = _rgb_to_hsl(r, g, b)
        return {
            "hex": f"#{r:02x}{g:02x}{b:02x}",
            "rgb": [r, g, b],
            "css_rgb": f"rgb({r}, {g}, {b})",
            "hsl": [round(h * 360, 1), round(s * 100, 1), round(l * 100, 1)],
            "css_hsl": f"hsl({round(h * 360)} {round(s * 100)}% {round(l * 100)}%)",
        }

    c.add("color.hex_convert", "Convert a hex color into RGB and HSL values and CSS strings",
          {"hex": text("Hex color e.g. #2563eb")}, color_hex_convert, {"hex": "#2563eb"},
          lambda r, _w: r.get("rgb") == [37, 99, 235])

    # --- css.* ---
    def css_extract_vars(w, a):
        src = w.read_text(a["src"])
        defined = dict(re.findall(r"(--[A-Za-z0-9_-]+)\s*:\s*([^;}{]+);", src))
        used = re.findall(r"var\(\s*(--[A-Za-z0-9_-]+)", src)
        return {"defined_count": len(defined), "defined": defined, "used_unique": sorted(set(used))}

    c.add("css.extract_variables", "Extract CSS custom properties (--var) definitions and var() usages from a stylesheet",
          {"src": SRC}, css_extract_vars, {"src": "styles.css"}, lambda r, _w: "defined" in r)

    def css_selectors_audit(w, a):
        src = re.sub(r"/\*[\s\S]*?\*/", "", w.read_text(a["src"]))
        rules = [m.group(1).strip() for m in re.finditer(r"([^{}]+)\{[^{}]*\}", src) if not m.group(1).strip().startswith("@")]
        ids = [r for r in rules if "#" in r]
        importants = len(re.findall(r"!important\b", src))
        medias = re.findall(r"@media\s*([^{]+)\{", src)
        return {"rule_count": len(rules), "id_selector_count": len(ids), "important_count": importants,
                "media_queries": [m.strip() for m in medias[:30]]}

    c.add("css.selectors_audit", "Audit selector counts, #id selectors, !important occurrences, and @media breakpoints in a CSS file",
          {"src": SRC}, css_selectors_audit, {"src": "styles.css"}, lambda r, _w: "rule_count" in r)

    def css_minify(w, a):
        src = re.sub(r"/\*[\s\S]*?\*/", "", w.read_text(a["src"]))
        minified = re.sub(r"\s*([{};:,>~+])\s*", r"\1", re.sub(r"\s+", " ", src)).replace(";}", "}").strip()
        return w.write_bytes(a["out"], minified.encode("utf-8"))

    c.add("css.minify", "Minify a workspace CSS file by stripping comments and redundant whitespace",
          {"src": SRC, "out": OUT}, css_minify, {"src": "styles.css", "out": "styles.min.css"},
          lambda r, w: (w.root / r["path"]).is_file())

    # --- svg.* / font.* / asset.* ---
    def svg_inspect(w, a):
        raw = w.read_text(a["src"])
        root = ET.fromstring(raw)
        tags = {}
        for el in root.iter():
            tag = el.tag.split("}")[-1]
            tags[tag] = tags.get(tag, 0) + 1
        return {"width": root.attrib.get("width"), "height": root.attrib.get("height"),
                "viewBox": root.attrib.get("viewBox"), "bytes": len(raw.encode("utf-8")), "elements": tags}

    c.add("svg.inspect", "Inspect SVG dimensions, viewBox, byte size, and element tag breakdown",
          {"src": SRC}, svg_inspect, {"src": "icon.svg"}, lambda r, _w: "elements" in r)

    def svg_optimize_clean(w, a):
        raw = w.read_text(a["src"])
        cleaned = re.sub(r"<!--[\s\S]*?-->", "", raw)
        cleaned = re.sub(r"\s+", " ", cleaned).replace("> <", "><").strip()
        return w.write_bytes(a["out"], cleaned.encode("utf-8"))

    c.add("svg.optimize_clean", "Strip XML comments and redundant whitespace from a workspace SVG file",
          {"src": SRC, "out": OUT}, svg_optimize_clean, {"src": "icon.svg", "out": "icon.min.svg"},
          lambda r, w: (w.root / r["path"]).is_file())

    def font_inspect(w, a):
        from fontTools.ttLib import TTFont
        font = TTFont(str(w.path(a["src"])))
        try:
            names = {}
            if "name" in font:
                for rec in font["name"].names:
                    if rec.nameID in (1, 2, 4, 6) and rec.nameID not in names:
                        names[str(rec.nameID)] = rec.toUnicode()
            glyphs = len(font.getGlyphOrder())
            cmap = font.getBestCmap() or {}
            return {"names": names, "glyph_count": glyphs, "codepoint_count": len(cmap), "tables": list(font.keys())}
        finally:
            font.close()

    c.add("font.inspect", "Inspect TTF/OTF/WOFF2 font family names, glyph count, and Unicode coverage via fonttools",
          {"src": SRC}, font_inspect, {"src": "font.ttf"}, lambda r, _w: "glyph_count" in r)

    def asset_srcset(w, a):
        from PIL import Image
        src_path = w.path(a["src"])
        out_dir = w.path(a.get("out_dir", "."), kind="dir")
        stem = src_path.stem
        fmt = a.get("format", "webp").lower()
        generated = []
        with Image.open(src_path) as img:
            orig_w, orig_h = img.size
            for width in a["widths"]:
                if width > orig_w:
                    continue
                height = max(1, round(orig_h * (width / orig_w)))
                resized = img.resize((width, height), Image.Resampling.LANCZOS)
                rel = f"{stem}-{width}w.{fmt}"
                target = w.path(str((out_dir / rel).relative_to(w.root)), allow_new=True)
                resized.save(target, format=fmt.upper())
                generated.append({"width": width, "height": height, "path": w.relative(target)})
        srcset = ", ".join(f"{item['path']} {item['width']}w" for item in generated)
        return {"generated": generated, "srcset": srcset}

    c.add("asset.image_srcset", "Generate responsive multi-width WebP/PNG image variants and an HTML srcset string",
          {"src": SRC, "widths": array(integer(32, 4096), 1, 8), "format": choice("webp", "png"), "out_dir": text("Output subdir")},
          asset_srcset, {"src": "hero.png", "widths": [64, 128], "format": "webp", "out_dir": "."},
          lambda r, _w: isinstance(r.get("srcset"), str), required=["src", "widths"])

    # --- fe.* & a11y.* ---
    def fe_package_audit(w, a):
        pkg = json.loads(w.read_text(a.get("src", "package.json")))
        return {
            "name": pkg.get("name"),
            "version": pkg.get("version"),
            "type": pkg.get("type"),
            "engines": pkg.get("engines", {}),
            "scripts": list((pkg.get("scripts") or {}).keys()),
            "dependencies_count": len(pkg.get("dependencies") or {}),
            "dev_dependencies_count": len(pkg.get("devDependencies") or {}),
            "dependencies": pkg.get("dependencies") or {},
        }

    c.add("fe.package_audit", "Audit package.json scripts, engines, and dependency counts",
          {"src": SRC}, fe_package_audit, {"src": "package.json"},
          lambda r, _w: "scripts" in r, required=[])

    def fe_tsconfig_inspect(w, a):
        raw = re.sub(r"//.*?$|/\*[\s\S]*?\*/", "", w.read_text(a.get("src", "tsconfig.json")), flags=re.MULTILINE)
        data = json.loads(re.sub(r",(\s*[}\]])", r"\1", raw))
        return {"extends": data.get("extends"), "compilerOptions": data.get("compilerOptions", {}), "include": data.get("include")}

    c.add("fe.tsconfig_inspect", "Parse JSONC tsconfig.json and return compilerOptions, extends, and include",
          {"src": SRC}, fe_tsconfig_inspect, {"src": "tsconfig.json"},
          lambda r, _w: "compilerOptions" in r, required=[])

    def fe_react_components(w, a):
        root = w.path(a.get("dir", "."), kind="dir")
        items = []
        for path in sorted(root.rglob("*.tsx"))[:200]:
            if "node_modules" in path.parts:
                continue
            txt = path.read_text(encoding="utf-8", errors="replace")
            comps = re.findall(r"export\s+(?:default\s+)?function\s+([A-Z][A-Za-z0-9_]*)", txt)
            hooks = sorted(set(re.findall(r"\b(use[A-Z][A-Za-z0-9_]*)\s*\(", txt)))
            if comps or hooks:
                items.append({"file": w.relative(path), "components": comps, "hooks": hooks})
        return {"files_scanned": len(items), "components": items}

    c.add("fe.react_components", "Scan .tsx files in the workspace for exported React components and hook usages",
          {"dir": text("Workspace subdir, default '.'")}, fe_react_components, {"dir": "."},
          lambda r, _w: isinstance(r.get("components"), list), required=[])

    def fe_i18n_diff(w, a):
        def flatten(d, prefix=""):
            out = {}
            for k, v in d.items():
                key = f"{prefix}.{k}" if prefix else k
                if isinstance(v, dict):
                    out.update(flatten(v, key))
                else:
                    out[key] = str(v)
            return out
        base = flatten(json.loads(w.read_text(a["base"])))
        target = flatten(json.loads(w.read_text(a["target"])))
        missing = sorted(set(base) - set(target))
        extra = sorted(set(target) - set(base))
        ph = re.compile(r"\{\{?\s*([A-Za-z0-9_.-]+)\s*\}?\}")
        mismatch = [k for k in set(base) & set(target) if sorted(ph.findall(base[k])) != sorted(ph.findall(target[k]))]
        return {"missing_in_target": missing, "extra_in_target": extra, "placeholder_mismatches": sorted(mismatch)}

    c.add("fe.i18n_diff", "Compare two i18n JSON locale files for missing keys, extra keys, and placeholder mismatches",
          {"base": SRC, "target": SRC}, fe_i18n_diff, {"base": "en.json", "target": "zh.json"},
          lambda r, _w: "missing_in_target" in r)

    def fe_bundle_sizes(w, a):
        root = w.path(a.get("dir", "."), kind="dir")
        files = []
        by_ext = {}
        for path in root.rglob("*"):
            if path.is_file() and "node_modules" not in path.parts:
                raw = path.read_bytes()
                ext = path.suffix.lower() or "(none)"
                by_ext[ext] = by_ext.get(ext, 0) + len(raw)
                files.append({"path": w.relative(path), "bytes": len(raw), "gzip_bytes": len(gzip.compress(raw, compresslevel=6))})
        files.sort(key=lambda x: x["bytes"], reverse=True)
        return {"total_files": len(files), "by_extension_bytes": by_ext, "largest": files[:a.get("limit", 25)]}

    c.add("fe.bundle_sizes", "Measure raw and gzipped asset sizes in a build/workspace directory",
          {"dir": text("Directory to inspect"), "limit": integer(1, 200)},
          fe_bundle_sizes, {"dir": ".", "limit": 10}, lambda r, _w: "largest" in r, required=[])

    def a11y_html_audit(w, a):
        from bs4 import BeautifulSoup
        soup = BeautifulSoup(w.read_text(a["src"]), "lxml")
        issues = []
        html_tag = soup.find("html")
        if html_tag and not html_tag.get("lang"):
            issues.append({"rule": "html-has-lang", "detail": "<html> missing lang attribute"})
        for img in soup.find_all("img"):
            if img.get("alt") is None:
                issues.append({"rule": "img-alt", "detail": f"<img> missing alt: {str(img)[:80]}"})
        for btn in soup.find_all("button"):
            if not btn.get_text(strip=True) and not btn.get("aria-label"):
                issues.append({"rule": "button-name", "detail": f"<button> has no text or aria-label: {str(btn)[:80]}"})
        levels = [int(h.name[1]) for h in soup.find_all(re.compile(r"^h[1-6]$"))]
        for prev, curr in zip(levels, levels[1:]):
            if curr - prev > 1:
                issues.append({"rule": "heading-order", "detail": f"Skipped heading level h{prev} -> h{curr}"})
        return {"issue_count": len(issues), "issues": issues}

    c.add("a11y.html_audit", "Audit a workspace HTML file for common WCAG accessibility issues (alt, lang, button labels, heading order)",
          {"src": SRC}, a11y_html_audit, {"src": "page.html"}, lambda r, _w: "issues" in r)

    def fe_tailwind_classes(w, a):
        root = w.path(a.get("dir", "."), kind="dir")
        counts = {}
        for ext in ("*.tsx", "*.jsx", "*.html"):
            for path in root.rglob(ext):
                if "node_modules" in path.parts:
                    continue
                txt = path.read_text(encoding="utf-8", errors="replace")
                for m in re.findall(r'(?:className|class)\s*=\s*["\']([^"\']+)["\']', txt):
                    for cls in m.split():
                        counts[cls] = counts.get(cls, 0) + 1
        top = sorted(counts.items(), key=lambda kv: kv[1], reverse=True)[:a.get("limit", 40)]
        return {"unique_classes": len(counts), "top_classes": [{"class": k, "count": v} for k, v in top]}

    c.add("fe.tailwind_classes", "Summarize CSS/Tailwind utility class usage frequency across HTML/TSX/JSX files",
          {"dir": text("Workspace subdir"), "limit": integer(1, 200)},
          fe_tailwind_classes, {"dir": ".", "limit": 20}, lambda r, _w: "top_classes" in r, required=[])

    def fe_route_manifest(w, a):
        root = w.path(a.get("dir", "."), kind="dir")
        routes = []
        for path in sorted(root.rglob("*")):
            if path.is_file() and path.suffix in (".tsx", ".jsx", ".ts", ".js", ".html") and "node_modules" not in path.parts:
                rel = w.relative(path)
                if any(part in rel.lower() for part in ("pages/", "routes/", "app/")):
                    routes.append(rel)
        return {"count": len(routes), "routes": routes[:200]}

    c.add("fe.route_manifest", "Discover file-based frontend routes under pages/, routes/, or app/ directories",
          {"dir": text("Workspace subdir")}, fe_route_manifest, {"dir": "."}, lambda r, _w: "routes" in r, required=[])

    def fe_openapi_ts_types(w, a):
        spec = json.loads(w.read_text(a["src"]))
        schemas = (spec.get("components") or {}).get("schemas") or {}
        type_map = {"string": "string", "integer": "number", "number": "number", "boolean": "boolean"}
        lines = ["/* Generated from OpenAPI schemas */"]
        for name, schema in schemas.items():
            props = schema.get("properties") or {}
            req = set(schema.get("required") or [])
            lines.append(f"export interface {name} {{")
            for k, v in props.items():
                ts = type_map.get(v.get("type"), "unknown")
                if v.get("type") == "array":
                    ts = f"{type_map.get((v.get('items') or {}).get('type'), 'unknown')}[]"
                lines.append(f"  {k}{'' if k in req else '?'}: {ts}")
            lines.append("}")
        return w.write_bytes(a["out"], ("\n".join(lines) + "\n").encode("utf-8"))

    c.add("fe.openapi_ts_types", "Generate TypeScript interfaces from an OpenAPI 3.x JSON components.schemas block",
          {"src": SRC, "out": OUT}, fe_openapi_ts_types, {"src": "openapi.json", "out": "types.ts"},
          lambda r, w: (w.root / r["path"]).is_file())

    def fe_mock_json(w, a):
        rows = []
        for idx in range(1, a["count"] + 1):
            row = {"id": idx}
            for k, kind in a["fields"].items():
                if kind == "string":
                    row[k] = f"{k}_{idx}"
                elif kind == "number":
                    row[k] = idx * 10
                elif kind == "boolean":
                    row[k] = idx % 2 == 0
                elif kind == "email":
                    row[k] = f"user{idx}@example.com"
                else:
                    row[k] = f"{kind}_{idx}"
            rows.append(row)
        return w.write_bytes(a["out"], (json.dumps(rows, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))

    c.add("fe.mock_json", "Generate deterministic mock JSON records for frontend UI prototyping",
          {"fields": {"type": "object"}, "count": integer(1, 500), "out": OUT},
          fe_mock_json, {"fields": {"name": "string", "age": "number", "email": "email"}, "count": 5, "out": "mock.json"},
          lambda r, w: (w.root / r["path"]).is_file())

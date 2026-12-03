"""Writing, editing, CJK typography, Markdown publishing, and bilingual alignment tools."""
import json
import re
import subprocess

from core import OUT, SRC, ToolError, array, choice, integer, text


def markdown_headings(source):
    fence = ""
    for line_number, line in enumerate(source.splitlines(), 1):
        marker = re.match(r"^ {0,3}(`{3,}|~{3,})(.*)$", line)
        if fence:
            if marker and marker[1].startswith(fence) and not marker[2].strip():
                fence = ""
            continue
        if marker and (marker[1][0] == "~" or "`" not in marker[2]):
            fence = marker[1]
            continue
        heading = re.match(r"^(#{1,6})[ \t]+(.+)$", line)
        if heading:
            yield line_number, len(heading[1]), heading[2].strip()


def heading_toc(headings):
    toc = []
    for _, level, title in headings:
        if level <= 4:
            slug = re.sub(r"[^\w\u4e00-\u9fff-]+", "-", title.lower()).strip("-")
            toc.append(f"{'  ' * (level - 1)}- [{title}](#{slug})")
    return {"entries": len(toc), "toc": "\n".join(toc)}


def register_writing(c):
    # --- write.* ---
    def write_readability(w, a):
        raw = w.read_text(a["src"])
        cjk = len(re.findall(r"[\u4e00-\u9fff]", raw))
        en_words = len(re.findall(r"\b[A-Za-z]+(?:['-][A-Za-z]+)*\b", raw))
        sentences = [s.strip() for s in re.split(r"[。！？.!?]+", raw) if s.strip()]
        units = cjk + en_words
        return {
            "cjk_chars": cjk,
            "english_words": en_words,
            "sentence_count": len(sentences),
            "avg_units_per_sentence": round(units / max(1, len(sentences)), 1),
            "estimated_read_minutes": round(units / 300.0, 2),
        }

    c.add("write.readability", "Measure CJK character count, English word count, sentence length, and reading time",
          {"src": SRC}, write_readability, {"src": "notes.md"}, lambda r, _w: "sentence_count" in r)

    def cjk_spacing_check(w, a):
        lines = w.read_text(a["src"]).splitlines()
        issues = []
        pat = re.compile(r"([\u4e00-\u9fff][A-Za-z0-9]|[A-Za-z0-9][\u4e00-\u9fff])")
        for idx, line in enumerate(lines, 1):
            if line.strip().startswith("```"):
                continue
            hits = pat.findall(line)
            if hits:
                issues.append({"line": idx, "examples": hits[:5]})
        return {"lines_with_missing_cjk_space": len(issues), "issues": issues[:50]}

    c.add("write.cjk_spacing_check", "Check a document for missing spaces between CJK characters and ASCII letters/numbers",
          {"src": SRC}, cjk_spacing_check, {"src": "notes.md"}, lambda r, _w: "issues" in r)

    def cjk_spacing_fix(w, a):
        text_in = w.read_text(a["src"])
        out = re.sub(r"([\u4e00-\u9fff])([A-Za-z0-9])", r"\1 \2", text_in)
        out = re.sub(r"([A-Za-z0-9])([\u4e00-\u9fff])", r"\1 \2", out)
        return w.write_bytes(a["out"], out.encode("utf-8"))

    c.add("write.cjk_spacing_fix", "Insert spaces between CJK characters and ASCII letters/digits and save to a new file",
          {"src": SRC, "out": OUT}, cjk_spacing_fix, {"src": "notes.md", "out": "notes_spaced.md"},
          lambda r, w: (w.root / r["path"]).is_file())

    def passive_voice_en(w, a):
        lines = w.read_text(a["src"]).splitlines()
        passive = re.compile(r"\b(?:is|are|was|were|be|been|being)\s+[a-z]+(?:ed|en)\b", re.IGNORECASE)
        filler = re.compile(r"\b(?:in order to|very|basically|actually|simply|just)\b", re.IGNORECASE)
        hits = []
        for idx, line in enumerate(lines, 1):
            p = passive.findall(line)
            f = filler.findall(line)
            if p or f:
                hits.append({"line": idx, "passive": p, "filler": f})
        return {"flagged_lines": len(hits), "hits": hits[:50]}

    c.add("write.passive_voice_en", "Flag English passive-voice constructs and filler phrases in a draft",
          {"src": SRC}, passive_voice_en, {"src": "notes.md"}, lambda r, _w: "hits" in r)

    def repeated_words(w, a):
        raw = w.read_text(a["src"]).lower()
        en = re.findall(r"\b([a-z]{3,})\s+\1\b", raw)
        cjk = re.findall(r"([\u4e00-\u9fff]{2})\1", raw)
        return {"immediate_english_repeats": en, "immediate_cjk_repeats": cjk}

    c.add("write.repeated_words", "Detect immediately duplicated English words or CJK two-character phrases",
          {"src": SRC}, repeated_words, {"src": "notes.md"}, lambda r, _w: "immediate_english_repeats" in r)

    def sentence_outliers(w, a):
        raw = w.read_text(a["src"])
        max_len = a.get("max_chars", 120)
        long_ones = []
        for s in re.split(r"[。！？.!?]+", raw):
            s = s.strip()
            if len(s) > max_len:
                long_ones.append({"length": len(s), "preview": s[:120]})
        return {"long_sentence_count": len(long_ones), "long_sentences": long_ones[:30]}

    c.add("write.sentence_length_outliers", "Find overly long sentences exceeding a character threshold",
          {"src": SRC, "max_chars": integer(30, 500)}, sentence_outliers, {"src": "notes.md", "max_chars": 120},
          lambda r, _w: "long_sentences" in r, required=["src"])

    def terminology_check(w, a):
        rules = json.loads(w.read_text(a["glossary"]))
        lines = w.read_text(a["src"]).splitlines()
        violations = []
        for idx, line in enumerate(lines, 1):
            for wrong, preferred in rules.items():
                if wrong in line:
                    violations.append({"line": idx, "found": wrong, "preferred": preferred})
        return {"violation_count": len(violations), "violations": violations[:100]}

    c.add("write.terminology_check", "Check a draft against a JSON glossary mapping disallowed terms to preferred terms",
          {"src": SRC, "glossary": SRC}, terminology_check, {"src": "notes.md", "glossary": "glossary.json"},
          lambda r, _w: "violations" in r)

    def terminology_replace(w, a):
        rules = json.loads(w.read_text(a["glossary"]))
        content = w.read_text(a["src"])
        replaced = 0
        for wrong, preferred in sorted(rules.items(), key=lambda kv: len(kv[0]), reverse=True):
            cnt = content.count(wrong)
            if cnt:
                content = content.replace(wrong, preferred)
                replaced += cnt
        res = w.write_bytes(a["out"], content.encode("utf-8"))
        return {**res, "replacements": replaced}

    c.add("write.terminology_replace", "Apply a JSON glossary of preferred terms to a draft and write a new file",
          {"src": SRC, "glossary": SRC, "out": OUT}, terminology_replace,
          {"src": "notes.md", "glossary": "glossary.json", "out": "notes_clean.md"},
          lambda r, w: (w.root / r["path"]).is_file())

    # --- doc.* ---
    def doc_toc(w, a):
        return heading_toc(markdown_headings(w.read_text(a["src"])))

    c.add("doc.toc_generate", "Generate a Markdown table of contents (TOC) with anchor slugs",
          {"src": SRC}, doc_toc, {"src": "notes.md"}, lambda r, _w: "toc" in r)

    def doc_heading_hierarchy(w, a):
        levels = list(markdown_headings(w.read_text(a["src"])))
        report = a.get("report", "hierarchy")
        if report == "outline":
            return {"value": [[level, title] for _, level, title in levels]}
        if report == "toc":
            return heading_toc(levels)
        skips = [{"line": l2, "from": f"h{lv1}", "to": f"h{lv2}"} for (_, lv1, _), (l2, lv2, _) in zip(levels, levels[1:]) if lv2 - lv1 > 1]
        h1_count = sum(1 for _, lv, _ in levels if lv == 1)
        return {"heading_count": len(levels), "h1_count": h1_count, "skipped_levels": skips}

    c.add("doc.heading_hierarchy", "Read Markdown ATX headings as hierarchy checks, a level-and-title outline, or a table of contents with anchor slugs",
          {"src": SRC, "report": choice("hierarchy", "outline", "toc") |
           {"description": "Choose hierarchy checks, [level, title] pairs, or a Markdown TOC. Defaults to hierarchy."}},
          doc_heading_hierarchy, {"src": "notes.md"},
          lambda r, _w: "skipped_levels" in r, required=["src"])

    def doc_broken_links(w, a):
        src_path = w.path(a["src"])
        raw = src_path.read_text(encoding="utf-8")
        broken = []
        for idx, line in enumerate(raw.splitlines(), 1):
            for label, target in re.findall(r"\[([^\]]+)\]\(([^)]+)\)", line):
                if target.startswith(("http://", "https://", "mailto:", "#")):
                    continue
                rel = target.split("#", 1)[0]
                if rel and not (src_path.parent / rel).exists():
                    broken.append({"line": idx, "label": label, "target": target})
        return {"broken_count": len(broken), "broken": broken}

    c.add("doc.broken_links", "Check local relative Markdown links in a document against workspace files",
          {"src": SRC}, doc_broken_links, {"src": "notes.md"}, lambda r, _w: "broken" in r)

    def doc_frontmatter_validate(w, a):
        raw = w.read_text(a["src"])
        m = re.match(r"^---\r?\n(.*?)\r?\n---", raw, re.DOTALL)
        if not m:
            return {"valid": False, "missing": a["required_keys"], "fields": {}}
        fields = {}
        for line in m.group(1).splitlines():
            if ":" in line and not line.startswith(" "):
                k, v = line.split(":", 1)
                fields[k.strip()] = v.strip()
        missing = [k for k in a["required_keys"] if not fields.get(k)]
        return {"valid": not missing, "missing": missing, "fields": fields}

    c.add("doc.frontmatter_validate", "Validate required YAML frontmatter keys in a Markdown document",
          {"src": SRC, "required_keys": array(text("Key"), 1, 20)}, doc_frontmatter_validate,
          {"src": "notes.md", "required_keys": ["title"]}, lambda r, _w: "valid" in r)

    def doc_extract_quotes(w, a):
        lines = w.read_text(a["src"]).splitlines()
        quotes = [l[1:].strip() for l in lines if l.lstrip().startswith(">")]
        todos = [{"line": idx, "text": l.strip()} for idx, l in enumerate(lines, 1) if any(tag in l for tag in ("TODO", "FIXME", "[待补充]"))]
        return {"quotes": quotes, "todos": todos}

    c.add("doc.extract_quotes", "Extract blockquotes (>) and TODO/FIXME markers from a Markdown draft",
          {"src": SRC}, doc_extract_quotes, {"src": "notes.md"}, lambda r, _w: "quotes" in r and "todos" in r)

    def doc_split_chapters(w, a):
        lines = w.read_text(a["src"]).splitlines()
        chapters, current_title, buf = [], "intro", []
        for line in lines:
            m = re.match(r"^##\s+(.+)$", line)
            if m:
                if buf:
                    chapters.append((current_title, "\n".join(buf) + "\n"))
                current_title = re.sub(r"[^\w\u4e00-\u9fff-]+", "_", m.group(1).strip()).strip("_") or "section"
                buf = [line]
            else:
                buf.append(line)
        if buf:
            chapters.append((current_title, "\n".join(buf) + "\n"))
        out_dir = w.path(a.get("out_dir", "."), kind="dir")
        written_files = []
        for idx, (slug, body) in enumerate(chapters, 1):
            rel = str((out_dir / f"{idx:02d}-{slug[:32]}.md").relative_to(w.root))
            written_files.append(w.write_bytes(rel, body.encode("utf-8"))["path"])
        return {"chapter_count": len(written_files), "files": written_files}

    c.add("doc.split_chapters", "Split a Markdown document by ## headings into numbered chapter files",
          {"src": SRC, "out_dir": text("Output subdir")}, doc_split_chapters,
          {"src": "notes.md", "out_dir": "chapters"}, lambda r, _w: r.get("chapter_count", 0) >= 1, required=["src"])

    def doc_merge_chapters(w, a):
        parts = [w.read_text(src).strip() for src in a["sources"]]
        sep = "\n\n---\n\n" if a.get("separator", True) else "\n\n"
        return w.write_bytes(a["out"], (sep.join(parts) + "\n").encode("utf-8"))

    c.add("doc.merge_chapters", "Merge multiple Markdown chapter files in order into a single manuscript",
          {"sources": array(SRC, 2, 50), "out": OUT, "separator": {"type": "boolean"}},
          doc_merge_chapters, {"sources": ["01.md", "02.md"], "out": "book.md"},
          lambda r, w: (w.root / r["path"]).is_file(), required=["sources", "out"])

    def doc_word_budget(w, a):
        sections = []
        cur, chars = "(preamble)", 0
        for line in w.read_text(a["src"]).splitlines():
            m = re.match(r"^#{1,3}\s+(.+)$", line)
            if m:
                sections.append({"section": cur, "chars": chars})
                cur, chars = m.group(1).strip(), 0
            else:
                chars += len(line.strip())
        sections.append({"section": cur, "chars": chars})
        return {"sections": sections, "total_chars": sum(s["chars"] for s in sections)}

    c.add("doc.word_budget", "Count character distribution per Markdown section heading for editorial word budgeting",
          {"src": SRC}, doc_word_budget, {"src": "notes.md"}, lambda r, _w: "sections" in r)

    # --- copy.* ---
    def bilingual_align(w, a):
        def stats(path):
            raw = w.read_text(path)
            headings = re.findall(r"^(#{1,6})\s+", raw, flags=re.MULTILINE)
            fences = len(re.findall(r"^```", raw, flags=re.MULTILINE)) // 2
            return {"headings": len(headings), "heading_levels": [len(h) for h in headings], "code_blocks": fences}
        left, right = stats(a["primary"]), stats(a["secondary"])
        return {"primary": left, "secondary": right, "headings_match": left["heading_levels"] == right["heading_levels"],
                "code_blocks_match": left["code_blocks"] == right["code_blocks"]}

    c.add("copy.bilingual_align_check", "Check structural alignment (heading levels and code blocks) between bilingual Markdown docs",
          {"primary": SRC, "secondary": SRC}, bilingual_align, {"primary": "README.md", "secondary": "README.zh.md"},
          lambda r, _w: "headings_match" in r)

    def social_threads(w, a):
        raw = w.read_text(a["src"])
        limit = a.get("max_chars", 260)
        posts, buf = [], ""
        for para in [p.strip() for p in re.split(r"\n\s*\n", raw) if p.strip()]:
            if len(buf) + len(para) + 2 <= limit:
                buf = f"{buf}\n\n{para}".strip()
            else:
                if buf:
                    posts.append(buf)
                buf = para[:limit]
        if buf:
            posts.append(buf)
        return {"post_count": len(posts), "posts": [f"[{i}/{len(posts)}] {p}" for i, p in enumerate(posts, 1)]}

    c.add("copy.social_threads", "Split a long-form article into numbered social thread posts within a character limit",
          {"src": SRC, "max_chars": integer(60, 2000)}, social_threads, {"src": "notes.md", "max_chars": 260},
          lambda r, _w: r.get("post_count", 0) >= 1, required=["src"])

    def seo_meta_check(w, a):
        raw = w.read_text(a["src"])
        h1 = re.search(r"^#\s+(.+)$", raw, flags=re.MULTILINE)
        title = h1.group(1).strip() if h1 else ""
        kw = a["keyword"].lower()
        return {"title": title, "title_len": len(title), "keyword_in_title": kw in title.lower(),
                "keyword_count": raw.lower().count(kw)}

    c.add("copy.seo_meta_check", "Check H1 title length and target keyword coverage in a Markdown article",
          {"src": SRC, "keyword": text("Target keyword")}, seo_meta_check, {"src": "notes.md", "keyword": "MCP"},
          lambda r, _w: "keyword_count" in r)

    def changelog_draft(w, a):
        proc = subprocess.run(
            ["git", "log", f"-n{a.get('limit', 15)}", "--pretty=format:%s"],
            cwd=str(w.root), stdin=subprocess.DEVNULL, capture_output=True, text=True, encoding="utf-8", errors="replace",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if proc.returncode != 0:
            raise ToolError(proc.stderr.strip() or "git log failed")
        groups = {"Added": [], "Fixed": [], "Changed": []}
        for line in proc.stdout.splitlines():
            s = line.strip()
            if not s:
                continue
            low = s.lower()
            if low.startswith(("feat", "add")):
                groups["Added"].append(s)
            elif low.startswith("fix"):
                groups["Fixed"].append(s)
            else:
                groups["Changed"].append(s)
        md = ["# Changelog Draft"]
        for sec, items in groups.items():
            if items:
                md.append(f"\n## {sec}")
                md.extend(f"- {it}" for it in items)
        return {"markdown": "\n".join(md)}

    c.add("copy.changelog_draft", "Draft Keep-a-Changelog release notes from recent Git commit subjects",
          {"limit": integer(1, 100)}, changelog_draft, {"limit": 10},
          lambda r, _w: "markdown" in r, required=[])

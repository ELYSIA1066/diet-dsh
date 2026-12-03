"""PDF, DOCX, PPTX, OCR, SVG, QR, HTML, Whisper and HTTP tools."""
from io import BytesIO
import json
import subprocess
import sys

from core import OUT, SRC, ToolError, array, choice, integer, obj, text


def _run_py(script, payload, *, timeout=60):
    proc = subprocess.run(
        [sys.executable, "-B", "-X", "utf8", "-c", script],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if proc.returncode != 0:
        raise ToolError((proc.stderr or proc.stdout).strip()[:300] or "Subprocess failed")
    return json.loads(proc.stdout)


def register_office_media(c):
    # --- pdf.* ---
    def pdf_info(w, a):
        from PyPDF2 import PdfReader
        reader = PdfReader(str(w.path(a["src"])))
        meta = {str(k).lstrip("/"): str(v)[:200] for k, v in (reader.metadata or {}).items()}
        return {"pages": len(reader.pages), "encrypted": reader.is_encrypted, "metadata": meta}

    c.add("pdf.info", "Read page count, encryption flag, and metadata from a workspace PDF",
          {"src": SRC}, pdf_info, {"src": "sample.pdf"}, lambda r, _w: r.get("pages", 0) >= 1)

    def pdf_extract_text(w, a):
        from pdfminer.high_level import extract_text
        path = w.path(a["src"])
        start = a.get("start_page", 1)
        end = a.get("end_page")
        pages = list(range(start - 1, end)) if end else None
        content = extract_text(str(path), page_numbers=pages)
        return {"text": content, "chars": len(content)}

    c.add("pdf.extract_text", "Extract text from all or a page range (1-based) of a workspace PDF",
          {"src": SRC, "start_page": integer(1, 10000), "end_page": integer(1, 10000)},
          pdf_extract_text, {"src": "sample.pdf", "start_page": 1, "end_page": 1},
          lambda r, _w: isinstance(r.get("text"), str), required=["src"])

    def pdf_split(w, a):
        from PyPDF2 import PdfReader, PdfWriter
        reader = PdfReader(str(w.path(a["src"])))
        total = len(reader.pages)
        start = a["start_page"]
        end = a.get("end_page", start)
        if start < 1 or end > total or start > end:
            raise ToolError(f"Invalid page range {start}..{end} for {total}-page PDF")
        writer = PdfWriter()
        for idx in range(start - 1, end):
            writer.add_page(reader.pages[idx])
        def _write(p):
            with p.open("wb") as handle:
                writer.write(handle)
        return w.write(a["out"], _write)

    c.add("pdf.split", "Extract a 1-based page range from a PDF into a new workspace PDF",
          {"src": SRC, "start_page": integer(1, 10000), "end_page": integer(1, 10000), "out": OUT},
          pdf_split, {"src": "sample.pdf", "start_page": 1, "end_page": 1, "out": "split.pdf"},
          lambda r, w: (w.root / r["path"]).is_file(), required=["src", "start_page", "out"])

    def pdf_merge(w, a):
        from PyPDF2 import PdfMerger
        merger = PdfMerger()
        try:
            for item in a["sources"]:
                merger.append(str(w.path(item)))
            def _write(p):
                with p.open("wb") as handle:
                    merger.write(handle)
            return w.write(a["out"], _write)
        finally:
            merger.close()

    c.add("pdf.merge", "Merge multiple workspace PDFs in order into a new output PDF",
          {"sources": array(SRC, 2, 32), "out": OUT}, pdf_merge,
          {"sources": ["a.pdf", "b.pdf"], "out": "merged.pdf"},
          lambda r, w: (w.root / r["path"]).is_file())

    # --- docx.* ---
    def docx_extract_text(w, a):
        from docx import Document
        doc = Document(str(w.path(a["src"])))
        paragraphs = [p.text for p in doc.paragraphs if p.text.strip()]
        tables = [[[cell.text.strip() for cell in row.cells] for row in table.rows] for table in doc.tables]
        return {"paragraphs": paragraphs, "tables": tables}

    c.add("docx.extract_text", "Extract non-empty paragraphs and tables from a Word (.docx) file",
          {"src": SRC}, docx_extract_text, {"src": "sample.docx"},
          lambda r, _w: isinstance(r.get("paragraphs"), list))

    def docx_to_markdown(w, a):
        import mammoth
        with w.path(a["src"]).open("rb") as f:
            result = mammoth.convert_to_markdown(f)
        return {"markdown": result.value, "warnings": [m.message for m in result.messages[:10]]}

    c.add("docx.to_markdown", "Convert a Word (.docx) document into Markdown text",
          {"src": SRC}, docx_to_markdown, {"src": "sample.docx"},
          lambda r, _w: isinstance(r.get("markdown"), str))

    def docx_create(w, a):
        from docx import Document
        doc = Document()
        if a.get("title"):
            doc.add_heading(a["title"], level=0)
        for sec in a["sections"]:
            if sec.get("heading"):
                doc.add_heading(sec["heading"], level=1)
            for para in sec.get("paragraphs", []):
                doc.add_paragraph(para)
        return w.write(a["out"], lambda p: doc.save(str(p)))

    c.add("docx.create", "Create a structured Word (.docx) document from title and sections",
          {"out": OUT, "title": text("Document title"),
           "sections": array(obj({"heading": text("Section heading"), "paragraphs": array(text("Paragraph", maximum=4000), 1, 50)}, required=["paragraphs"]), 1, 50)},
          docx_create, {"out": "out.docx", "title": "Report", "sections": [{"heading": "Intro", "paragraphs": ["Hello"]}]},
          lambda r, w: (w.root / r["path"]).is_file(), required=["out", "sections"])

    # --- pptx.* ---
    def pptx_inspect(w, a):
        from pptx import Presentation
        prs = Presentation(str(w.path(a["src"])))
        slides = []
        for idx, slide in enumerate(prs.slides, 1):
            texts = [shape.text.strip() for shape in slide.shapes if getattr(shape, "has_text_frame", False) and shape.text.strip()]
            notes = slide.notes_slide.notes_text_frame.text.strip() if slide.has_notes_slide else ""
            slides.append({"index": idx, "texts": texts, "notes": notes})
        return {"slide_count": len(slides), "slides": slides}

    c.add("pptx.inspect", "Inspect slide count, text frames, and speaker notes of a PowerPoint (.pptx) file",
          {"src": SRC}, pptx_inspect, {"src": "sample.pptx"},
          lambda r, _w: r.get("slide_count", 0) >= 1)

    def pptx_create(w, a):
        from pptx import Presentation
        prs = Presentation()
        for item in a["slides"]:
            slide = prs.slides.add_slide(prs.slide_layouts[1])
            slide.shapes.title.text = item["title"]
            body = slide.placeholders[1].text_frame
            bullets = item.get("bullets", [])
            if bullets:
                body.text = bullets[0]
                for bullet in bullets[1:]:
                    p = body.add_paragraph()
                    p.text = bullet
        return w.write(a["out"], lambda p: prs.save(str(p)))

    c.add("pptx.create", "Create a PowerPoint (.pptx) deck from slide titles and bullet points",
          {"out": OUT, "slides": array(obj({"title": text("Slide title"), "bullets": array(text("Bullet", maximum=500), 1, 20)}, required=["title"]), 1, 50)},
          pptx_create, {"out": "out.pptx", "slides": [{"title": "Overview", "bullets": ["Item 1"]}]},
          lambda r, w: (w.root / r["path"]).is_file())

    # --- ocr.* ---
    def ocr_read_image(w, a):
        path = w.path(a["src"])
        script = (
            "import json, sys\n"
            "from rapidocr_onnxruntime import RapidOCR\n"
            "req = json.loads(sys.stdin.read())\n"
            "result, _ = RapidOCR()(req['path'])\n"
            "lines = [{'text': txt, 'confidence': round(float(score), 4), 'box': [[int(x), int(y)] for x, y in box]} "
            "for box, txt, score in (result or [])]\n"
            "print(json.dumps({'count': len(lines), 'text': '\\n'.join(x['text'] for x in lines), 'lines': lines}, ensure_ascii=False))\n"
        )
        return _run_py(script, {"path": str(path)}, timeout=30)

    c.add("ocr.read_image", "Run local offline Chinese/English OCR on a workspace image using RapidOCR",
          {"src": SRC}, ocr_read_image, {"src": "ocr.png"},
          lambda r, _w: isinstance(r.get("lines"), list))

    # --- audio_ai.* ---
    def audio_tags(w, a):
        import mutagen
        media = mutagen.File(str(w.path(a["src"])))
        if media is None:
            raise ToolError("Unsupported or unreadable audio format")
        info = media.info
        tags = {str(k): str(v)[:200] for k, v in (media.tags or {}).items()}
        return {"duration_seconds": round(float(getattr(info, "length", 0.0)), 3),
                "bitrate": getattr(info, "bitrate", None),
                "sample_rate": getattr(info, "sample_rate", None),
                "channels": getattr(info, "channels", None),
                "tags": tags}

    c.add("audio_ai.tags", "Read audio duration, bitrate, sample rate, and metadata tags via mutagen",
          {"src": SRC}, audio_tags, {"src": "tone.wav"},
          lambda r, _w: "duration_seconds" in r)

    def audio_transcribe(w, a):
        path = w.path(a["src"])
        script = (
            "import json, sys\n"
            "from faster_whisper import WhisperModel\n"
            "req = json.loads(sys.stdin.read())\n"
            "model = WhisperModel(req['model'], device=req['device'], compute_type=req['compute_type'])\n"
            "segments, info = model.transcribe(req['path'], language=req.get('language'))\n"
            "items = [{'start': round(s.start, 2), 'end': round(s.end, 2), 'text': s.text.strip()} for s in segments]\n"
            "print(json.dumps({'language': info.language, 'duration': round(info.duration, 2), "
            "'text': ' '.join(x['text'] for x in items), 'segments': items}, ensure_ascii=False))\n"
        )
        return _run_py(script, {
            "path": str(path),
            "model": a.get("model", "tiny"),
            "device": a.get("device", "cpu"),
            "compute_type": a.get("compute_type", "int8"),
            "language": a.get("language"),
        }, timeout=120)

    c.add("audio_ai.transcribe", "Transcribe local audio or video speech to timestamped segments via faster-whisper",
          {"src": SRC, "model": choice("tiny", "base", "small", "medium"),
           "language": text("Optional ISO language code e.g. zh, en"),
           "device": choice("cpu", "cuda"), "compute_type": choice("int8", "float16", "float32")},
          audio_transcribe, {"src": "tone.wav", "model": "tiny", "device": "cpu", "compute_type": "int8"},
          lambda r, _w: isinstance(r.get("segments"), list), required=["src"])

    # --- svg.* & qr.* ---
    def svg_render_png(w, a):
        import resvg_py
        svg_text = w.read_text(a["src"])
        png_bytes = resvg_py.svg_to_bytes(svg_string=svg_text, zoom=a.get("zoom", 1.0))
        return w.write_bytes(a["out"], png_bytes)

    c.add("svg.render_png", "Rasterize a workspace SVG file into a PNG image via resvg_py",
          {"src": SRC, "out": OUT, "zoom": integer(1, 8)},
          svg_render_png, {"src": "icon.svg", "out": "icon.png", "zoom": 2},
          lambda r, w: (w.root / r["path"]).read_bytes().startswith(b"\x89PNG"), required=["src", "out"])

    def qr_generate(w, a):
        import qrcode
        img = qrcode.make(a["text"], box_size=a.get("box_size", 10), border=a.get("border", 4))
        buf = BytesIO()
        img.save(buf, format="PNG")
        return w.write_bytes(a["out"], buf.getvalue())

    c.add("qr.generate", "Generate a QR code PNG image in the workspace from text or URL",
          {"text": text("Content to encode", maximum=2000), "out": OUT,
           "box_size": integer(2, 30), "border": integer(1, 12)},
          qr_generate, {"text": "https://example.com", "out": "qr.png"},
          lambda r, w: (w.root / r["path"]).read_bytes().startswith(b"\x89PNG"), required=["text", "out"])

    # --- html.* ---
    def html_extract_text(w, a):
        from bs4 import BeautifulSoup
        soup = BeautifulSoup(w.read_text(a["src"]), "lxml")
        for tag in soup(["script", "style"]):
            tag.decompose()
        title = soup.title.string.strip() if soup.title and soup.title.string else ""
        links = [{"text": el.get_text(" ", strip=True)[:120], "href": el["href"]} for el in soup.find_all("a", href=True)[:100]]
        body = "\n".join(line.strip() for line in soup.get_text("\n").splitlines() if line.strip())
        return {"title": title, "text": body, "links": links}

    c.add("html.extract_text", "Extract title, clean body text, and links from a workspace HTML file",
          {"src": SRC}, html_extract_text, {"src": "page.html"},
          lambda r, _w: isinstance(r.get("text"), str))

    def html_extract_tables(w, a):
        from bs4 import BeautifulSoup
        soup = BeautifulSoup(w.read_text(a["src"]), "lxml")
        tables = []
        for table in soup.find_all("table")[:20]:
            rows = [[cell.get_text(" ", strip=True) for cell in tr.find_all(["th", "td"])] for tr in table.find_all("tr")]
            tables.append([row for row in rows if row])
        return {"table_count": len(tables), "tables": tables}

    c.add("html.extract_tables", "Extract HTML <table> elements from a workspace HTML file into JSON arrays",
          {"src": SRC}, html_extract_tables, {"src": "page.html"},
          lambda r, _w: isinstance(r.get("tables"), list))

    # --- web.* ---
    def web_fetch_text(_w, a):
        import httpx
        from bs4 import BeautifulSoup
        if not a["url"].startswith(("https://", "http://")):
            raise ToolError("Only http(s) URLs are allowed")
        with httpx.Client(follow_redirects=True, timeout=a.get("timeout", 15)) as client:
            resp = client.get(a["url"])
            resp.raise_for_status()
        soup = BeautifulSoup(resp.text, "lxml")
        for tag in soup(["script", "style"]):
            tag.decompose()
        title = soup.title.string.strip() if soup.title and soup.title.string else ""
        body = "\n".join(line.strip() for line in soup.get_text("\n").splitlines() if line.strip())
        return {"status": resp.status_code, "url": str(resp.url), "title": title, "text": body[:a.get("max_chars", 20000)]}

    c.add("web.fetch_text", "Fetch a public HTTP(S) web page and extract its title and clean text",
          {"url": text("Public HTTP(S) URL", maximum=2000), "timeout": integer(1, 60), "max_chars": integer(200, 100000)},
          web_fetch_text, {"url": "https://example.com/"},
          lambda r, _w: r.get("status") == 200, required=["url"])

    def web_http_request(_w, a):
        import httpx
        if not a["url"].startswith(("https://", "http://")):
            raise ToolError("Only http(s) URLs are allowed")
        with httpx.Client(follow_redirects=True, timeout=a.get("timeout", 15)) as client:
            resp = client.request(
                a.get("method", "GET"),
                a["url"],
                headers=a.get("headers"),
                json=a.get("json_body"),
            )
        return {
            "status": resp.status_code,
            "headers": {k: v for k, v in list(resp.headers.items())[:30]},
            "body": resp.text[:a.get("max_chars", 20000)],
        }

    c.add("web.http_request", "Send a structured HTTP GET/POST/HEAD request and inspect status, headers, and body",
          {"url": text("HTTP(S) URL", maximum=2000), "method": choice("GET", "POST", "HEAD"),
           "headers": {"type": "object"}, "json_body": {"type": "object"},
           "timeout": integer(1, 60), "max_chars": integer(200, 100000)},
          web_http_request, {"url": "https://example.com/", "method": "GET"},
          lambda r, _w: isinstance(r.get("status"), int), required=["url"])

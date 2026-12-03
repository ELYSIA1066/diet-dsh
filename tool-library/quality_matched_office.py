"""Build actual office files from bounded data and verify their contents after reopening."""
from io import BytesIO


def nonempty_text(value):
    return (isinstance(value, str) and 0 < len(value) <= 1000 and
            all(32 <= ord(character) < 0xD800 or 0xE000 <= ord(character) < 0xFFFE or ord(character) >= 0x10000
                for character in value))


def rectangular(rows):
    if not isinstance(rows, list) or not 1 <= len(rows) <= 20:
        return False
    if not isinstance(rows[0], list) or not 1 <= len(rows[0]) <= 10:
        return False
    return all(isinstance(row, list) and len(row) == len(rows[0]) and all(map(nonempty_text, row)) for row in rows)


def pdf_source(labels):
    from PyPDF2 import PdfWriter
    from PyPDF2.generic import DecodedStreamObject, DictionaryObject, NameObject

    writer = PdfWriter()
    font = writer._add_object(DictionaryObject({NameObject("/Type"): NameObject("/Font"),
                                               NameObject("/Subtype"): NameObject("/Type1"),
                                               NameObject("/BaseFont"): NameObject("/Helvetica")}))
    for index, label in enumerate(labels):
        writer.add_blank_page(width=260 + 20 * index, height=140)
        page = writer.pages[-1]
        page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})})
        stream = DecodedStreamObject()
        stream.set_data(f"BT /F1 18 Tf 52 92 Td ({label}) Tj ET".encode("ascii"))
        page[NameObject("/Contents")] = writer._add_object(stream)
    target = BytesIO()
    writer.write(target)
    return target.getvalue()


def verify_pdfpages(job):
    from PyPDF2 import PdfReader, PdfWriter

    files, fixture = job["candidate"], job["fixture"]
    expected = fixture["expected"]
    if not isinstance(files, dict) or files.keys() != expected.keys():
        return False
    sources = {name: PdfReader(BytesIO(pdf_source(labels))) for name, labels in fixture["sources"].items()}
    for name, pages in files.items():
        if not isinstance(pages, list) or len(pages) != len(expected[name]):
            return False
        writer = PdfWriter()
        for item in pages:
            if not isinstance(item, dict) or not item.keys() <= {"source", "page", "rotation"}:
                return False
            source, index, rotation = item.get("source"), item.get("page"), item.get("rotation", 0)
            if (not isinstance(source, str) or source not in sources or type(index) is not int or
                    not 1 <= index <= len(fixture["sources"][source]) or type(rotation) is not int or
                    rotation not in (0, 90, 180, 270)):
                return False
            original = sources[source].pages[index - 1]
            page = writer.add_page(original)
            page.rotate(rotation)
        output = BytesIO()
        writer.write(output)
        restored = PdfReader(output)
        observed = [[page.extract_text().strip(), page.rotation, int(page.mediabox.width)] for page in restored.pages]
        if observed != expected[name] or any(page.mediabox.height != 140 for page in restored.pages):
            return False
    return True


def verify_word(job):
    from docx import Document
    from docx.oxml.ns import qn
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    blocks = job["candidate"]
    if not isinstance(blocks, list) or len(blocks) != len(job["fixture"]):
        return False
    document = Document()
    for block in blocks:
        if not isinstance(block, dict):
            return False
        table_block = block.keys() == {"rows"} or (block.keys() == {"rows", "style"} and block["style"] == "Table")
        if table_block and rectangular(block["rows"]):
            rows = block["rows"]
            table = document.add_table(rows=len(rows), cols=len(rows[0]))
            for r, row in enumerate(rows):
                for c, cell in enumerate(row):
                    table.cell(r, c).text = cell
        elif (block.keys() == {"text", "style"} and nonempty_text(block["text"]) and
              block["style"] in ("Title", "Heading 1", "Heading 2", "Normal", "List Bullet")):
            document.add_paragraph(block["text"], style=block["style"])
        else:
            return False

    output = BytesIO()
    document.save(output)
    restored = Document(output)
    observed = []
    for node in restored.element.body:
        if node.tag == qn("w:p"):
            paragraph = Paragraph(node, restored)
            observed.append({"style": paragraph.style.name, "text": paragraph.text})
        elif node.tag == qn("w:tbl"):
            table = Table(node, restored)
            observed.append({"rows": [[cell.text for cell in row.cells] for row in table.rows]})
    return observed == job["fixture"]


def verify_slides(job):
    from pptx import Presentation
    from pptx.util import Inches

    slides, fixture = job["candidate"], job["fixture"]
    if not isinstance(slides, list) or len(slides) != len(fixture["slides"]):
        return False
    presentation = Presentation()
    for item in slides:
        if not isinstance(item, dict) or not nonempty_text(item.get("title")) or not nonempty_text(item.get("notes")):
            return False
        if item.keys() == {"title", "notes", "bullets"}:
            lines = item["bullets"]
            if not isinstance(lines, list) or not 1 <= len(lines) <= 12 or not all(map(nonempty_text, lines)):
                return False
            slide = presentation.slides.add_slide(presentation.slide_layouts[1])
            frame = slide.placeholders[1].text_frame
            frame.text = "\n".join(lines)
        elif item.keys() == {"title", "notes", "table"} and rectangular(item["table"]):
            rows = item["table"]
            slide = presentation.slides.add_slide(presentation.slide_layouts[5])
            table = slide.shapes.add_table(len(rows), len(rows[0]), Inches(1), Inches(2), Inches(8), Inches(3)).table
            for r, row in enumerate(rows):
                for c, cell in enumerate(row):
                    table.cell(r, c).text = cell
        else:
            return False
        slide.shapes.title.text = item["title"]
        slide.notes_slide.notes_text_frame.text = item["notes"]

    output = BytesIO()
    presentation.save(output)
    observed = []
    for slide in Presentation(output).slides:
        if len(slide.shapes) != 2 or not slide.shapes.title or not slide.has_notes_slide:
            return False
        non_title = next(shape for shape in slide.shapes if shape.shape_id != slide.shapes.title.shape_id)
        item = {"title": slide.shapes.title.text, "notes": slide.notes_slide.notes_text_frame.text}
        if non_title.has_table:
            item["table"] = [[cell.text for cell in row.cells] for row in non_title.table.rows]
        elif non_title.is_placeholder and non_title.has_text_frame:
            item["bullets"] = [paragraph.text for paragraph in non_title.text_frame.paragraphs]
        else:
            return False
        observed.append(item)
    if fixture["note_period_optional"]:
        # The task states the multilingual notes as prose, where the closing period is ambiguous.
        strip_period = lambda items: [item | {"notes": item["notes"].removesuffix(".")} for item in items]
        return strip_period(observed) == strip_period(fixture["slides"])
    return observed == fixture["slides"]

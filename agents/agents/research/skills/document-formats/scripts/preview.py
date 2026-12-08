"""Shows what an exported file holds, so it can be checked before it is delivered.

    python ../skills/document-formats/scripts/preview.py out/report.pdf [--pages 3-4]

A PDF's pages are drawn as pictures you are shown, two at a time. Slides, a Word file and a
workbook are outlined as text: each slide's title and how much it says, a document's headings, and
each sheet's size and header, with anything that looks wrong marked `!`.
"""

import argparse
import re
import sys
from pathlib import Path

import pymupdf
from docx import Document
from openpyxl import load_workbook
from pptx import Presentation
from pptx.enum.shapes import MSO_SHAPE_TYPE

MAX_PAGES_SHOWN = 2
MAX_SLIDE_WORDS = 60
PREVIEW_DPI = 80
PREVIEWS = Path("out/preview")


def page_numbers(wanted, count):
    match = re.fullmatch(r"(\d+)(?:-(\d+))?", wanted or "1-2")

    if not match:
        sys.exit('Give --pages as one page or a range, such as "3" or "3-4"')

    first, last = int(match.group(1)), int(match.group(2) or match.group(1))

    return [number for number in range(first, last + 1) if 1 <= number <= count][:MAX_PAGES_SHOWN]


def preview_pdf(path, wanted):
    with pymupdf.open(path) as document:
        numbers = page_numbers(wanted, document.page_count)

        PREVIEWS.mkdir(parents=True, exist_ok=True)

        for number in numbers:
            picture = PREVIEWS / f"{path.stem}-p{number}.png"

            document[number - 1].get_pixmap(dpi=PREVIEW_DPI).save(picture)
            print(f"view: {picture}")

        words = sum(len(page.get_text().split()) for page in document)

        print(f"{path}: {document.page_count} pages, {words:,} words. Showing {', '.join(f'page {number}' for number in numbers) or 'no page'}.")


def preview_slides(path):
    for number, slide in enumerate(Presentation(path).slides, start=1):
        title = slide.shapes.title.text_frame.text.strip() if slide.shapes.title is not None else ""
        cells = [cell.text for shape in slide.shapes if shape.has_table for row in shape.table.rows for cell in row.cells]
        words = sum(len(text.split()) for text in [*cells, *(shape.text_frame.text for shape in slide.shapes if shape.has_text_frame)])
        pictures = sum(1 for shape in slide.shapes if shape.shape_type == MSO_SHAPE_TYPE.PICTURE)
        marks = [*([] if title else ["no title"]), *([f"over {MAX_SLIDE_WORDS} words"] if words > MAX_SLIDE_WORDS else [])]

        print(f"{'!' if marks else ' '} slide {number}: {title or '(untitled)'} ({words} words, {pictures} pictures){' ! ' + ', '.join(marks) if marks else ''}")


def preview_document(path):
    document = Document(path)
    headings = [paragraph for paragraph in document.paragraphs if paragraph.style.name.startswith(("Heading", "Title"))]
    words = sum(len(paragraph.text.split()) for paragraph in document.paragraphs)

    for heading in headings:
        level = re.search(r"\d+", heading.style.name)

        print(f"{'  ' * (int(level.group()) - 1 if level else 0)}{heading.text.strip()}")

    print(f"{path}: {len(headings)} headings, {words:,} words outside tables, {len(document.tables)} tables, {len(document.inline_shapes)} pictures.")


def preview_workbook(path):
    for sheet in load_workbook(path).worksheets:
        header = [cell.value for cell in sheet[1]]
        blank = sum(1 for value in header if value in (None, ""))
        formulas = sum(1 for row in sheet.iter_rows() for cell in row if isinstance(cell.value, str) and cell.value.startswith("="))
        marks = [*([f"{blank} columns without a header"] if blank else []), *(["no rows under the header"] if sheet.max_row < 2 else [])]

        print(f"{'!' if marks else ' '} {sheet.title}: {sheet.max_row - 1} rows, {sheet.max_column} columns, {formulas} formulas{' ! ' + ', '.join(marks) if marks else ''}")
        print(f"    {', '.join(str(value) for value in header)}")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)

    parser.add_argument("file", type=Path)
    parser.add_argument("--pages", help='the pages of a PDF to show, such as "3" or "3-4"; the first two by default')

    options = parser.parse_args()

    if not options.file.is_file():
        sys.exit(f"There is no file at {options.file}")

    match options.file.suffix.lower():
        case ".pdf":
            preview_pdf(options.file, options.pages)
        case ".pptx":
            preview_slides(options.file)
        case ".docx":
            preview_document(options.file)
        case ".xlsx":
            preview_workbook(options.file)
        case _:
            sys.exit(f"{options.file.name} isn't a PDF, PPTX, DOCX or XLSX file. Read an HTML file with `view`")


if __name__ == "__main__":
    main()

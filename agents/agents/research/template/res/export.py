"""Exports the report to the file a reader asked for: PDF, Word, slides, a workbook, a dataset, one HTML page or a dashboard.

PDF, Word, slides and HTML come from markdown through pandoc, with every standing citation as a
footnote. A workbook comes from CSV files, a sheet each, with the sources listed on a last sheet.
A dataset is one CSV file, checked to be a table. A dashboard comes from `dashboard.json`.
"""

import csv
import re
import shutil
from pathlib import Path

from chart import number
from cite import rendered
from common import OUT, PROJECT, REPORT, counted, fail, project_path, relative, run, size_note, write_text
from dashboard import dashboard
from sources import load_index
from web import optional

FORMATS = ("pdf", "docx", "pptx", "xlsx", "csv", "html", "dashboard")
SLIDES = PROJECT / "slides.md"
DATA = PROJECT / "data"
STYLESHEET = Path(__file__).parent / "assets" / "report.css"
PANDOC_TIMEOUT_SECONDS = 180
MARKDOWN_DIALECT = "markdown+pipe_tables+footnotes-implicit_figures"
MAX_SHEET_NAME_CHARS = 31
MAX_COLUMN_WIDTH = 60
TITLE = re.compile(r"^#\s+(.+)$", re.MULTILINE)


def markdown_input(given, target):
    """Picks the markdown a document is made from: the file given, or the slides or the report by default."""

    if given:
        return project_path(given[0])

    if target == "pptx":
        if not SLIDES.exists():
            fail("Slides are made from slides.md: a `# Title`, then a `## Heading` per slide over a few bullets. Write it first")

        return SLIDES

    return REPORT


def pandoc_arguments(target, title):
    """Lists what pandoc is told for each kind of document, beyond its input and output."""

    match target:
        case "pdf":
            return ["--pdf-engine=typst", "-V", "papersize=a4", "-V", "margin.x=2.4cm", "-V", "margin.y=2.6cm", "-V", "fontsize=10.5pt"]
        case "docx":
            return []
        case "pptx":
            return ["--slide-level=2"]
        case "html":
            return ["--to=html5", "--standalone", "--embed-resources", f"--css={STYLESHEET}", "--metadata", f"pagetitle={title}"]
        case _:
            fail(f"`res export` doesn't make {target} from markdown")


def document(target, given, name):
    """Makes a PDF, a Word file, slides or an HTML page from markdown, with citations as footnotes."""

    source = markdown_input(given, target)

    if not source.exists():
        fail(f"{relative(source)} doesn't exist yet")

    if shutil.which("pandoc") is None:
        fail("Making that document needs pandoc, which isn't installed here")

    text, unverified = rendered(source.read_text(encoding="utf-8"))
    title = (TITLE.search(text) or [None, source.stem])[1].strip()
    staged = OUT / f"{source.stem}.md"
    output = OUT / f"{name or source.stem}.{target}"

    write_text(staged, text)
    run(
        ["pandoc", staged, f"--from={MARKDOWN_DIALECT}", "--wrap=none", f"--resource-path={PROJECT}", "-o", output, *pandoc_arguments(target, title)],
        cwd=PROJECT,
        timeout=PANDOC_TIMEOUT_SECONDS,
    )

    print(f"Wrote {relative(output)}, {size_note(output)}." + (f" It marks {counted(unverified, 'citation')} that didn't stand as unverified." if unverified else ""))


def sheet_name(path, taken):
    """Names a sheet after its file, within what a workbook allows, and unlike every sheet before it."""

    base = re.sub(r"[\[\]:*?/\\]", "-", path.stem)[:MAX_SHEET_NAME_CHARS] or "Sheet"
    name = base
    count = 2

    while name.lower() in taken:
        name = f"{base[: MAX_SHEET_NAME_CHARS - len(str(count)) - 1]}-{count}"
        count += 1

    taken.add(name.lower())

    return name


def fill_sheet(sheet, rows, styles):
    """Writes a table to a sheet: a bold header that stays in view, numbers as numbers, and columns wide enough to read."""

    for row in rows:
        sheet.append([cell if number(cell) is None or re.search(r"[%$€£]", cell) else number(cell) for cell in row])

    for cell in sheet[1]:
        cell.font = styles.Font(bold=True)

    sheet.freeze_panes = "A2"
    sheet.auto_filter.ref = sheet.dimensions

    for index, cells in enumerate(zip(*rows), start=1):
        width = min(MAX_COLUMN_WIDTH, 2 + max(len(str(cell)) for cell in cells))
        sheet.column_dimensions[sheet.cell(row=1, column=index).column_letter].width = width


def workbook(given, name):
    """Makes a workbook from CSV files, a sheet each, with the project's sources listed on a last sheet.

    Fails when there is no CSV file to put in it.
    """

    openpyxl = optional("openpyxl")

    if openpyxl is None:
        fail("Making a workbook needs openpyxl, which isn't installed here")

    styles = optional("openpyxl.styles")
    files = [project_path(path) for path in given] or sorted(DATA.glob("*.csv"))
    missing = [relative(path) for path in files if not path.is_file()]

    if missing or not files:
        fail(f"There is no file at {', '.join(missing)}" if missing else "A workbook is made from CSV files: give some, or save them under data/")

    book = openpyxl.Workbook()
    taken = set()

    book.remove(book.active)

    for path in files:
        with open(path, newline="", encoding="utf-8-sig") as handle:
            rows = [row for row in csv.reader(handle) if row]

        if not rows:
            fail(f"{relative(path)} is empty")

        fill_sheet(book.create_sheet(sheet_name(path, taken)), rows, styles)

    sources = [["id", "title", "address", "read"], *[[source["id"], source["title"], source["url"], source["fetched"][:10]] for source in load_index()["sources"]]]

    fill_sheet(book.create_sheet(sheet_name(Path("Sources"), taken)), sources, styles)

    output = OUT / f"{name or 'report'}.xlsx"

    output.parent.mkdir(parents=True, exist_ok=True)
    book.save(output)
    print(f"Wrote {relative(output)}, {size_note(output)}: {counted(len(files), 'sheet')} of data and one of sources.")


def dataset(given, name):
    """Writes one CSV file out as a dataset that a spreadsheet or a script opens as it stands.

    Fails on what isn't a table: no data under the header, a column with no name or a repeated one,
    and a row with more or fewer cells than the header.
    """

    files = [project_path(path) for path in given] or sorted(DATA.glob("*.csv"))

    if len(files) != 1:
        held = f" data/ holds {', '.join(path.name for path in files)}." if files else ""

        fail(f"A dataset is one CSV file. Name it, such as `res export --to csv data/sales.csv`.{held}")

    path = files[0]

    if not path.is_file():
        fail(f"There is no file at {relative(path)}")

    with open(path, newline="", encoding="utf-8-sig") as handle:
        rows = [row for row in csv.reader(handle) if any(cell.strip() for cell in row)]

    if len(rows) < 2:
        fail(f"{relative(path)} holds no row of data under its header")

    header = [cell.strip() for cell in rows[0]]
    unnamed = [str(index) for index, cell in enumerate(header, start=1) if not cell]
    repeated = sorted({cell for cell in header if cell and header.count(cell) > 1})
    uneven = [str(index) for index, row in enumerate(rows[1:], start=2) if len(row) != len(header)]

    problems = [
        *([f"Column {', '.join(unnamed)} has no name in the header"] if unnamed else []),
        *([f"The header names {', '.join(repeated)} more than once"] if repeated else []),
        *([f"Row {', '.join(uneven[:10])} doesn't have the header's {counted(len(header), 'cell')}"] if uneven else []),
    ]

    if problems:
        fail(f"{relative(path)} isn't a table yet:\n" + "\n".join(f"- {problem}" for problem in problems))

    output = OUT / f"{name or path.stem}.csv"

    output.parent.mkdir(parents=True, exist_ok=True)

    with open(output, "w", newline="", encoding="utf-8") as handle:
        csv.writer(handle, lineterminator="\n").writerows([header, *rows[1:]])

    print(f"Wrote {relative(output)}, {size_note(output)}: {counted(len(rows) - 1, 'row')} of {counted(len(header), 'column')}.")


def export(target, given, name):
    match target:
        case "xlsx":
            workbook(given, name)
        case "csv":
            dataset(given, name)
        case "dashboard":
            dashboard(given, name)
        case _:
            document(target, given, name)

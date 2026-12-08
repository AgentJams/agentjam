"""Reads and writes the spreadsheets people keep lists in: CSV and XLSX, with the standard library alone."""

import csv
import io
import json
import re
import zipfile
from pathlib import Path
from xml.etree import ElementTree
from xml.sax.saxutils import escape

from common import fail, read_jsonl, relative

MAIN = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
RELATIONSHIP = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
PACKAGE_RELATIONSHIP = "{http://schemas.openxmlformats.org/package/2006/relationships}"

# WARNING: a spreadsheet opening a CSV runs a cell that starts with one of these as a formula, so a value
# taken from a web page could run one on whoever opens the export. Such a cell is written with a leading
# apostrophe instead, unless it is plainly a phone number. XLSX cells are typed as text and never run.
FORMULA_STARTS = ("=", "+", "-", "@", "\t", "\r")
PHONE_NUMBER = re.compile(r"\+[\d\s().-]+")

MIN_COLUMN_WIDTH = 10
MAX_COLUMN_WIDTH = 60

CONTENT_TYPES = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>"""

ROOT_RELATIONSHIPS = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"""

WORKBOOK = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets><sheet name="{name}" sheetId="1" r:id="rId1"/></sheets>
</workbook>"""

WORKBOOK_RELATIONSHIPS = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>"""

STYLES = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>"""

SHEET = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<cols>{columns}</cols>
<sheetData>{rows}</sheetData>
</worksheet>"""


def plain_cell(value):
    return "" if value is None else str(value)


def safe(value):
    """Turns a value into the text of a CSV cell that a spreadsheet won't run as a formula."""

    text = plain_cell(value)
    runs = text.startswith(FORMULA_STARTS) and not PHONE_NUMBER.fullmatch(text)

    return f"'{text}" if runs else text


def column_letters(index):
    """Names a column the way a spreadsheet does: 0 is A, 25 is Z, 26 is AA."""

    letters = ""
    index += 1

    while index:
        index, remainder = divmod(index - 1, 26)
        letters = chr(ord("A") + remainder) + letters

    return letters


def column_index(reference):
    """Reads the column of a cell reference such as "AB12" as a number, where A is 0."""

    index = 0

    for letter in re.match(r"[A-Z]+", reference).group():
        index = index * 26 + ord(letter) - ord("A") + 1

    return index - 1


def write_csv(path, headers, rows):
    """Writes rows under a header row as CSV that Excel opens with its accents intact."""

    with open(path, "w", newline="", encoding="utf-8-sig") as file:
        writer = csv.writer(file)

        writer.writerow(headers)
        writer.writerows([[safe(value) for value in row] for row in rows])


def xml_text(text):
    return escape(re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", text))


def sheet_row(number, values, style):
    cells = "".join(
        f'<c r="{column_letters(index)}{number}" t="inlineStr"{style}><is><t xml:space="preserve">{xml_text(plain_cell(value))}</t></is></c>'
        for index, value in enumerate(values)
    )

    return f'<row r="{number}">{cells}</row>'


def write_xlsx(path, headers, rows, sheet_name="Prospects"):
    """Writes rows under a bold, frozen header row as an XLSX workbook with one sheet of text cells."""

    widths = [
        min(MAX_COLUMN_WIDTH, max([MIN_COLUMN_WIDTH, len(header) + 2, *(len(plain_cell(row[index])) + 2 for row in rows)]))
        for index, header in enumerate(headers)
    ]
    columns = "".join(f'<col min="{index}" max="{index}" width="{width}" customWidth="1"/>' for index, width in enumerate(widths, start=1))
    body = [sheet_row(1, headers, ' s="1"'), *(sheet_row(number, row, "") for number, row in enumerate(rows, start=2))]

    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as workbook:
        workbook.writestr("[Content_Types].xml", CONTENT_TYPES)
        workbook.writestr("_rels/.rels", ROOT_RELATIONSHIPS)
        workbook.writestr("xl/workbook.xml", WORKBOOK.format(name=xml_text(sheet_name)))
        workbook.writestr("xl/_rels/workbook.xml.rels", WORKBOOK_RELATIONSHIPS)
        workbook.writestr("xl/styles.xml", STYLES)
        workbook.writestr("xl/worksheets/sheet1.xml", SHEET.format(columns=columns, rows="".join(body)))


def first_sheet(workbook):
    """Finds the path of a workbook's first sheet through its relationships."""

    sheets = ElementTree.fromstring(workbook.read("xl/workbook.xml")).find(f"{MAIN}sheets")
    relationship_id = sheets[0].get(f"{RELATIONSHIP}id")
    relationships = ElementTree.fromstring(workbook.read("xl/_rels/workbook.xml.rels"))
    target = next(item.get("Target") for item in relationships.iter(f"{PACKAGE_RELATIONSHIP}Relationship") if item.get("Id") == relationship_id)

    return target.lstrip("/") if target.startswith("/") else f"xl/{target}"


def shared_strings(workbook):
    if "xl/sharedStrings.xml" not in workbook.namelist():
        return []

    items = ElementTree.fromstring(workbook.read("xl/sharedStrings.xml")).iter(f"{MAIN}si")

    return ["".join(text.text or "" for text in item.iter(f"{MAIN}t")) for item in items]


def cell_text(cell, strings):
    kind = cell.get("t")
    value = cell.findtext(f"{MAIN}v")

    if kind == "inlineStr":
        return "".join(text.text or "" for text in cell.iter(f"{MAIN}t"))

    if kind == "s" and value is not None:
        return strings[int(value)]

    return value or ""


def read_xlsx(path):
    """Reads the first sheet of an XLSX workbook as rows of text, one list per row."""

    try:
        with zipfile.ZipFile(path) as workbook:
            strings = shared_strings(workbook)
            sheet = ElementTree.fromstring(workbook.read(first_sheet(workbook)))
    except (zipfile.BadZipFile, KeyError, ElementTree.ParseError, StopIteration, IndexError):
        fail(f"{relative(path)} isn't an XLSX workbook this can read. Save it as CSV and attach that instead")

    table = []

    for row in sheet.iter(f"{MAIN}row"):
        cells = {column_index(cell.get("r")): cell_text(cell, strings) for cell in row.iter(f"{MAIN}c") if cell.get("r")}

        table.append([cells.get(index, "") for index in range(max(cells, default=-1) + 1)])

    return table


def read_delimited(path):
    text = Path(path).read_text(encoding="utf-8-sig", errors="replace")

    try:
        dialect = csv.Sniffer().sniff(text[:4096], delimiters=",;\t|")
    except csv.Error:
        dialect = csv.excel

    return list(csv.reader(io.StringIO(text), dialect))


def records(table):
    """Turns rows under a header row into one dictionary per row, skipping empty rows and unnamed columns."""

    filled = [row for row in table if any(str(value).strip() for value in row)]

    if not filled:
        return []

    headers = [str(header).strip() for header in filled[0]]

    return [{header: str(value).strip() for header, value in zip(headers, row) if header and str(value).strip()} for row in filled[1:]]


def read_json_records(path):
    try:
        value = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    except json.JSONDecodeError as error:
        fail(f"{relative(path)} isn't valid JSON: {error}")

    rows = next((item for item in value.values() if isinstance(item, list)), None) if isinstance(value, dict) else value

    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        fail(f"{relative(path)} must hold a list of objects, or an object with one")

    return rows


def read_records(path):
    """Reads a list from a CSV, TSV, XLSX, JSON or JSONL file as one dictionary per row."""

    path = Path(path)

    if not path.exists():
        fail(f"There is no file at {relative(path)}")

    match path.suffix.lower():
        case ".xlsx":
            return records(read_xlsx(path))
        case ".json":
            return read_json_records(path)
        case ".jsonl" | ".ndjson":
            return read_jsonl(path)
        case ".xls":
            fail(f"{relative(path)} is an old Excel workbook. Save it as XLSX or CSV and attach that instead")
        case _:
            return records(read_delimited(path))

"""Adds a row of formulas to a sheet of the workbook `res export --to xlsx` made: copy it, change the constants, and run it with `python <path>`.

A total written as a formula recalculates when a reader changes an input, which a pasted number
doesn't. Nothing here can evaluate a formula, so the script prints what each one should come to,
computed from the cells themselves, for you to check against the figure the report states.
"""

import sys
from pathlib import Path

from openpyxl import load_workbook
from openpyxl.styles import Font
from openpyxl.utils import get_column_letter

WORKBOOK = Path("out/report.xlsx")
SHEET = "acme"
LABEL = "Total"
FUNCTION = "SUM"
COLUMNS = ["revenue_usd_m"]
NUMBER_FORMAT = "#,##0"


def expected(function, values):
    match function:
        case "SUM":
            return sum(values)
        case "AVERAGE":
            return sum(values) / len(values)
        case "MIN":
            return min(values)
        case "MAX":
            return max(values)
        case _:
            sys.exit(f"This script checks SUM, AVERAGE, MIN and MAX, not {function}")


def main():
    if not WORKBOOK.is_file():
        sys.exit(f"There is no file at {WORKBOOK}. Make it first with `res export --to xlsx`")

    book = load_workbook(WORKBOOK)

    if SHEET not in book.sheetnames:
        sys.exit(f"{WORKBOOK} has no sheet named {SHEET}. Its sheets: {', '.join(book.sheetnames)}")

    sheet = book[SHEET]
    header = [cell.value for cell in sheet[1]]
    missing = [name for name in COLUMNS if name not in header]

    if missing:
        sys.exit(f"{SHEET} has no column named {', '.join(missing)}. Its columns: {', '.join(str(name) for name in header)}")

    last = sheet.max_row
    row = last + 1

    sheet.cell(row=row, column=1, value=LABEL).font = Font(bold=True)

    for name in COLUMNS:
        column = header.index(name) + 1
        letter = get_column_letter(column)
        values = [sheet.cell(row=number, column=column).value for number in range(2, last + 1)]

        if not all(isinstance(value, (int, float)) for value in values):
            sys.exit(f"{name} holds cells that aren't numbers, so a formula over it would be wrong")

        cell = sheet.cell(row=row, column=column, value=f"={FUNCTION}({letter}2:{letter}{last})")
        cell.font = Font(bold=True)
        cell.number_format = NUMBER_FORMAT
        print(f"{SHEET}!{letter}{row} holds {cell.value}, which should come to {expected(FUNCTION, values):,.2f}")

    book.save(WORKBOOK)
    print(f"Wrote {WORKBOOK}.")


if __name__ == "__main__":
    main()

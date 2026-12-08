"""An analysis script: copy it beside your data, change SOURCE, RESULT, KEY, VALUES and `compute`, and run it with `python <path>`.

It loads a table, checks it before trusting it, computes what the report needs, and writes the
result as a CSV that `res chart` and `res export --to xlsx` read. Keeping the script means the
figure a report states can be computed again when an input is corrected.
"""

import sys
from pathlib import Path

import pandas

SOURCE = Path("data/acme.csv")
RESULT = Path("data/acme-growth.csv")
KEY = "year"
VALUES = ["revenue_usd_m"]


def load(path):
    if not path.is_file():
        sys.exit(f"There is no file at {path}")

    table = pandas.read_csv(path, thousands=",")
    missing = [name for name in [KEY, *VALUES] if name not in table.columns]

    if missing:
        sys.exit(f"{path} has no column named {', '.join(missing)}. Its columns: {', '.join(table.columns)}")

    return table


def problems(table):
    """Lists what would make the result wrong without anyone noticing."""

    found = []

    for name in VALUES:
        if not pandas.api.types.is_numeric_dtype(table[name]):
            found.append(f"{name} holds cells that aren't numbers")
        elif table[name].isna().any():
            found.append(f"{name} is empty on {int(table[name].isna().sum())} rows")

    if table[KEY].isna().any():
        found.append(f"{KEY} is empty on {int(table[KEY].isna().sum())} rows")

    if table[KEY].duplicated().any():
        found.append(f"{KEY} repeats: {', '.join(str(value) for value in table[KEY][table[KEY].duplicated()].unique())}")

    if not table[KEY].is_monotonic_increasing:
        found.append(f"the rows aren't in order of {KEY}")

    return found


def compute(table):
    result = table.copy()

    for name in VALUES:
        result[f"{name}_change_pct"] = (result[name].pct_change() * 100).round(1)

    return result


def main():
    table = load(SOURCE)
    found = problems(table)

    if found:
        sys.exit(f"{SOURCE} can't be used as it is:\n" + "\n".join(f"- {problem}" for problem in found))

    result = compute(table)

    RESULT.parent.mkdir(parents=True, exist_ok=True)
    result.to_csv(RESULT, index=False)
    print(result.to_string(index=False))
    print(f"Wrote {RESULT}, {len(result)} rows.")


if __name__ == "__main__":
    main()

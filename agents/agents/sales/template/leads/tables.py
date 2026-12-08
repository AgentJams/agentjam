"""The set work over the lead files, done in DuckDB: merging duplicates, picking the list, and ad-hoc SQL.

Each JSONL file the other commands write is a table here, under the name of its file: `raw`,
`deduped`, `scored`, `prospects` and `customers`.
"""

from common import (
    CUSTOMERS,
    DEDUPED,
    LEADS,
    PROSPECTS,
    RAW,
    SCORED,
    fail,
    linkedin_key,
    plural,
    print_table,
    project_path,
    read_jsonl,
    relative,
    text_of,
    write_jsonl,
)

try:
    import duckdb
except ImportError:
    duckdb = None

PERSON_COLUMNS = {
    "name": "VARCHAR",
    "linkedinUrl": "VARCHAR",
    "title": "VARCHAR",
    "company": "VARCHAR",
    "companyDomain": "VARCHAR",
    "location": "VARCHAR",
    "headline": "VARCHAR",
    "text": "VARCHAR",
}
MERGED_COLUMNS = {"key": "VARCHAR", **PERSON_COLUMNS, "hits": "INTEGER", "queries": "VARCHAR[]"}

# INVARIANT: every field a command writes to a table's file is listed here, since DuckDB reads only these.
TABLES = {
    "raw": (RAW, {"key": "VARCHAR", "seq": "INTEGER", "file": "VARCHAR", "query": "VARCHAR", **PERSON_COLUMNS}),
    "deduped": (DEDUPED, MERGED_COLUMNS),
    "scored": (
        SCORED,
        {
            **MERGED_COLUMNS,
            "companyKey": "VARCHAR",
            "seniority": "VARCHAR",
            "score": "INTEGER",
            "grade": "VARCHAR",
            "reasons": "VARCHAR[]",
            "excluded": "VARCHAR",
        },
    ),
    "prospects": (
        PROSPECTS,
        {
            "name": "VARCHAR",
            "linkedinUrl": "VARCHAR",
            "title": "VARCHAR",
            "company": "VARCHAR",
            "companyDomain": "VARCHAR",
            "location": "VARCHAR",
            "score": "INTEGER",
            "rationale": "VARCHAR",
        },
    ),
    "customers": (
        CUSTOMERS,
        {
            "company": "VARCHAR",
            "companyKey": "VARCHAR",
            "domain": "VARCHAR",
            "industry": "VARCHAR",
            "size": "VARCHAR",
            "location": "VARCHAR",
            "contact": "VARCHAR",
            "title": "VARCHAR",
            "linkedinUrl": "VARCHAR",
        },
    ),
}

MERGE = f"""
    SELECT
        key,
        {", ".join(f"arg_min({column}, seq) FILTER (WHERE {column} IS NOT NULL) AS {column}" for column in PERSON_COLUMNS)},
        count(*)::INTEGER AS hits,
        list(DISTINCT query ORDER BY query) FILTER (WHERE query IS NOT NULL) AS queries
    FROM raw
    GROUP BY key
    ORDER BY min(seq)
"""

SELECT = """
    WITH ranked AS (
        SELECT *, row_number() OVER (PARTITION BY coalesce(companyKey, key) ORDER BY score DESC, hits DESC, name) AS companyRank
        FROM scored
        WHERE excluded IS NULL AND score >= ? AND ({where})
    )
    SELECT name, linkedinUrl, title, company, companyDomain, location, score, reasons
    FROM ranked
    WHERE companyRank <= ?
    ORDER BY score DESC, hits DESC, name
    LIMIT ?
"""

MAX_PRINTED_ROWS = 40


def connect():
    """Opens an in-memory DuckDB with a view over each table whose file exists."""

    if duckdb is None:
        fail("DuckDB isn't installed here: `pip install duckdb`")

    connection = duckdb.connect()

    for name, (path, columns) in TABLES.items():
        if path.exists() and path.stat().st_size > 0:
            typed = ", ".join(f"'{column}': '{kind}'" for column, kind in columns.items())

            connection.execute(
                f"CREATE VIEW {name} AS SELECT * FROM read_json('{path}', format = 'newline_delimited', columns = {{{typed}}})"
            )

    return connection


def query(connection, sql, parameters=()):
    """Runs a query, returning its rows as dictionaries, and reports a SQL mistake as one line."""

    try:
        cursor = connection.execute(sql, list(parameters))
    except duckdb.Error as error:
        fail(f"{str(error).splitlines()[0]}\nTables here: {', '.join(tables(connection)) or 'none yet'}")

    columns = [column[0] for column in cursor.description]

    return columns, [dict(zip(columns, row)) for row in cursor.fetchall()]


def tables(connection):
    return [row[0] for row in connection.execute("SELECT view_name FROM duckdb_views() WHERE NOT internal ORDER BY 1").fetchall()]


def gather():
    """Collects every row of `leads/*.jsonl` into `work/raw.jsonl`, keyed by its LinkedIn profile."""

    files = sorted(LEADS.glob("*.jsonl"))
    rows = [(path, row) for path in files for row in read_jsonl(path)]
    people = [
        {
            "key": linkedin_key(row.get("linkedinUrl")),
            "seq": index,
            "file": relative(path),
            "query": text_of(row.get("query")),
            **{column: text_of(row.get(column)) for column in PERSON_COLUMNS},
        }
        for index, (path, row) in enumerate(rows)
    ]
    usable = [person for person in people if person["key"] and person["name"]]

    write_jsonl(RAW, usable)

    return len(files), len(people), len(usable)


def dedupe():
    """Merges the rows of every search that are the same person into `work/deduped.jsonl`.

    Two rows are one person when their LinkedIn profile URLs name the same profile. The merged row
    takes each field from the earliest search that had it, and counts the searches that found it.
    """

    files, found, usable = gather()

    if not usable:
        fail(f"There are no leads with a name and a LinkedIn profile URL in {relative(LEADS)}/*.jsonl yet")

    _, people = query(connect(), MERGE)

    write_jsonl(DEDUPED, people)
    print(
        f"Read {plural(found, 'row')} from {plural(files, 'file')}: {plural(len(people), 'person', 'people')} in {relative(DEDUPED)} "
        f"after merging {plural(usable - len(people), 'duplicate')}."
    )

    if found > usable:
        print(f"Skipped {plural(found - usable, 'row')} without a name or a LinkedIn profile URL.")


def rationale(person):
    reasons = "; ".join(person["reasons"] or []) or "no criterion matched"

    return f"Scored {person['score']} of 100 against the profile: {reasons}."


def select(limit, min_score, per_company, where, output):
    """Picks the best-scoring leads that aren't excluded into `out/prospects.jsonl`, each with a rationale.

    The rationale lists the criteria the lead met. Edit the file afterwards to say more about a
    prospect, but leave `name` and `linkedinUrl` as they are.
    """

    if not SCORED.exists():
        fail("There is nothing to select from yet. Run `leads score` first")

    output = project_path(output) if output else PROSPECTS
    _, picked = query(connect(), SELECT.format(where=where or "true"), [min_score, per_company, limit])
    prospects = [{**{field: value for field, value in person.items() if field != "reasons"}, "rationale": rationale(person)} for person in picked]

    write_jsonl(output, prospects)
    print(f"Wrote {plural(len(prospects), 'prospect')} to {relative(output)}.")
    print_table(prospects, ["score", "name", "title", "company"])

    if len(prospects) < limit:
        print(f"That is fewer than the {limit} asked for. Search more, or loosen --min-score ({min_score}) or --per-company ({per_company}).")


def sql(statement, output, limit):
    """Runs one SQL query over the tables, printing its rows or writing them all to a JSONL file."""

    columns, rows = query(connect(), statement)

    if output:
        write_jsonl(project_path(output), rows)
        print(f"Wrote {plural(len(rows), 'row')} to {relative(project_path(output))}.")

        return

    print_table(rows[:limit], columns)

    if len(rows) > limit:
        print(f"... {len(rows) - limit} more rows. Narrow the query, raise --limit, or write them all with --output.")

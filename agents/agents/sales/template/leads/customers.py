"""Reads a list of existing customers, so new prospects can resemble them and none of them is contacted again."""

import json
import re
from collections import Counter

from common import (
    CUSTOMERS,
    ICP,
    company_key,
    domain_key,
    fail,
    linkedin_key,
    plain,
    plural,
    project_path,
    relative,
    text_of,
    write_jsonl,
)
from rubric import seniority
from sheets import read_records

# INVARIANT: the first header of a field's list that the file has is the one read, so the most specific come first.
HEADERS = {
    "company": ("company", "company name", "account", "account name", "organization", "organisation", "customer", "customer name", "name"),
    "domain": ("domain", "company domain", "website", "company website", "url", "company url", "web"),
    "industry": ("industry", "vertical", "sector", "segment"),
    "size": ("employees", "employee count", "number of employees", "company size", "headcount", "size"),
    "location": ("location", "country", "region", "headquarters", "hq", "state", "city"),
    "contact": ("contact", "contact name", "full name", "buyer", "champion"),
    "title": ("title", "job title", "contact title", "buyer title", "role", "position"),
    "linkedinUrl": ("linkedin url", "linkedin", "linkedin profile", "person linkedin url"),
}

PROFILED = ("industry", "size", "location", "title")
TOP_VALUES = 5
DRAFT_TITLES = 5
DRAFT_KEYWORDS = 3
DRAFT_LOCATIONS = 3


def header_key(header):
    return " ".join(re.findall(r"[a-z0-9]+", plain(header)))


def match_columns(rows):
    """Finds which of the file's columns holds each field, by the names such columns usually have."""

    headers = {header_key(header): header for row in rows for header in row}

    return {field: headers[name] for field, names in HEADERS.items() if (name := next((name for name in names if name in headers), None))}


def contact_name(row, columns):
    headers = {header_key(header): header for header in row}
    parts = [text_of(row.get(headers.get(name))) for name in ("first name", "last name")]

    return text_of(row.get(columns.get("contact"))) or " ".join(part for part in parts if part) or None


def customer(row, columns):
    values = {field: text_of(row.get(header)) for field, header in columns.items()}

    return {
        "company": values.get("company"),
        "companyKey": company_key(values.get("company")),
        "domain": domain_key(values.get("domain")),
        "industry": values.get("industry"),
        "size": values.get("size"),
        "location": values.get("location"),
        "contact": contact_name(row, columns),
        "title": values.get("title"),
        "linkedinUrl": values.get("linkedinUrl") if linkedin_key(values.get("linkedinUrl")) else None,
    }


def top(customers, field, count=TOP_VALUES):
    return Counter(row[field] for row in customers if row[field]).most_common(count)


def draft_icp(customers):
    """Drafts a profile from what the customers have most in common, or None when the list says too little."""

    titles = [title for title, _ in top(customers, "title", DRAFT_TITLES)]
    industries = [industry.lower() for industry, _ in top(customers, "industry", DRAFT_KEYWORDS)]

    if not titles and not industries:
        return None

    return {
        "summary": f"People like the buyers at {plural(len(customers), 'existing customer')}: "
        f"{', '.join(titles) or 'their decision makers'} at {', '.join(industries) or 'similar'} companies",
        "titles": titles,
        "seniority": sorted({level for title in titles if (level := seniority(title))}),
        "keywords": industries,
        "locations": [location for location, _ in top(customers, "location", DRAFT_LOCATIONS)],
        "companies": [],
        "excludeCompanies": [],
        "excludeTitles": [],
        "domains": {},
    }


def print_profile(customers):
    for field in PROFILED:
        counts = top(customers, field)

        if counts:
            print(f"{field}: " + ", ".join(f"{value} ({count})" for value, count in counts))

    levels = Counter(level for row in customers if (level := seniority(row["title"])))

    if levels:
        print("seniority: " + ", ".join(f"{level} ({count})" for level, count in levels.most_common()))


def load(file):
    """Reads a customer list into `work/customers.jsonl`, prints what the customers have in common, and
    drafts `icp.json` from it when there isn't one yet.
    """

    path = project_path(file)
    rows = read_records(path)
    columns = match_columns(rows)
    customers = [row for row in (customer(row, columns) for row in rows) if row["companyKey"] or row["domain"]]

    if not customers:
        known = ", ".join(sorted({header for row in rows for header in row})) or "none"
        fail(f"{relative(path)} has no column naming a company or its website. Its columns: {known}")

    write_jsonl(CUSTOMERS, customers)

    unused = sorted({header for row in rows for header in row} - set(columns.values()))

    print(f"Read {plural(len(customers), 'customer')} from {relative(path)} into {relative(CUSTOMERS)}.")
    print("Columns read: " + ", ".join(f'{field} from "{header}"' for field, header in columns.items()))

    if unused:
        print(f"Columns not read: {', '.join(unused)}")

    print_profile(customers)

    draft = None if ICP.exists() else draft_icp(customers)

    if draft:
        ICP.write_text(f"{json.dumps(draft, indent=2, ensure_ascii=False)}\n", encoding="utf-8")
        print(f"Drafted {relative(ICP)} from the list. Read it and tighten it before scoring.")
    elif not ICP.exists():
        print(f"The list names no titles or industries to draft a profile from. Write {relative(ICP)} yourself.")

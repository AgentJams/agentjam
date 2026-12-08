"""Writes a prospect list as the CSV and XLSX files a CRM imports."""

from common import fail, plural, project_path, relative, text_of
from sheets import read_records, write_csv, write_xlsx

HEADERS = [
    "First Name",
    "Last Name",
    "Email",
    "Email Status",
    "Job Title",
    "Company",
    "Website",
    "Phone",
    "LinkedIn URL",
    "Location",
    "Lead Source",
    "Notes",
]


def split_name(prospect):
    """Reads a prospect's first and last names, splitting the full name at its first space when they aren't given."""

    first, _, last = (text_of(prospect.get("name")) or "").partition(" ")

    return text_of(prospect.get("firstName")) or first, text_of(prospect.get("lastName")) or last.strip()


def email_of(prospect):
    """Reads a prospect's email address and its verification status, whether the email is text or a finding."""

    email = prospect.get("email")

    if isinstance(email, dict):
        return text_of(email.get("address")) or "", text_of(email.get("status")) or ""

    return text_of(email) or "", text_of(prospect.get("emailStatus")) or ""


def crm_row(prospect, source):
    first, last = split_name(prospect)
    address, status = email_of(prospect)
    fields = {field: text_of(prospect.get(field)) or "" for field in ("title", "company", "companyDomain", "phone", "linkedinUrl", "location")}
    notes = text_of(prospect.get("rationale")) or text_of(prospect.get("notes")) or ""

    return [first, last, address, status, *fields.values(), source, notes]


def export(file, csv_path, xlsx_path, source):
    """Writes the prospects in a JSON or JSONL file as a CSV and an XLSX with the columns a CRM import maps."""

    prospects = [prospect for prospect in read_records(project_path(file)) if text_of(prospect.get("name"))]

    if not prospects:
        fail(f"{relative(project_path(file))} holds no prospects with a name")

    rows = [crm_row(prospect, source) for prospect in prospects]
    without_email = sum(not row[HEADERS.index("Email")] for row in rows)
    csv_path, xlsx_path = project_path(csv_path), project_path(xlsx_path)

    for path in (csv_path, xlsx_path):
        path.parent.mkdir(parents=True, exist_ok=True)

    write_csv(csv_path, HEADERS, rows)
    write_xlsx(xlsx_path, HEADERS, rows)

    print(f"Wrote {plural(len(rows), 'prospect')} to {relative(csv_path)} and {relative(xlsx_path)}.")

    if without_email:
        print(f"No email address for {without_email} of them.")

"""Scores each deduped lead against the ideal customer profile in `icp.json`.

A lead earns points for each criterion the profile defines: its job title, its seniority, the
keywords its profile mentions, where it is, and whether it works at a named target account. The
score is the share of the points on offer, from 0 to 100, so a profile that names no locations
doesn't hold every lead down. A lead the profile excludes keeps its score and is marked `excluded`.
"""

import re

from common import (
    CUSTOMERS,
    DEDUPED,
    ICP,
    SCORED,
    company_key,
    domain_key,
    fail,
    plain,
    plural,
    read_json,
    read_jsonl,
    relative,
    text_of,
    write_jsonl,
)

TITLE_POINTS = 40
SENIORITY_POINTS = 20
KEYWORD_POINTS = 20
LOCATION_POINTS = 10
ACCOUNT_POINTS = 10

TITLE_SHARES = {"exact": 1.0, "all words": 0.75, "partial": 0.4}
NEAR_SENIORITY_SHARE = 0.5

GRADES = (("A", 70), ("B", 45), ("C", 25))
SKIP = "skip"

LEVELS = ["ic", "manager", "director", "vp", "c_level"]

# INVARIANT: checked in this order, so "Vice President" is a VP before "president" makes it C-level, and
# "Managing Director" is C-level before "director" makes it a director.
LEVEL_PATTERNS = (
    ("vp", r"\b(vp|svp|evp|avp|vice president|head)\b"),
    ("c_level", r"\b(chief|ceo|cto|cfo|coo|cmo|cro|cio|ciso|cpo|founder|cofounder|owner|president|managing director|managing partner|general manager)\b"),
    ("director", r"\bdirector\b"),
    ("manager", r"\b(manager|lead|principal|supervisor)\b"),
)

RANK_WORDS = {
    "head", "vp", "svp", "evp", "avp", "director", "manager", "chief", "officer", "president", "senior",
    "junior", "lead", "principal", "executive", "associate", "staff", "global", "regional", "group",
}
STOP_WORDS = {"of", "the", "and", "for", "at", "in", "a", "an", "to"}
ALIASES = (("vice president", "vp"), ("sr", "senior"), ("jr", "junior"), ("co founder", "cofounder"))

LIST_FIELDS = ("titles", "seniority", "keywords", "locations", "companies", "excludeCompanies", "excludeTitles")
SCORED_FIELDS = ("titles", "seniority", "keywords", "locations", "companies")


def words(text):
    """Splits text into lowercase words without accents or punctuation, with common abbreviations spelled one way."""

    spaced = " ".join(re.findall(r"[a-z0-9]+", plain(text)))

    for long, short in ALIASES:
        spaced = re.sub(rf"\b{long}\b", short, spaced)

    return spaced.split()


def phrase(text):
    return f" {' '.join(words(text))} "


def seniority(title):
    """Reads how senior a job title is: c_level, vp, director, manager or ic, or None without a title."""

    spaced = phrase(title).strip()

    if not spaced:
        return None

    return next((level for level, pattern in LEVEL_PATTERNS if re.search(pattern, spaced)), "ic")


def title_match(title, target):
    """Compares a lead's title with one the profile is after: exact, all words, partial or None."""

    wanted = [word for word in words(target) if word not in STOP_WORDS]
    have = [word for word in words(title) if word not in STOP_WORDS]

    if not wanted or not have:
        return None

    if f" {' '.join(wanted)} " in f" {' '.join(have)} ":
        return "exact"

    shared = [word for word in wanted if word in have]

    if len(shared) == len(wanted):
        return "all words"

    names_the_job = any(word not in RANK_WORDS for word in shared)

    return "partial" if names_the_job and len(shared) * 2 >= len(wanted) else None


def load_icp(path=ICP):
    """Reads the profile, checking that its lists are lists of text and that it gives something to score against."""

    if not path.exists():
        fail(f"There is no {relative(path)} yet. Write the ideal customer profile there first (see the icp-definition skill)")

    icp = read_json(path)

    if not isinstance(icp, dict):
        fail(f"{relative(path)} must hold one JSON object")

    for field in LIST_FIELDS:
        values = icp.setdefault(field, [])

        if not isinstance(values, list) or not all(isinstance(value, str) for value in values):
            fail(f'"{field}" in {relative(path)} must be a list of text')

    unknown = [level for level in icp["seniority"] if level not in LEVELS]

    if unknown:
        fail(f'"seniority" in {relative(path)} takes {", ".join(LEVELS)}, not {", ".join(unknown)}')

    if not isinstance(icp.setdefault("domains", {}), dict):
        fail(f'"domains" in {relative(path)} must be an object of company name to domain')

    if not any(icp[field] for field in SCORED_FIELDS):
        fail(f"{relative(path)} gives nothing to score against. Fill in at least one of: {', '.join(SCORED_FIELDS)}")

    return icp


def score_title(lead, icp):
    title = text_of(lead.get("title")) or text_of(lead.get("headline"))
    matches = [(TITLE_SHARES[kind], target, kind) for target in icp["titles"] if (kind := title_match(title, target))]

    if not matches:
        return 0, None

    share, target, kind = max(matches, key=lambda match: match[0])

    return TITLE_POINTS * share, f'title matches "{target}" ({kind})'


def score_seniority(lead, icp):
    level = lead.get("seniority")

    if level in icp["seniority"]:
        return SENIORITY_POINTS, f"seniority {level}"

    is_near = level and any(abs(LEVELS.index(level) - LEVELS.index(wanted)) == 1 for wanted in icp["seniority"])

    return (SENIORITY_POINTS * NEAR_SENIORITY_SHARE, f"seniority {level}, one level off") if is_near else (0, None)


def score_keywords(lead, icp):
    profile = phrase(" ".join(text_of(lead.get(field)) or "" for field in ("title", "headline", "company", "text")))
    found = [keyword for keyword in icp["keywords"] if phrase(keyword) in profile]

    if not found:
        return 0, None

    return KEYWORD_POINTS * len(found) / len(icp["keywords"]), f"mentions {', '.join(found)}"


def score_location(lead, icp):
    location = phrase(lead.get("location"))
    found = next((wanted for wanted in icp["locations"] if phrase(wanted) in location), None)

    return (LOCATION_POINTS, f"in {found}") if found else (0, None)


def score_account(lead, icp):
    accounts = {company_key(company) for company in icp["companies"]}

    return (ACCOUNT_POINTS, "works at a target account") if lead.get("companyKey") in accounts else (0, None)


CRITERIA = (
    ("titles", TITLE_POINTS, score_title),
    ("seniority", SENIORITY_POINTS, score_seniority),
    ("keywords", KEYWORD_POINTS, score_keywords),
    ("locations", LOCATION_POINTS, score_location),
    ("companies", ACCOUNT_POINTS, score_account),
)


def exclusion(lead, icp, customers):
    """Finds why a lead must not be contacted, if the profile or the customer list rules it out."""

    company = lead.get("companyKey")
    title = phrase(text_of(lead.get("title")) or text_of(lead.get("headline")))
    barred_title = next((barred for barred in icp["excludeTitles"] if phrase(barred) in title), None)

    if company and company in {company_key(barred) for barred in icp["excludeCompanies"]}:
        return f"works at {lead.get('company')}, which the profile excludes"

    if barred_title:
        return f'title matches "{barred_title}", which the profile excludes'

    if company and company in customers["companies"] or lead.get("companyDomain") in customers["domains"]:
        return f"{lead.get('company') or lead.get('companyDomain')} is already a customer"

    return None


def grade(score):
    return next((letter for letter, floor in GRADES if score >= floor), SKIP)


def domain_for(lead, icp):
    domains = {company_key(company): domain_key(domain) for company, domain in icp["domains"].items()}

    return domain_key(lead.get("companyDomain")) or domains.get(lead.get("companyKey"))


def score_lead(lead, icp, customers):
    """Scores one lead, returning it with its seniority, score, grade, the reasons, and why it is excluded if it is."""

    lead = {**lead, "companyKey": company_key(lead.get("company"))}
    lead = {**lead, "companyDomain": domain_for(lead, icp), "seniority": seniority(text_of(lead.get("title")) or text_of(lead.get("headline")))}

    scored = [(points, score(lead, icp)) for field, points, score in CRITERIA if icp[field]]
    earned = sum(result[0] for _, result in scored)
    possible = sum(points for points, _ in scored)
    total = round(100 * earned / possible)
    excluded = exclusion(lead, icp, customers)

    return {
        **lead,
        "score": total,
        "grade": SKIP if excluded else grade(total),
        "reasons": [reason for _, (_, reason) in scored if reason],
        "excluded": excluded,
    }


def known_customers():
    rows = read_jsonl(CUSTOMERS) if CUSTOMERS.exists() else []

    return {
        "companies": {row["companyKey"] for row in rows if row.get("companyKey")},
        "domains": {row["domain"] for row in rows if row.get("domain")},
    }


def score():
    """Scores `work/deduped.jsonl` against `icp.json` into `work/scored.jsonl`, best first, and prints the spread."""

    if not DEDUPED.exists():
        fail("There is nothing to score yet. Run `leads dedupe` first")

    icp = load_icp()
    customers = known_customers()
    leads = [score_lead(lead, icp, customers) for lead in read_jsonl(DEDUPED)]
    leads.sort(key=lambda lead: (-lead["score"], -(lead.get("hits") or 1), lead.get("name") or ""))

    write_jsonl(SCORED, leads)

    counts = {letter: sum(lead["grade"] == letter for lead in leads) for letter in ("A", "B", "C", SKIP)}
    excluded = sum(lead["excluded"] is not None for lead in leads)

    spread = ", ".join(f"{count} {letter}" for letter, count in counts.items())

    print(f"Scored {plural(len(leads), 'lead')} into {relative(SCORED)}: {spread}.")

    if excluded:
        print(f"{plural(excluded, 'lead')} excluded by the profile or the customer list.")

"""Searches the web through Exa, and saves each result's text as a source.

The request carries no key: the sandbox's egress proxy adds it on the way out, so no command, file
or environment variable in the sandbox ever holds it.

Every search is logged outside the project, where the host reads how many to bill the task for, and
a task has a fixed number of them.
"""

import json
import os
import re
import ssl
import urllib.error
import urllib.request

from common import SEARCH_LOG, SEARCHES, USER_AGENT, Problem, counted, fail, locked, now, relative, write_json
from sources import save_source, source_line

# INVARIANT: the host of the default address matches SEARCH_HOST in src/sandbox/constants.ts, the one host
# the egress proxy adds the key for.
SEARCH_URL = os.environ.get("RES_SEARCH_URL", "https://api.exa.ai/search")
SEARCH_TIMEOUT_SECONDS = 60
DEFAULT_RESULTS = 8

# INVARIANT: every search is billed at one price, SEARCH_CENTS in src/sandbox/constants.ts, which is
# what Exa charges for a request of this type with up to this many results. More results or another
# type cost more, so change either only with that price.
SEARCH_TYPE = "auto"
MAX_RESULTS = 10

# INVARIANT: the default matches MAX_SEARCHES in src/sandbox/constants.ts, the most searches the host bills a task for.
MAX_SEARCHES = int(os.environ.get("RES_MAX_SEARCHES", "20"))
DEFAULT_RESULT_CHARS = 12_000
MAX_RESULT_CHARS = 60_000
PREVIEW_CHARS = 240
CATEGORIES = ("company", "publication", "news", "personal site", "financial report", "people")
DATE = re.compile(r"\d{4}-\d{2}-\d{2}")


def day(text, flag):
    if text and not DATE.fullmatch(text):
        fail(f"Give {flag} as a date, such as 2026-03-01")

    return f"{text}T00:00:00.000Z" if text else None


def request_body(query, options):
    """Builds the search request from a command's options, leaving out every option that wasn't given."""

    wanted = {
        "query": query,
        "type": SEARCH_TYPE,
        "numResults": min(max(1, options.num), MAX_RESULTS),
        "contents": {"text": {"maxCharacters": min(max(500, options.chars), MAX_RESULT_CHARS)}},
        "includeDomains": options.domain,
        "excludeDomains": options.exclude_domain,
        "startPublishedDate": day(options.since, "--since"),
        "endPublishedDate": day(options.until, "--until"),
        "category": options.category,
    }

    return {name: value for name, value in wanted.items() if value}


def ask(body):
    """Sends a search to Exa and returns its results, explaining a refusal in the researcher's terms."""

    request = urllib.request.Request(
        SEARCH_URL,
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json", "Accept": "application/json", "User-Agent": USER_AGENT},
        method="POST",
    )

    try:
        with urllib.request.urlopen(request, timeout=SEARCH_TIMEOUT_SECONDS, context=ssl.create_default_context()) as response:
            return json.loads(response.read().decode("utf-8")).get("results", [])
    except urllib.error.HTTPError as error:
        if error.code in (401, 403):
            fail(
                f"The search provider refused the request ({error.code}). Its key is added outside this sandbox, so nothing "
                "here can fix it: say so in what you hand back, and work from `res fetch` on addresses you know"
            )

        if error.code == 429:
            fail("The search provider is rate limiting. Wait a few seconds and search again")

        fail(f"The search failed ({error.code}): {error.read().decode('utf-8', errors='replace')[:300]}")
    except (urllib.error.URLError, TimeoutError, ConnectionError, json.JSONDecodeError) as error:
        fail(f"The search couldn't be completed: {getattr(error, 'reason', error)}")


def logged():
    """Reads the log of the searches this sandbox has sent, skipping a line that isn't an entry."""

    if not SEARCH_LOG.exists():
        return []

    entries = []

    for line in SEARCH_LOG.read_text(encoding="utf-8").splitlines():
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue

        if isinstance(entry, dict) and isinstance(entry.get("search"), int):
            entries.append(entry)

    return entries


def billed(entries):
    """Counts the searches the provider answered: every one logged, less those marked as failed."""

    failed = {entry["search"] for entry in entries if entry.get("failed")}

    return len({entry["search"] for entry in entries} - failed)


def log(entry):
    SEARCH_LOG.parent.mkdir(parents=True, exist_ok=True)

    with SEARCH_LOG.open("a", encoding="utf-8") as file:
        file.write(json.dumps(entry) + "\n")


def reserve(query):
    """Counts a search against the task's allowance before it is sent, since researchers search side by side."""

    with locked():
        entries = logged()

        if billed(entries) >= MAX_SEARCHES:
            fail(
                f"This task's {MAX_SEARCHES} searches are used up. Work from the sources already saved (`res sources`), "
                "and read addresses you know with `res fetch`, which costs nothing"
            )

        number = 1 + max((entry["search"] for entry in entries), default=0)

        log({"search": number, "query": query, "at": now()})

    return number


def release(number):
    """Takes a search that failed back off the allowance, since the provider charges for an answer alone."""

    with locked():
        log({"search": number, "failed": True})


def record(query, body, saved):
    """Keeps what a search asked and which sources it gave, under `sources/searches/`."""

    with locked():
        number = 1 + len(list(SEARCHES.glob("*.json")))
        slug = re.sub(r"[^a-z0-9]+", "-", query.lower()).strip("-")[:48] or "search"
        path = SEARCHES / f"{number:03d}-{slug}.json"

        write_json(path, {"query": query, "request": body, "searched": now(), "results": saved})

    return path


def search(query, options):
    """Searches the web and saves what it finds: each result's text as a source, and the search itself."""

    body = request_body(query, options)
    number = reserve(query)

    try:
        answered = ask(body)
    except Problem:
        release(number)

        raise

    results = [result for result in answered if result.get("url")]
    saved = []

    for result in results:
        text = (result.get("text") or "").strip()

        if not text:
            print(f"--  {result.get('title') or result['url']}\n    {result['url']} (no text came back: read it with `res fetch`)")

            continue

        source, note = save_source(result["url"], result.get("title"), text, "search", result.get("publishedDate"))

        saved.append({"source": source["id"], "url": source["url"], "title": source["title"]})
        print(source_line(source))
        print(f"    {note}" if note else f"    {' '.join(text[:PREVIEW_CHARS].split())}...")

    path = record(query, body, saved)
    left = MAX_SEARCHES - billed(logged())

    print(f'{counted(len(saved), "source")} from "{query}", recorded in {relative(path)}.' if results else f'Nothing came back for "{query}". Try other words.')
    print(f"{left} of this task's {MAX_SEARCHES} searches are left." if left else f"That was the last of this task's {MAX_SEARCHES} searches.")

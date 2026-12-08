"""Builds a map of the application's reachable endpoints by reading it, never by submitting anything.

The crawl sends GET requests only, stays on the task's origin, and leaves alone any link whose
name says following it would change something, such as one that signs out or deletes.
"""

import html.parser
import re
import urllib.parse
from datetime import datetime, timezone

import common
import policy as rules

MAP_FILE = "map.json"
DEFAULT_MAX_PAGES = 150
LINK_ATTRIBUTES = {"a": "href", "link": "href", "area": "href", "script": "src", "iframe": "src", "img": "src"}
PAGE_TAGS = {"a", "area", "iframe"}
STATE_CHANGING = re.compile(r"(log|sign)[-_]?(out|off)|delete|remove|destroy|unsubscribe|cancel|revoke|reset|purge|drop", re.IGNORECASE)
HTML_TYPES = ("text/html", "application/xhtml+xml")


class Page(html.parser.HTMLParser):
    """What one HTML page links to and asks for, read without running any of it."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.title = ""
        self.links = []
        self.forms = []
        self.comments = []
        self.in_title = False

    def handle_starttag(self, tag, attributes):
        found = {name: value or "" for name, value in attributes}

        if tag == "title":
            self.in_title = True

        if tag in LINK_ATTRIBUTES and found.get(LINK_ATTRIBUTES[tag]):
            self.links.append({"tag": tag, "url": found[LINK_ATTRIBUTES[tag]], "integrity": found.get("integrity", "")})

        if tag == "form":
            self.forms.append({"action": found.get("action", ""), "method": found.get("method", "get").upper(), "fields": []})

        if tag in ("input", "select", "textarea", "button") and self.forms and found.get("name"):
            field = {"name": found["name"], "type": found.get("type", tag), "autocomplete": found.get("autocomplete", "")}
            self.forms[-1]["fields"].append(field)

    def handle_endtag(self, tag):
        if tag == "title":
            self.in_title = False

    def handle_data(self, data):
        if self.in_title:
            self.title += data.strip()

    def handle_comment(self, data):
        self.comments.append(data.strip())


def read_page(text):
    page = Page()

    try:
        page.feed(text)
    except Exception:
        pass

    return page


def absolute(base, link):
    """A link as a full URL with no fragment, or None when it isn't a web address."""

    if link.strip().lower().startswith(("javascript:", "mailto:", "tel:", "data:", "#")):
        return None

    try:
        return urllib.parse.urldefrag(urllib.parse.urljoin(base, link.strip())).url
    except ValueError:
        return None


def endpoint_of(method, url, source, fields=()):
    parts = urllib.parse.urlsplit(url)
    names = [name for name, _ in urllib.parse.parse_qsl(parts.query, keep_blank_values=True)]

    return {"method": method, "url": parts._replace(query="").geturl(), "params": sorted({*names, *fields}), "source": source}


def merged(endpoints):
    """Endpoints with one entry per method and path, holding every parameter seen on it."""

    found = {}

    for endpoint in endpoints:
        key = (endpoint["method"], endpoint["url"])
        known = found.setdefault(key, {**endpoint, "params": []})
        known["params"] = sorted({*known["params"], *endpoint["params"]})

    return sorted(found.values(), key=lambda endpoint: (endpoint["url"], endpoint["method"]))


def listed_paths(policy, fetch):
    """The paths a website names in its robots.txt and its sitemap, which it may not link to anywhere."""

    origin, found = policy["origin"], []
    robots = fetch(policy, "GET", f"{origin}/robots.txt")
    sitemaps = [f"{origin}/sitemap.xml"]

    if robots["status"] == 200 and not robots["refused"]:
        for line in common.text_of(robots).splitlines():
            name, _, value = line.partition(":")

            if name.strip().lower() in ("allow", "disallow") and value.strip().startswith("/") and "*" not in value:
                found.append((f"{origin}{value.strip()}", "robots"))

            if name.strip().lower() == "sitemap":
                sitemaps.append(value.strip())

    for sitemap in dict.fromkeys(sitemaps):
        if rules.url_in_scope(policy, sitemap):
            listed = fetch(policy, "GET", sitemap)

            if listed["status"] == 200 and not listed["refused"]:
                found += [(url, "sitemap") for url in re.findall(r"<loc>\s*([^<\s]+)\s*</loc>", common.text_of(listed))]

    return found


def crawl(policy, start, max_pages=DEFAULT_MAX_PAGES, fetch=common.fetch):
    """Reads the application outward from one page and returns the map of what it found.

    Every request is a GET to the task's origin. A link to another origin is noted, not followed,
    and so is a link that looks like it changes something.
    """

    queue = [(start, "start"), *listed_paths(policy, fetch)]
    seen, pages, forms, endpoints, external, skipped = set(), [], [], [], set(), []

    while queue and len(pages) < max_pages:
        url, source = queue.pop(0)

        if url in seen:
            continue

        seen.add(url)

        if not rules.url_in_scope(policy, url):
            external.add(url)
            continue

        if STATE_CHANGING.search(urllib.parse.urlsplit(url).path + "?" + urllib.parse.urlsplit(url).query):
            skipped.append({"url": url, "reason": "its name says following it would change something"})
            continue

        answer = fetch(policy, "GET", url)
        content_type = (common.header(answer, "Content-Type") or [""])[0].split(";")[0].strip().lower()
        location = (common.header(answer, "Location") or [None])[0]
        page = {"url": url, "status": answer["status"], "contentType": content_type, "source": source, "title": ""}

        if answer["refused"] or answer["error"]:
            skipped.append({"url": url, "reason": answer["error"] or f"the proxy refused it ({answer['refused']})"})
            continue

        endpoints.append(endpoint_of("GET", url, source))

        if location:
            target = absolute(url, location)
            page["redirect"] = {"to": target, "inScope": bool(target) and rules.url_in_scope(policy, target)}

            if target:
                queue.append((target, "redirect"))

        if content_type in HTML_TYPES:
            read = read_page(common.text_of(answer))
            page["title"] = read.title[:200]

            for link in read.links:
                target = absolute(url, link["url"])

                if target and link["tag"] in PAGE_TAGS:
                    queue.append((target, "link"))
                elif target and rules.url_in_scope(policy, target):
                    endpoints.append(endpoint_of("GET", target, link["tag"]))
                elif target:
                    external.add(target)

            for form in read.forms:
                action = absolute(url, form["action"]) or url
                in_scope = rules.url_in_scope(policy, action)
                forms.append({"page": url, "action": action, "method": form["method"], "fields": form["fields"], "inScope": in_scope})

                if in_scope:
                    endpoints.append(endpoint_of(form["method"], action, "form", [field["name"] for field in form["fields"]]))

        pages.append(page)

    return {
        "origin": policy["origin"],
        "mappedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "pages": pages,
        "forms": forms,
        "endpoints": merged(endpoints),
        "external": sorted(external),
        "skipped": skipped,
        "limit": {"maxPages": max_pages, "reached": bool(queue) and len(pages) >= max_pages},
    }


def with_schema(found, schema):
    """A map with the endpoints an attached API schema describes added to the ones the crawl reached.

    The schema's endpoints come first, so one the crawl also reached keeps what the schema says of it.
    """

    return {
        **found,
        "endpoints": merged([*schema["endpoints"], *found["endpoints"]]),
        "schema": {"file": schema["file"], "format": schema["format"], "endpoints": len(schema["endpoints"])},
    }


def summary(found):
    lines = [
        f"Mapped {found['origin']}: {len(found['pages'])} pages, {len(found['endpoints'])} endpoints, {len(found['forms'])} forms.",
        f"{len(found['external'])} links to other origins were noted and not followed.",
        f"{len(found['skipped'])} links were left alone.",
    ]

    if "schema" in found:
        lines.append(f"{found['schema']['endpoints']} of the endpoints are described by {found['schema']['file']}, and none of them was requested.")

    if found["limit"]["reached"]:
        lines.append(f"The crawl stopped at its limit of {found['limit']['maxPages']} pages, so the map is partial.")

    return "\n".join(lines)

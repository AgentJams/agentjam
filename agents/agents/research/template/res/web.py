"""Reads a page, a PDF or an office document from the web or the project, and saves it as a source."""

import http.client
import importlib
import re
import ssl
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import quote, urlsplit, urlunsplit

from common import USER_AGENT, fail, project_path, relative
from sources import report_saved, save_source
from text import read_page

FETCH_TIMEOUT_SECONDS = 30
BROWSER_TIMEOUT_MS = 30_000
BROWSER_SETTLE_MS = 1500
MAX_DOWNLOAD_BYTES = 30 * 1024**2
THIN_PAGE_CHARS = 400
PDF_MAGIC = b"%PDF-"
DOCUMENT_SUFFIXES = {".docx", ".pptx", ".xlsx", ".xls", ".csv", ".json", ".xml", ".epub"}
TEXT_SUFFIXES = {".md", ".txt"}
TEXT_TYPES = ("text/plain", "text/markdown", "application/json", "text/csv")
CHARSET = re.compile(r"charset=([\w-]+)", re.IGNORECASE)
ADDRESS_CHARACTERS = "%/:=&?~#+!$,;'@()*[]"


def optional(module):
    """Imports a package the template installs, or returns None where it isn't installed."""

    try:
        return importlib.import_module(module)
    except ImportError:
        return None


def web_address(url):
    """Checks an address is one the web serves, and escapes what an address can't carry as it stands, such as a space."""

    parts = urlsplit(url.strip())

    if parts.scheme not in ("http", "https") or not parts.netloc:
        fail(f"{url} isn't a web address. Give one starting with http:// or https://")

    return urlunsplit((parts.scheme, parts.netloc, *(quote(part, safe=ADDRESS_CHARACTERS) for part in (parts.path, parts.query, parts.fragment))))


def download(url):
    """Downloads an address, following redirects.

    Returns the bytes, the content type the server named, and the address the bytes came from.
    Fails with the server's status when it refuses, and when the body is larger than `MAX_DOWNLOAD_BYTES`.
    """

    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "text/html,application/pdf,*/*;q=0.8"})

    try:
        with urllib.request.urlopen(request, timeout=FETCH_TIMEOUT_SECONDS, context=ssl.create_default_context()) as response:
            body = response.read(MAX_DOWNLOAD_BYTES + 1)

            if len(body) > MAX_DOWNLOAD_BYTES:
                fail(f"{url} is larger than {MAX_DOWNLOAD_BYTES // 1024**2} MB")

            return body, response.headers.get("Content-Type", ""), response.geturl()
    except urllib.error.HTTPError as error:
        fail(f"{url} answered {error.code} {error.reason}. Try `res fetch --browser`, or another source")
    except (urllib.error.URLError, http.client.HTTPException, TimeoutError, ConnectionError, ValueError) as error:
        fail(f"{url} couldn't be reached: {getattr(error, 'reason', error)}")


def decoded(body, content_type):
    named = CHARSET.search(content_type)

    try:
        return body.decode(named.group(1) if named else "utf-8")
    except (LookupError, UnicodeDecodeError):
        return body.decode("utf-8", errors="replace")


def page_markdown(html, url):
    """Reads a page's main text as markdown, with trafilatura where it is installed.

    Returns the title, the text, and when the page says it was published, if it does.
    """

    title, fallback = read_page(html, url)
    trafilatura = optional("trafilatura")

    if trafilatura is None:
        return title, fallback, None

    text = trafilatura.extract(html, url=url, output_format="markdown", include_links=True, include_tables=True, favor_recall=True)
    metadata = trafilatura.extract_metadata(html, default_url=url)

    # WARNING: trafilatura drops what it takes for boilerplate, which on a short or unusual page can be
    # the page itself, so the plain reading stands in whenever it kept far more of the page.
    kept = text if text and len(text) * 3 >= len(fallback) else fallback

    return (metadata.title if metadata and metadata.title else title), kept, (metadata.date if metadata else None)


def pdf_markdown(data, pages):
    """Reads a PDF's text, a page at a time, each under a marker naming its number.

    Returns the document's title, where it has one, and the text.
    """

    pymupdf = optional("pymupdf")

    if pymupdf is None:
        fail("Reading a PDF needs pymupdf, which isn't installed here")

    with pymupdf.open(stream=data, filetype="pdf") as document:
        first, last = pages or (1, document.page_count)
        wanted = range(max(1, first), min(document.page_count, last) + 1)
        parts = [f"<!-- page {number} -->\n\n{document[number - 1].get_text('text').strip()}" for number in wanted]

        return (document.metadata or {}).get("title"), "\n\n".join(parts)


def document_markdown(path):
    """Reads an office document, a spreadsheet or another file MarkItDown understands as markdown."""

    markitdown = optional("markitdown")

    if markitdown is None:
        fail(f"Reading {Path(path).suffix} files needs markitdown, which isn't installed here")

    try:
        converted = markitdown.MarkItDown().convert(str(path))
    except Exception as error:
        fail(f"{Path(path).name} couldn't be read: {str(error).strip().splitlines()[0]}")

    return converted.title, converted.text_content


def rendered_page(url):
    """Loads a page in a browser, for a page that builds itself with scripts, and returns its HTML and address."""

    playwright = optional("playwright.sync_api")

    if playwright is None:
        fail("Reading a page in a browser needs playwright, which isn't installed here")

    with playwright.sync_playwright() as session:
        browser = session.chromium.launch()

        try:
            page = browser.new_page(user_agent=USER_AGENT)

            page.goto(web_address(url), wait_until="domcontentloaded", timeout=BROWSER_TIMEOUT_MS)
            page.wait_for_timeout(BROWSER_SETTLE_MS)

            return page.content(), page.url
        except playwright.Error as error:
            fail(f"{url} couldn't be loaded in the browser: {str(error).splitlines()[0]}")
        finally:
            browser.close()


def fetch(url, browser):
    """Saves what is at an address as a source: a page's main text, or a PDF's, as markdown."""

    url = web_address(url)

    if browser:
        html, landed = rendered_page(url)
        title, text, published = page_markdown(html, landed)

        return report_saved(*save_source(url, title, text, "page", published))

    body, content_type, landed = download(url)

    if body.startswith(PDF_MAGIC) or "application/pdf" in content_type:
        title, text = pdf_markdown(body, None)

        return report_saved(*save_source(url, title, text, "pdf"))

    if content_type.startswith(TEXT_TYPES):
        return report_saved(*save_source(url, None, decoded(body, content_type), "page"))

    title, text, published = page_markdown(decoded(body, content_type), landed)

    report_saved(*save_source(url, title, text, "page", published))

    if len(text) < THIN_PAGE_CHARS:
        print(f"    That is little text. If the page builds itself with scripts, read it with `res fetch --browser {url}`.")


def page_range(text):
    match = re.fullmatch(r"(\d+)(?:-(\d+))?", text or "")

    if text and not match:
        fail('Give --pages as one page or a range, such as "3" or "2-9"')

    return (int(match.group(1)), int(match.group(2) or match.group(1))) if match else None


def local_address(path):
    return f"file:{relative(path)}"


def pdf(target, pages):
    """Saves a PDF's text as a source, from an address or from a file in the workspace."""

    if urlsplit(target).scheme in ("http", "https"):
        target = web_address(target)
        body, _, _ = download(target)

        if not body.startswith(PDF_MAGIC):
            fail(f"{target} isn't a PDF. Read it with `res fetch` instead")

        title, text = pdf_markdown(body, page_range(pages))

        return report_saved(*save_source(target, title, text, "pdf"))

    path = project_path(target)

    if not path.is_file():
        fail(f"There is no file at {target}")

    title, text = pdf_markdown(path.read_bytes(), page_range(pages))

    report_saved(*save_source(local_address(path), title or path.name, text, "pdf"))


def read_file(target):
    """Saves a file in the workspace as a source: a PDF, an office document, a spreadsheet or plain text."""

    path = project_path(target)
    suffix = path.suffix.lower()

    if not path.is_file():
        fail(f"There is no file at {target}")

    if suffix == ".pdf":
        return pdf(target, None)

    if suffix in TEXT_SUFFIXES:
        return report_saved(*save_source(local_address(path), path.name, path.read_text(encoding="utf-8", errors="replace"), "document"))

    if suffix in (".html", ".htm"):
        title, text, published = page_markdown(path.read_text(encoding="utf-8", errors="replace"), local_address(path))

        return report_saved(*save_source(local_address(path), title or path.name, text, "document", published))

    if suffix not in DOCUMENT_SUFFIXES:
        fail(f"`res read` doesn't know {suffix or 'that kind of'} files. It reads PDF, DOCX, PPTX, XLSX, CSV, HTML, markdown and text")

    title, text = document_markdown(path)

    report_saved(*save_source(local_address(path), title or path.name, text, "document"))

"""Runs a researcher's Playwright script in one go, instead of driving a browser a click at a time.

The script is a Python file that defines `run(page, res)`. `page` is a Playwright page in a fresh
headless Chromium, and `res` saves what the script reaches: `res.save(page)` keeps the page's text
as a source, and `res.shot(page, "name")` keeps a screenshot the researcher is shown.
"""

import importlib.util
import inspect
import re
import sys
import traceback

from common import BROWSE, USER_AGENT, fail, project_path, relative
from sources import report_saved, save_source
from web import optional, page_markdown

DEFAULT_ACTION_TIMEOUT_MS = 20_000
VIEWPORT = {"width": 1280, "height": 900}
MAX_ERROR_LINES = 8


class Helpers:
    """What a browse script is handed beside the page, to keep what it found."""

    def save(self, page, title=None):
        """Saves the page as it stands now as a source, and returns the source's id."""

        found_title, text, published = page_markdown(page.content(), page.url)
        source, note = save_source(page.url, title or found_title or page.title(), text, "browse", published)

        report_saved(source, note)

        return source["id"]

    def shot(self, page, name, full_page=False):
        """Saves a screenshot under `browse/` and shows it to the researcher."""

        path = BROWSE / f"{re.sub(r'[^A-Za-z0-9_-]+', '-', name).strip('-') or 'shot'}.png"

        path.parent.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(path), full_page=full_page)
        print(f"view: {relative(path)}")

        return relative(path)


def load_script(path):
    """Loads a browse script and returns its `run` function."""

    if not path.is_file():
        fail(f"There is no script at {path.name}. Write one that defines `run(page, res)`")

    spec = importlib.util.spec_from_file_location("browse_script", path)
    module = importlib.util.module_from_spec(spec)

    try:
        spec.loader.exec_module(module)
    except Exception:
        fail(f"{path.name} couldn't be loaded:\n{script_error(path)}")

    if not callable(getattr(module, "run", None)):
        fail(f"{path.name} must define `run(page, res)`")

    return module.run


def script_error(path):
    """Describes the error being handled by the script's own lines it passed through, then the error itself."""

    kind, error, trace = sys.exc_info()
    lines = [f"  line {frame.lineno}: {frame.line}" for frame in traceback.extract_tb(trace) if frame.filename == str(path)]
    said = "".join(traceback.format_exception_only(kind, error)).strip().splitlines()

    return "\n".join([*lines, *said[:MAX_ERROR_LINES]])


def browse(script, timeout_ms):
    """Runs a browse script against a fresh headless Chromium.

    Postcondition: the browser is closed, whatever the script did.
    Fails with the script's own error and a screenshot of the page as it stood when the script fails.
    """

    path = project_path(script)
    run = load_script(path)
    playwright = optional("playwright.sync_api")

    if playwright is None:
        fail("Browsing needs playwright, which isn't installed here")

    with playwright.sync_playwright() as session:
        browser = session.chromium.launch()
        page = browser.new_page(user_agent=USER_AGENT, viewport=VIEWPORT)
        helpers = Helpers()

        page.set_default_timeout(timeout_ms)

        try:
            run(page, helpers) if len(inspect.signature(run).parameters) > 1 else run(page)
        except Exception:
            error = script_error(path)

            try:
                helpers.shot(page, "error")
            except Exception:
                pass

            fail(f"{path.name} failed at {page.url}:\n{error}")
        finally:
            browser.close()

    print(f"Ran {path.name}.")

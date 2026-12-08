"""Records a page of a running dev server as a WebM video with Playwright's Chromium."""

import json
from pathlib import Path

from .context import DevError
from .shot import describe, output_path, run_page

RECORDINGS_DIRECTORY = "recordings"
PAGE_SCRIPT = Path(__file__).resolve().parent / "record_page.py"
MAX_SECONDS = 60


def record(url: str, name: str | None, options: dict) -> dict:
    """
    Loads a page in headless Chromium, waits for it to settle, records it for the given seconds,
    and saves the video under the task's `recordings/`.

    :param url: The page's address, usually on localhost.
    :param name: The video's file name without its extension, or None to name it after the URL.
    :param options: The viewport's width and height, a selector to wait for, extra milliseconds
        to wait, and how many seconds to record once the page settles.
    :return: The video's path, the page's status and title, and what went wrong on the page, with
        `error` set when it didn't load.
    :raises DevError: When the seconds are out of range, Playwright isn't installed or the browser can't start.
    """
    if not 0 < options["seconds"] <= MAX_SECONDS:
        raise DevError(f"--seconds must be more than 0 and at most {MAX_SECONDS}.")

    path = output_path(RECORDINGS_DIRECTORY, url, name, ".webm")

    return run_page("record", PAGE_SCRIPT, {"url": url, "path": str(path), **options})


def run(arguments, _root) -> int:
    options = {
        "width": arguments.width,
        "height": arguments.height,
        "waitFor": arguments.wait_for,
        "waitMs": arguments.wait_ms,
        "seconds": arguments.seconds,
    }
    result = record(arguments.url, arguments.name, options)

    print(json.dumps(result, indent=2) if arguments.json else describe(result, "Recording: {path}"))

    return 1 if result.get("error") else 0

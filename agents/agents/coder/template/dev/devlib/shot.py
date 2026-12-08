"""Screenshots a page of a running dev server with Playwright's Chromium."""

import json
import os
import re
import subprocess
import sys
from pathlib import Path

from .context import DevError, task_dir

SHOTS_DIRECTORY = "shots"
PLAYWRIGHT_PYTHON = "/opt/agentjam/venv/bin/python"
BROWSERS_DIRECTORY = "/opt/agentjam/browsers"
PAGE_SCRIPT = Path(__file__).resolve().parent / "shot_page.py"
NAVIGATION_TIMEOUT_SECONDS = 45


def _python(command: str) -> str:
    """
    Finds a Python that can import Playwright: the one named by DEV_PLAYWRIGHT_PYTHON, the
    sandbox's own, or the one running this command.

    :param command: The dev command that needs it, for the error.
    :return: The interpreter's path.
    :raises DevError: When none of them has Playwright.
    """
    candidates = [os.environ.get("DEV_PLAYWRIGHT_PYTHON"), PLAYWRIGHT_PYTHON, sys.executable]

    for candidate in candidates:
        if candidate and Path(candidate).is_file():
            probe = subprocess.run([candidate, "-c", "import playwright"], capture_output=True)

            if probe.returncode == 0:
                return candidate

    raise DevError(f"Playwright isn't installed here, so dev {command} can't open a browser.")


def output_path(directory: str, url: str, name: str | None, extension: str) -> Path:
    """
    Names a capture of a page under the task directory, after the name it was given or its URL.

    :param directory: The task directory's subdirectory it goes in.
    :param url: The page's address.
    :param name: The name it was given without its extension, or None to name it after the URL.
    :param extension: The file's extension, such as `.png`.
    :return: Its path, whose directory exists.
    """
    slug = re.sub(r"[^a-z0-9]+", "-", (name or re.sub(r"^https?://", "", url)).lower()).strip("-") or "page"
    path = task_dir() / directory / f"{slug}{extension}"

    path.parent.mkdir(parents=True, exist_ok=True)

    return path


def run_page(command: str, script: Path, request: dict) -> dict:
    """
    Runs a page script under a Python that has Playwright, handing it the request on stdin.

    :param command: The dev command running it, for the errors.
    :param script: The page script.
    :param request: What the script loads and where it saves it.
    :return: The script's result.
    :raises DevError: When Playwright isn't installed or the browser can't start.
    """
    browsers = {"PLAYWRIGHT_BROWSERS_PATH": BROWSERS_DIRECTORY} if Path(BROWSERS_DIRECTORY).is_dir() else {}
    payload = json.dumps({"timeoutSeconds": NAVIGATION_TIMEOUT_SECONDS, **request})
    done = subprocess.run([_python(command), str(script)], input=payload, capture_output=True, text=True, env={**browsers, **os.environ})

    try:
        return json.loads(done.stdout)
    except ValueError as error:
        raise DevError(f"The browser didn't start: {(done.stderr or done.stdout).strip()[-600:]}") from error


def shot(url: str, name: str | None, options: dict) -> dict:
    """
    Loads a page in headless Chromium and saves a screenshot of it under the task's `shots/`.

    :param url: The page's address, usually on localhost.
    :param name: The screenshot's file name without its extension, or None to name it after the URL.
    :param options: The viewport's width and height, whether to capture the whole page, a selector
        to wait for, and extra milliseconds to wait before the capture.
    :return: The screenshot's path, the page's status and title, and the console errors, uncaught
        exceptions and failed requests seen while it loaded, with `error` set when it didn't load.
    :raises DevError: When Playwright isn't installed or the browser can't start.
    """
    path = output_path(SHOTS_DIRECTORY, url, name, ".png")

    return run_page("shot", PAGE_SCRIPT, {"url": url, "path": str(path), **options})


def describe(result: dict, saved: str) -> str:
    lines = [f"{result['url']} -> {result.get('status', 'no response')}" + (f" {result['title']!r}" if result.get("title") else "")]
    lines += [saved.format(path=result["path"])] if result.get("saved") else []
    lines += [f"FAILED: {result['error']}"] if result.get("error") else []

    for label, key in (("Console errors", "consoleErrors"), ("Uncaught exceptions", "pageErrors"), ("Failed requests", "failedRequests")):
        if result.get(key):
            lines.append(f"{label}:")
            lines += [f"  {entry}" for entry in result[key]]

    return "\n".join(lines)


def run(arguments, _root) -> int:
    options = {
        "width": arguments.width,
        "height": arguments.height,
        "fullPage": arguments.full_page,
        "waitFor": arguments.wait_for,
        "waitMs": arguments.wait_ms,
    }
    result = shot(arguments.url, arguments.name, options)

    print(json.dumps(result, indent=2) if arguments.json else describe(result, "Screenshot: {path} (view it with the read tool)"))

    return 1 if result.get("error") else 0

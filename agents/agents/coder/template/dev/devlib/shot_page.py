"""Loads one page in Chromium and screenshots it. Run by `dev shot` under a Python that has Playwright."""

import json
import sys

from playwright.sync_api import Error, Page, Response, sync_playwright

MAX_ENTRIES = 20
MAX_ENTRY_CHARS = 300


def start_result(request: dict) -> dict:
    return {"url": request["url"], "path": request["path"], "saved": False, "consoleErrors": [], "pageErrors": [], "failedRequests": []}


def watch(page: Page, result: dict):
    """
    Notes the page's console errors, uncaught exceptions and failed requests in the result.

    :param page: The page about to load.
    :param result: The result to note them in, under `consoleErrors`, `pageErrors` and `failedRequests`.
    """
    def note(key: str, text: str):
        if len(result[key]) < MAX_ENTRIES:
            result[key].append(text[:MAX_ENTRY_CHARS])

    page.on("console", lambda message: note("consoleErrors", message.text) if message.type == "error" else None)
    page.on("pageerror", lambda error: note("pageErrors", str(error)))
    page.on("requestfailed", lambda failed: note("failedRequests", f"{failed.method} {failed.url}: {failed.failure}"))


def load(page: Page, request: dict, result: dict) -> Response | None:
    """
    Opens the requested page and waits until it settles: its load event, a quiet network for a
    while, the selector it asks for, and the extra milliseconds it asks for.

    :param page: The page to open it in.
    :param request: The URL, the timeout, and what to wait for.
    :param result: The result to note the page's status in, as soon as it answers.
    :return: The page's response, or None when it had none.
    :raises Error: When the page doesn't load or the selector doesn't appear in time.
    """
    timeout = request["timeoutSeconds"] * 1000
    response = page.goto(request["url"], wait_until="load", timeout=timeout)
    result["status"] = response.status if response else None

    try:
        page.wait_for_load_state("networkidle", timeout=timeout / 3)
    except Error:
        pass

    if request.get("waitFor"):
        page.wait_for_selector(request["waitFor"], timeout=timeout)

    if request.get("waitMs"):
        page.wait_for_timeout(request["waitMs"])

    return response


def report(result: dict, response: Response | None, page: Page):
    result["title"] = page.title()

    if response is not None and response.status >= 400:
        result["error"] = f"The page answered {response.status}."


def capture(request: dict) -> dict:
    """
    Loads the requested page and saves its screenshot.

    :param request: The URL, the screenshot's path, the viewport, and what to wait for.
    :return: What `dev shot` reports: the status, title and screenshot, and what went wrong on the page.
    """
    result = start_result(request)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page(viewport={"width": request["width"], "height": request["height"]})

        watch(page, result)

        try:
            response = load(page, request, result)
            page.screenshot(path=request["path"], full_page=request["fullPage"])
            result["saved"] = True
            report(result, response, page)
        except Error as error:
            result["error"] = str(error).splitlines()[0][:MAX_ENTRY_CHARS]
        finally:
            browser.close()

    return result


if __name__ == "__main__":
    print(json.dumps(capture(json.loads(sys.stdin.read()))))

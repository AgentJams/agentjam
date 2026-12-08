"""Loads one page in Chromium and records it as a WebM video. Run by `dev record` under a Python that has Playwright."""

import json
import sys
import tempfile

from playwright.sync_api import Error, sync_playwright
from shot_page import MAX_ENTRY_CHARS, load, report, start_result, watch


def record(request: dict) -> dict:
    """
    Loads the requested page, records it for the requested seconds once it settles, and saves the
    video.

    :param request: The URL, the video's path, the viewport, what to wait for, and how many seconds to record.
    :return: What `dev record` reports: the status, title and video, and what went wrong on the page.
    """
    result = start_result(request)
    viewport = {"width": request["width"], "height": request["height"]}
    recorded = False

    with tempfile.TemporaryDirectory() as scratch, sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        context = browser.new_context(viewport=viewport, record_video_dir=scratch, record_video_size=viewport)
        page = context.new_page()

        watch(page, result)

        try:
            response = load(page, request, result)
            page.wait_for_timeout(request["seconds"] * 1000)
            recorded = True
            report(result, response, page)
        except Error as error:
            result["error"] = str(error).splitlines()[0][:MAX_ENTRY_CHARS]
        finally:
            context.close()

            if recorded and page.video is not None:
                page.video.save_as(request["path"])
                result["saved"] = True

            browser.close()

    return result


if __name__ == "__main__":
    print(json.dumps(record(json.loads(sys.stdin.read()))))

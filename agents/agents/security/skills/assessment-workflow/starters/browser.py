"""Re-demonstrates a finding that only shows in a browser. Exits 0 only while the weakness is still there.

Use this when the page builds itself with script, so a plain request doesn't show what a visitor
sees. The browser's traffic goes through the same proxy as everything else in the sandbox, and a
navigation to another origin is refused there.

URL is the page the finding is about, on the origin under test. MARKER is what the page must not
show a signed-out visitor in this example.
"""

import os
import sys

from playwright.sync_api import sync_playwright

import assess

URL = assess.origin() + "/"
MARKER = "Order history"

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(proxy={"server": os.environ["HTTPS_PROXY"]})
    page = browser.new_page()
    response = page.goto(URL, wait_until="networkidle")
    text = page.inner_text("body")
    page.screenshot(path="evidence.png")
    browser.close()

position = text.find(MARKER)

print(f"GET {URL} answered {response.status if response else 'nothing'}")
print(f"Page text around the marker: {text[max(position - 40, 0):position + 80]!r}" if position >= 0 else "The marker isn't on the page")

sys.exit(0 if position >= 0 else 1)

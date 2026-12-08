"""A browse script: copy it into your own directory, change the steps, and run it with `res browse <path>`.

`page` is a Playwright page in a fresh headless Chromium. `res.save(page)` saves the page as it
stands as a source and returns the source's id, and `res.shot(page, "name")` shows you a screenshot.

Steps that reach what a plain fetch can't go into `reach`, each followed by a wait for what it opens:

    page.get_by_role("tab", name="Financials").click()
    page.get_by_label("Search").fill("annual report 2025")
    page.keyboard.press("Enter")
    page.wait_for_selector("table")
"""

ADDRESS = "https://example.com/"
COOKIE_BUTTONS = ["Accept all", "Accept", "I agree", "Got it"]


def dismiss_banner(page):
    for label in COOKIE_BUTTONS:
        button = page.get_by_role("button", name=label, exact=True)

        if button.count() > 0 and button.first.is_visible():
            button.first.click()

            return


def reach(page):
    page.wait_for_load_state("networkidle")


def run(page, res):
    page.goto(ADDRESS, wait_until="domcontentloaded")
    dismiss_banner(page)
    reach(page)
    res.shot(page, "reached")
    res.save(page)

import re

from agentjam._events import SourceResponse
from agentjam._pages import (
    Page,
    PageLink,
    PageOption,
    construct_failure_page,
    construct_html_page,
    construct_redirect,
    construct_success_page,
)

HOSTILE = '<script>alert("x")</script>&\''

ESCAPED_HOSTILE = "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;"

ICON = '<svg viewBox="0 0 1 1"><path d="M0 0h1v1H0z"/></svg>'


def test_renders_a_themed_page_whose_head_names_its_title_and_asks_not_to_be_indexed() -> (
    None
):
    page = construct_html_page(200, Page(title="Pick one"))
    body = page.body or ""

    assert page.status == 200
    assert re.match(r'^<!doctype html><html lang="en"><head>', body)
    assert (
        '<meta name="viewport" content="width=device-width, initial-scale=1">' in body
    )
    assert '<meta name="robots" content="noindex">' in body
    assert '<meta name="color-scheme" content="light dark">' in body
    assert (
        '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f7f7f8">'
        in body
    )
    assert (
        '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0b0b0c">'
        in body
    )
    assert "<title>Pick one | AgentJam</title>" in body
    assert "@media (prefers-color-scheme: dark)" in body
    assert '<header><span class="wordmark" translate="no"><svg' in body
    assert (
        '<main><div class="card"><div class="heading"><h1>Pick one</h1></div></div></main>'
        in body
    )
    assert "<script" not in body


def test_answers_with_security_headers_that_forbid_scripts_framing_and_caching() -> (
    None
):
    page = construct_html_page(200, Page(title="Pick one"))

    assert page.headers == {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
    }


def test_lists_options_as_buttons_with_each_ones_icon_and_caption() -> None:
    page = construct_html_page(
        200,
        Page(
            title="Pick one",
            options=[
                PageOption(
                    url="https://a.example/?x=1&y=2",
                    text="ada@example.com",
                    caption="Gmail",
                    icon=ICON,
                ),
                PageOption(url="https://b.example/", text="Connect another account"),
            ],
        ),
    )

    assert (
        f'<ul class="options"><li><a class="option" href="https://a.example/?x=1&amp;y=2"><span class="icon" aria-hidden="true">{ICON}</span><span class="option-text"><span>ada@example.com</span><span class="caption">Gmail</span></span></a></li><li><a class="option" href="https://b.example/"><span class="option-text"><span>Connect another account</span></span></a></li></ul>'
        in (page.body or "")
    )


def test_escapes_every_text_it_shows_leaving_icons_as_they_are() -> None:
    page = construct_html_page(
        400,
        Page(
            title=HOSTILE,
            description=HOSTILE,
            options=[
                PageOption(
                    url=f'https://a.example/"{HOSTILE}',
                    text=HOSTILE,
                    caption=HOSTILE,
                    icon=ICON,
                )
            ],
            action=PageLink(url=f'https://b.example/"{HOSTILE}', text=HOSTILE),
        ),
    )
    body = page.body or ""

    assert "<script>" not in body
    assert f"<title>{ESCAPED_HOSTILE} | AgentJam</title>" in body
    assert f"<h1>{ESCAPED_HOSTILE}</h1><p>{ESCAPED_HOSTILE}</p>" in body
    assert f'href="https://a.example/&quot;{ESCAPED_HOSTILE}"' in body
    assert f"<span>{ESCAPED_HOSTILE}</span>" in body
    assert f'<span class="caption">{ESCAPED_HOSTILE}</span>' in body
    assert (
        f'<a class="button" href="https://b.example/&quot;{ESCAPED_HOSTILE}">{ESCAPED_HOSTILE}</a>'
        in body
    )
    assert ICON in body


def test_tells_the_human_theyre_all_set() -> None:
    page = construct_success_page(
        "Your account is connected, so you can close this tab."
    )
    body = page.body or ""

    assert page.status == 200
    assert "<title>You&#39;re all set | AgentJam</title>" in body
    assert (
        "<h1>You&#39;re all set</h1><p>Your account is connected, so you can close this tab.</p>"
        in body
    )
    assert 'class="button"' not in body


def test_tells_the_human_connecting_failed_with_a_primary_button_to_try_again() -> None:
    page = construct_failure_page(
        "The provider refused the code", "https://consent.example/?a=1&b=2"
    )
    body = page.body or ""

    assert page.status == 400
    assert "<title>Couldn&#39;t connect your account | AgentJam</title>" in body
    assert (
        '<h1>Couldn&#39;t connect your account</h1><p>The provider refused the code</p></div><a class="button" href="https://consent.example/?a=1&amp;b=2">Try again</a>'
        in body
    )


def test_leaves_out_the_retry_button_when_the_human_cant_try_again() -> None:
    page = construct_failure_page("The human denied access")

    assert 'class="button"' not in (page.body or "")


def test_redirects_without_a_page() -> None:
    assert construct_redirect("https://consent.example/?a=1") == SourceResponse(
        status=302,
        headers={
            "location": "https://consent.example/?a=1",
            "cache-control": "no-store",
        },
    )

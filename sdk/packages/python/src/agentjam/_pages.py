from collections.abc import Sequence
from dataclasses import dataclass

from agentjam._events import SourceResponse
from agentjam._theme import PAGE_STYLES, WORDMARK

HTML_ESCAPES = str.maketrans(
    {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}
)

PAGE_HEADERS = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
}


@dataclass(frozen=True, kw_only=True)
class PageLink:
    """A link the page shows as a button."""

    url: str
    text: str


@dataclass(frozen=True, kw_only=True)
class PageOption(PageLink):
    """A link the page lists as an outline button, such as one of the chooser's accounts."""

    caption: str | None = None
    """A smaller line under the text, such as the provider an account is of."""
    icon: str | None = None
    """An inline `<svg>` drawn beside the text, which the page includes as is."""


@dataclass(frozen=True, kw_only=True)
class Page:
    """What a page shows the human, every text of which the page escapes."""

    title: str
    description: str | None = None
    options: Sequence[PageOption] | None = None
    action: PageLink | None = None
    """The page's primary button, such as a link to try again."""


def escape_html(text: str) -> str:
    return text.translate(HTML_ESCAPES)


def construct_option(option: PageOption) -> str:
    drawn = (
        ""
        if option.icon is None
        else f'<span class="icon" aria-hidden="true">{option.icon}</span>'
    )

    subtitle = (
        ""
        if option.caption is None
        else f'<span class="caption">{escape_html(option.caption)}</span>'
    )

    return f'<li><a class="option" href="{escape_html(option.url)}">{drawn}<span class="option-text"><span>{escape_html(option.text)}</span>{subtitle}</span></a></li>'


def construct_body(page: Page) -> str:
    details = (
        "" if page.description is None else f"<p>{escape_html(page.description)}</p>"
    )

    listed = (
        ""
        if page.options is None
        else f'<ul class="options">{"".join(map(construct_option, page.options))}</ul>'
    )

    button = (
        ""
        if page.action is None
        else f'<a class="button" href="{escape_html(page.action.url)}">{escape_html(page.action.text)}</a>'
    )

    return f'<div class="heading"><h1>{escape_html(page.title)}</h1>{details}</div>{listed}{button}'


def construct_html_page(status: int, page: Page) -> SourceResponse:
    """Renders `page` in AgentJam's theme, answering with `status`."""
    body = f'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="color-scheme" content="light dark"><meta name="theme-color" media="(prefers-color-scheme: light)" content="#f7f7f8"><meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0b0b0c"><title>{escape_html(page.title)} | AgentJam</title><style>{PAGE_STYLES}</style></head><body><header>{WORDMARK}</header><main><div class="card">{construct_body(page)}</div></main></body></html>'

    return SourceResponse(status=status, headers={**PAGE_HEADERS}, body=body)


def construct_success_page(message: str) -> SourceResponse:
    """Tells the human an account is connected, or needs nothing more of them, with `message` saying which."""
    return construct_html_page(200, Page(title="You're all set", description=message))


def construct_failure_page(
    message: str, retry_url: str | None = None
) -> SourceResponse:
    """Tells the human connecting failed because of `message`, linking to `retry_url` when they can try again there."""
    action = None if retry_url is None else PageLink(url=retry_url, text="Try again")

    return construct_html_page(
        400,
        Page(title="Couldn't connect your account", description=message, action=action),
    )


def construct_redirect(url: str) -> SourceResponse:
    return SourceResponse(
        status=302, headers={"location": url, "cache-control": "no-store"}
    )

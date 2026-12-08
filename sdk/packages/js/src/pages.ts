import type { SourceResponse } from "./events.js";
import { pageStyles, wordmark } from "./theme.js";

const htmlEscapes: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export const escapeHtml = (text: string) =>
  text.replaceAll(/[&<>"']/g, (character) => htmlEscapes[character]!);

/** A link the page shows as a button. */
export type PageLink = { url: string; text: string };

/** A link the page lists as an outline button, such as one of the chooser's accounts. */
export type PageOption = PageLink & {
  /** A smaller line under the text, such as the provider an account is of. */
  caption?: string | undefined;
  /** An inline `<svg>` drawn beside the text, which the page includes as is. */
  icon?: string | undefined;
};

/** What a page shows the human, every text of which the page escapes. */
export type Page = {
  title: string;
  description?: string;
  options?: PageOption[];
  /** The page's primary button, such as a link to try again. */
  action?: PageLink;
};

const pageHeaders = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

const constructOption = ({ url, text, caption, icon }: PageOption) => {
  const drawn =
    icon === undefined
      ? ""
      : `<span class="icon" aria-hidden="true">${icon}</span>`;

  const subtitle =
    caption === undefined
      ? ""
      : `<span class="caption">${escapeHtml(caption)}</span>`;

  return `<li><a class="option" href="${escapeHtml(url)}">${drawn}<span class="option-text"><span>${escapeHtml(text)}</span>${subtitle}</span></a></li>`;
};

const constructBody = ({ title, description, options, action }: Page) => {
  const details =
    description === undefined ? "" : `<p>${escapeHtml(description)}</p>`;

  const list =
    options === undefined
      ? ""
      : `<ul class="options">${options.map(constructOption).join("")}</ul>`;

  const button =
    action === undefined
      ? ""
      : `<a class="button" href="${escapeHtml(action.url)}">${escapeHtml(action.text)}</a>`;

  return `<div class="heading"><h1>${escapeHtml(title)}</h1>${details}</div>${list}${button}`;
};

/** Renders `page` in AgentJam's theme, answering with `status`. */
export const constructHtmlPage = (
  status: number,
  page: Page,
): SourceResponse => ({
  status,
  headers: { ...pageHeaders },
  body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="color-scheme" content="light dark"><meta name="theme-color" media="(prefers-color-scheme: light)" content="#f7f7f8"><meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0b0b0c"><title>${escapeHtml(page.title)} | AgentJam</title><style>${pageStyles}</style></head><body><header>${wordmark}</header><main><div class="card">${constructBody(page)}</div></main></body></html>`,
});

/** Tells the human an account is connected, or needs nothing more of them, with `message` saying which. */
export const constructSuccessPage = (message: string) =>
  constructHtmlPage(200, { title: "You're all set", description: message });

/** Tells the human connecting failed because of `message`, linking to `retryUrl` when they can try again there. */
export const constructFailurePage = (message: string, retryUrl?: string) =>
  constructHtmlPage(400, {
    title: "Couldn't connect your account",
    description: message,
    ...(retryUrl !== undefined && {
      action: { url: retryUrl, text: "Try again" },
    }),
  });

export const constructRedirect = (url: string): SourceResponse => ({
  status: 302,
  headers: { location: url, "cache-control": "no-store" },
});

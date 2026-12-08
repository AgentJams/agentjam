import { describe, expect, it } from "vitest";
import {
  constructFailurePage,
  constructHtmlPage,
  constructRedirect,
  constructSuccessPage,
} from "../src/pages.js";

const hostile = `<script>alert("x")</script>&'`;

const escapedHostile =
  "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;";

const icon = `<svg viewBox="0 0 1 1"><path d="M0 0h1v1H0z"/></svg>`;

describe("pages", () => {
  it("renders a themed page whose head names its title and asks not to be indexed", () => {
    const { status, body } = constructHtmlPage(200, { title: "Pick one" });

    expect(status).toBe(200);
    expect(body).toMatch(/^<!doctype html><html lang="en"><head>/);
    expect(body).toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
    );
    expect(body).toContain('<meta name="robots" content="noindex">');
    expect(body).toContain('<meta name="color-scheme" content="light dark">');
    expect(body).toContain(
      '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f7f7f8">',
    );
    expect(body).toContain(
      '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0b0b0c">',
    );
    expect(body).toContain("<title>Pick one | AgentJam</title>");
    expect(body).toContain("@media (prefers-color-scheme: dark)");
    expect(body).toContain(
      '<header><span class="wordmark" translate="no"><svg',
    );
    expect(body).toContain(
      '<main><div class="card"><div class="heading"><h1>Pick one</h1></div></div></main>',
    );
    expect(body).not.toContain("<script");
  });

  it("answers with security headers that forbid scripts, framing and caching", () => {
    const { headers } = constructHtmlPage(200, { title: "Pick one" });

    expect(headers).toEqual({
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
    });
  });

  it("lists options as buttons, with each one's icon and caption", () => {
    const { body } = constructHtmlPage(200, {
      title: "Pick one",
      options: [
        {
          url: "https://a.example/?x=1&y=2",
          text: "ada@example.com",
          caption: "Gmail",
          icon,
        },
        { url: "https://b.example/", text: "Connect another account" },
      ],
    });

    expect(body).toContain(
      `<ul class="options"><li><a class="option" href="https://a.example/?x=1&amp;y=2"><span class="icon" aria-hidden="true">${icon}</span><span class="option-text"><span>ada@example.com</span><span class="caption">Gmail</span></span></a></li><li><a class="option" href="https://b.example/"><span class="option-text"><span>Connect another account</span></span></a></li></ul>`,
    );
  });

  it("escapes every text it shows, leaving icons as they are", () => {
    const { body } = constructHtmlPage(400, {
      title: hostile,
      description: hostile,
      options: [
        {
          url: `https://a.example/"${hostile}`,
          text: hostile,
          caption: hostile,
          icon,
        },
      ],
      action: { url: `https://b.example/"${hostile}`, text: hostile },
    });

    expect(body).not.toContain("<script>");
    expect(body).toContain(`<title>${escapedHostile} | AgentJam</title>`);
    expect(body).toContain(
      `<h1>${escapedHostile}</h1><p>${escapedHostile}</p>`,
    );
    expect(body).toContain(`href="https://a.example/&quot;${escapedHostile}"`);
    expect(body).toContain(`<span>${escapedHostile}</span>`);
    expect(body).toContain(`<span class="caption">${escapedHostile}</span>`);
    expect(body).toContain(
      `<a class="button" href="https://b.example/&quot;${escapedHostile}">${escapedHostile}</a>`,
    );
    expect(body).toContain(icon);
  });

  it("tells the human they're all set", () => {
    const { status, body } = constructSuccessPage(
      "Your account is connected, so you can close this tab.",
    );

    expect(status).toBe(200);
    expect(body).toContain("<title>You&#39;re all set | AgentJam</title>");
    expect(body).toContain(
      "<h1>You&#39;re all set</h1><p>Your account is connected, so you can close this tab.</p>",
    );
    expect(body).not.toContain('class="button"');
  });

  it("tells the human connecting failed, with a primary button to try again", () => {
    const { status, body } = constructFailurePage(
      "The provider refused the code",
      "https://consent.example/?a=1&b=2",
    );

    expect(status).toBe(400);
    expect(body).toContain(
      "<title>Couldn&#39;t connect your account | AgentJam</title>",
    );
    expect(body).toContain(
      '<h1>Couldn&#39;t connect your account</h1><p>The provider refused the code</p></div><a class="button" href="https://consent.example/?a=1&amp;b=2">Try again</a>',
    );
  });

  it("leaves out the retry button when the human can't try again", () => {
    const { body } = constructFailurePage("The human denied access");

    expect(body).not.toContain('class="button"');
  });

  it("redirects without a page", () => {
    expect(constructRedirect("https://consent.example/?a=1")).toEqual({
      status: 302,
      headers: {
        location: "https://consent.example/?a=1",
        "cache-control": "no-store",
      },
    });
  });
});

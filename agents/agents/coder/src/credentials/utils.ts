import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import {
  CIRCLE_ALERT_ICON,
  CIRCLE_CHECK_ICON,
  DATE_FORMAT,
  HTML_ESCAPES,
  LOGO_MARK,
  MANAGE_ACTIONS,
  MAX_SECRET_LENGTH,
  MAX_SECRETS_PER_REPOSITORY,
  SECRET_LINK_TTL_MS,
  SECRET_MANAGE_PATH,
  SECRET_PAGE_STYLES,
} from "./constants.js";
import type {
  ManageAction,
  PageContent,
  PageNotice,
  SecretLocation,
  SecretTarget,
  StoredSecret,
} from "./types.js";

export const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

export const randomToken = () => randomBytes(32).toString("base64url");

export const secretName = ({
  principal,
  repositoryId,
  host,
  header,
}: SecretTarget) =>
  `coder_repo_${sha256([principal, repositoryId, host, header].join("\n")).slice(0, 32)}`;

export const isValidSecretValue = (value: string) =>
  value.length > 0 &&
  value.length <= MAX_SECRET_LENGTH &&
  /^[\x20-\x7e\t]+$/.test(value);

export const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character);

export const cookieValue = (header: string | undefined, name: string) =>
  header
    ?.split(";")
    .map((cookie) => cookie.trim().split("="))
    .find(([key]) => key === name)?.[1];

export const readLimitedBody = async (
  request: IncomingMessage,
  limit: number,
) => {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of request) {
    size += chunk.length;

    if (size > limit) {
      request.destroy();

      return undefined;
    }

    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString("utf8");
};

export const secretPage = ({
  title,
  description,
  body = "",
  footer = "",
}: PageContent) =>
  `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f7f7f8">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0b0b0c">
<title>${escapeHtml(title)} | AgentJam</title>
<style>${SECRET_PAGE_STYLES}</style>
</head>
<body>
<header>
<span class="wordmark" translate="no">${LOGO_MARK}<span>Agent<span class="jam">Jam</span></span></span>
</header>
<main>
<div class="card">
<div class="heading">
<h1>${escapeHtml(title)}</h1>
<p class="description">${description}</p>
</div>
${body}
</div>
${footer && `<p class="footer">${footer}</p>`}
</main>
</body>
</html>`;

export const messagePage = (title: string, text: string) =>
  secretPage({ title, description: escapeHtml(text) });

export const secretDescription = ({ host, header }: SecretLocation) =>
  `${host} (${header} header)`;

export const isManageAction = (action: string): action is ManageAction =>
  MANAGE_ACTIONS.some((known) => known === action);

const code = (text: string) =>
  `<span class="code" translate="no">${escapeHtml(text)}</span>`;

const manageForm = (
  nonce: string,
  action: ManageAction,
  button: string,
  fields: Record<string, string> = {},
) =>
  `<form method="post" action="${SECRET_MANAGE_PATH}">
<input type="hidden" name="nonce" value="${escapeHtml(nonce)}">
<input type="hidden" name="action" value="${action}">
${Object.entries(fields)
  .map(
    ([name, value]) =>
      `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`,
  )
  .join("\n")}
${button}
</form>`;

const confirmation = (
  className: string,
  label: string,
  warning: string,
  form: string,
) =>
  `<details class="${className}">
<summary class="button button-ghost button-sm"><span class="when-closed">${label}</span><span class="when-open">Cancel</span></summary>
<div class="confirm">
<p class="hint">${warning}</p>
${form}
</div>
</details>`;

const noticeAlert = ({ tone, text }: PageNotice) =>
  `<div class="alert alert-${tone}" role="${tone === "error" ? "alert" : "status"}">${tone === "error" ? CIRCLE_ALERT_ICON : CIRCLE_CHECK_ICON}<p>${escapeHtml(text)}</p></div>`;

const addForm = (nonce: string, secrets: StoredSecret[]) =>
  secrets.length >= MAX_SECRETS_PER_REPOSITORY
    ? `<p class="add-secret hint">This repository has ${MAX_SECRETS_PER_REPOSITORY} secrets, the most it can hold. Delete one to add another.</p>`
    : `<form method="post" action="${SECRET_MANAGE_PATH}" autocomplete="off" class="add-secret stack">
<input type="hidden" name="nonce" value="${escapeHtml(nonce)}">
<input type="hidden" name="action" value="add">
<h2>Add a secret</h2>
<div class="field">
<label for="host">Host</label>
<input class="input" type="text" id="host" name="host" required maxlength="253" autocomplete="off" spellcheck="false" placeholder="npm.pkg.github.com" aria-describedby="host-hint">
<p id="host-hint" class="hint">The exact hostname whose HTTPS requests get the secret. Adding one for a host and header that already has a secret replaces it.</p>
</div>
<div class="field">
<label for="header">Header</label>
<input class="input" type="text" id="header" name="header" maxlength="64" autocomplete="off" spellcheck="false" placeholder="authorization">
</div>
<div class="field">
<label for="prefix">Prefix</label>
<input class="input" type="text" id="prefix" name="prefix" maxlength="32" autocomplete="off" spellcheck="false" placeholder="Bearer " aria-describedby="prefix-hint">
<p id="prefix-hint" class="hint">What goes before the secret in the header, if anything.</p>
</div>
<div class="field">
<label for="value">Secret</label>
<input class="input" type="password" id="value" name="value" required maxlength="${MAX_SECRET_LENGTH}" autocomplete="off" spellcheck="false" aria-describedby="value-hint">
<p id="value-hint" class="hint">One line of text, up to 8 KB, such as an access token. The coding agent never sees it.</p>
</div>
<button type="submit" class="button button-primary">Store secret</button>
</form>`;

const secretRow = (
  repository: string,
  nonce: string,
  { host, header, enteredBy, updatedAt }: StoredSecret,
) =>
  `<li class="secret">
<div class="secret-text">
<p class="host" translate="no">${escapeHtml(host)}</p>
<p class="meta">${code(header)} header · added by @${escapeHtml(enteredBy)} on ${DATE_FORMAT.format(updatedAt)}</p>
</div>
${confirmation(
  "secret-actions",
  "Delete",
  `Coder tasks on ${escapeHtml(repository)} stop sending it to ${code(host)}.`,
  manageForm(
    nonce,
    "delete",
    '<button type="submit" class="button button-destructive button-sm">Delete secret</button>',
    { host, header },
  ),
)}
</li>`;

/**
 * Builds the page that lists a repository's stored secrets by host and header, never their
 * values, with a button to delete each one, one to delete them all when there are several, a
 * form to add one while the repository has room, and a button to finish.
 *
 * Postcondition: every button posts to `SECRET_MANAGE_PATH` with `nonce`, and every value the
 * page shows is escaped.
 *
 * @param repository The repository the secrets belong to, as "owner/name".
 * @param login The GitHub login of the account signed in to the page.
 * @param nonce The page's single-use nonce, which its buttons send back.
 * @param secrets The repository's stored secrets.
 * @param notice What the last button press did, or why it was refused, shown above the list, if anything.
 * @return The page's HTML.
 */
export const managePage = (
  repository: string,
  login: string,
  nonce: string,
  secrets: StoredSecret[],
  notice?: PageNotice,
) =>
  secretPage({
    title: `Secrets for ${repository}`,
    description: `Coder tasks you start on ${code(repository)} send these to their hosts, such as a private package registry's token. Their values can’t be shown.`,
    body: `<div class="stack">
${notice ? noticeAlert(notice) : ""}
${
  secrets.length === 0
    ? '<p class="empty">No secrets are stored for this repository yet.</p>'
    : `<div>
<ul class="secrets">
${secrets.map((secret) => secretRow(repository, nonce, secret)).join("\n")}
</ul>
${
  secrets.length > 1
    ? confirmation(
        "danger-zone",
        "Delete all",
        `Coder tasks on ${escapeHtml(repository)} stop sending all ${secrets.length} secrets.`,
        manageForm(
          nonce,
          "delete-all",
          `<button type="submit" class="button button-destructive button-sm">Delete ${secrets.length} secrets</button>`,
        ),
      )
    : ""
}
</div>`
}
${addForm(nonce, secrets)}
${manageForm(nonce, "done", '<button type="submit" class="button button-ghost button-lg">Done</button>')}
</div>`,
    footer: `Signed in as <strong>@${escapeHtml(login)}</strong>. Press Done when you’re finished, and your agent gets a report of what changed. This page expires ${SECRET_LINK_TTL_MS / 60_000} minutes after the link was sent.`,
  });

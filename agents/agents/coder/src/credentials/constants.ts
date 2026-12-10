import { PROVIDER_CREDENTIALS } from "../sandbox/constants.js";

export const SECRET_LINK_TTL_MS = 15 * 60 * 1000;

export const SECRET_LINK_RETENTION_SECONDS = 60 * 60;

export const SECRET_LINK_POLL_MS = 3_000;

export const SECRET_PAGES_PATH = "/secrets";

export const SECRET_CALLBACK_PATH = `${SECRET_PAGES_PATH}/callback`;

export const SECRET_MANAGE_PATH = `${SECRET_PAGES_PATH}/manage`;

export const MANAGE_ACTIONS = ["add", "delete", "delete-all", "done"] as const;

export const SECRET_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export const SECRET_STATE_COOKIE = "agentjam_secret_state";

export const MAX_SECRET_LENGTH = 8 * 1024;

export const MAX_SECRET_FORM_BYTES = 32 * 1024;

export const MAX_SECRETS_PER_REPOSITORY = 10;

export const HOSTNAME_PATTERN =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

export const HEADER_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

export const PREFIX_PATTERN = /^[\x20-\x7e]{0,32}$/;

// INVARIANT: pi never gets a GitHub token or a model key, so requesters can't store one for the
// hosts the agent itself authenticates to.
export const RESERVED_SECRET_HOSTS = [
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "uploads.github.com",
  ...Object.values(PROVIDER_CREDENTIALS).map(({ host }) => host),
];

export const RESERVED_SECRET_HEADERS = [
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
  "upgrade",
  "te",
  "trailer",
];

export const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export const DATE_FORMAT = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeZone: "UTC",
});

// INVARIANT: these tokens mirror the AgentJam web app's Tempo theme (platform/frontend
// styles/themes and globals.css), so the secret pages read as part of AgentJam.
export const SECRET_PAGE_STYLES = `
:root {
  color-scheme: light dark;
  --background: #f7f7f8;
  --foreground: #131215;
  --muted-foreground: #5f5d66;
  --surface: #ffffff;
  --primary: #d03a0c;
  --primary-foreground: #ffffff;
  --destructive: #b3122e;
  --destructive-foreground: #fcfcfc;
  --success: #226747;
  --shadow-color: #131215;
  --card: color-mix(in srgb, var(--surface) 82%, transparent);
  --muted: color-mix(in srgb, var(--foreground) 4.5%, transparent);
  --accent: color-mix(in srgb, var(--foreground) 6%, transparent);
  --elevation-lg: 0 4px 8px color-mix(in srgb, var(--shadow-color) 4%, transparent),
    0 32px 64px -28px color-mix(in srgb, var(--shadow-color) 32%, transparent);
  --border: color-mix(in srgb, var(--foreground) 10%, transparent);
  --input: color-mix(in srgb, var(--foreground) 12%, transparent);
  --primary-hover: color-mix(in srgb, var(--primary) 86%, var(--foreground));
  --radius-sm: 4px;
  --radius-md: 6px;
  --radius-xl: 14px;
  --ease-out-quart: cubic-bezier(0.25, 1, 0.5, 1);
  --font-sans: "Suisse Intl", ui-sans-serif, system-ui, sans-serif;
  --font-mono: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
}

@media (prefers-color-scheme: dark) {
  :root {
    --background: #0b0b0c;
    --foreground: #f6f5f4;
    --muted-foreground: #a19f9c;
    --surface: #161617;
    --primary: #ff7a36;
    --primary-foreground: #170a03;
    --destructive: #e8434f;
    --destructive-foreground: #0e0e11;
    --success: #4bc38d;
    --shadow-color: #000000;
    --card: color-mix(in srgb, var(--surface) 72%, transparent);
    --muted: color-mix(in srgb, var(--foreground) 5%, transparent);
    --accent: color-mix(in srgb, var(--foreground) 7%, transparent);
    --elevation-lg: inset 0 1px 0 hsl(0 0% 100% / 0.07),
      0 32px 64px -28px color-mix(in srgb, var(--shadow-color) 95%, transparent);
  }
}

@media (prefers-reduced-transparency: reduce) {
  :root { --card: var(--surface); }
}

*, ::before, ::after { box-sizing: border-box; }

html { height: 100%; text-rendering: optimizeLegibility; }

body {
  display: flex;
  flex-direction: column;
  min-height: 100dvh;
  margin: 0;
  background: var(--background);
  color: var(--foreground);
  font: 400 13px/20px var(--font-sans);
  -webkit-font-smoothing: antialiased;
}

::selection { background: color-mix(in srgb, var(--primary) 22%, transparent); }

:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }

p, h1, ul { margin: 0; }

header {
  display: flex;
  align-items: center;
  height: 56px;
  padding: 0 20px;
}

.wordmark {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 500;
  letter-spacing: -0.01em;
}

.wordmark svg { width: 16px; height: 16px; flex-shrink: 0; }

.logo-agent { fill: var(--foreground); }

.logo-jam, .wordmark .jam { fill: var(--primary); color: var(--primary); }

main {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 16px 16px 80px;
}

.card {
  width: 100%;
  max-width: 400px;
  padding: 8px;
}

.heading { display: flex; flex-direction: column; gap: 6px; margin-bottom: 28px; }

.heading:last-child { margin-bottom: 0; }

h1 {
  font-size: 22px;
  font-weight: 500;
  line-height: 28px;
  letter-spacing: -0.015em;
  text-wrap: balance;
}

.description, .hint, .meta, .footer { color: var(--muted-foreground); text-wrap: pretty; }

.description strong, .footer strong { color: var(--foreground); font-weight: 500; }

.code { font-family: var(--font-mono); font-size: 12px; overflow-wrap: anywhere; }

.footer { max-width: 400px; margin-top: 28px; text-align: center; }

.stack { display: flex; flex-direction: column; gap: 20px; }

.field { display: flex; flex-direction: column; gap: 6px; }

label, .hint, .meta { font-size: 12px; line-height: 16px; }

label { color: var(--muted-foreground); font-weight: 500; }

.input {
  width: 100%;
  height: 36px;
  padding: 0 12px;
  border: 1px solid var(--input);
  border-radius: var(--radius-md);
  background: var(--muted);
  color: var(--foreground);
  font: inherit;
  transition: border-color 150ms var(--ease-out-quart), box-shadow 150ms var(--ease-out-quart),
    background-color 150ms var(--ease-out-quart);
}

.input:hover { border-color: color-mix(in srgb, var(--foreground) 20%, transparent); }

.input:focus-visible {
  outline: none;
  border-color: var(--primary);
  background: transparent;
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary) 22%, transparent);
}

.button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 32px;
  padding: 0 12px;
  border: 0;
  border-radius: var(--radius-md);
  font: 500 13px/1 var(--font-sans);
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
  transition: color 200ms var(--ease-out-quart), background-color 200ms var(--ease-out-quart),
    border-color 200ms var(--ease-out-quart), transform 200ms var(--ease-out-quart);
}

.button:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--background), 0 0 0 4px var(--primary);
}

.button:active { transform: scale(0.98); }

.button-lg { width: 100%; height: 40px; padding: 0 16px; font-size: 14px; }

.button-sm { height: 28px; padding: 0 10px; font-size: 12px; }

.button-primary {
  background: var(--primary);
  color: var(--primary-foreground);
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.14);
}

.button-primary:hover { background: var(--primary-hover); }

.button-destructive {
  background: var(--destructive);
  color: var(--destructive-foreground);
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.14);
}

.button-destructive:hover { background: color-mix(in srgb, var(--destructive) 90%, transparent); }

.button-ghost { background: transparent; color: var(--foreground); }

.button-ghost:hover, details[open] > .button-ghost { background: var(--accent); }

.alert {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
}

.alert svg { width: 16px; height: 16px; margin-top: 2px; flex-shrink: 0; }

.alert-success {
  border-color: color-mix(in srgb, var(--success) 25%, transparent);
  background: color-mix(in srgb, var(--success) 8%, transparent);
  color: var(--success);
}

.alert-error {
  border-color: color-mix(in srgb, var(--destructive) 25%, transparent);
  background: color-mix(in srgb, var(--destructive) 8%, transparent);
  color: var(--destructive);
}

.add-secret { padding-top: 20px; border-top: 1px solid var(--border); }

h2 { margin: 0; font-size: 14px; font-weight: 500; line-height: 20px; }

.secrets { padding: 0; list-style: none; }

.secret { position: relative; padding: 12px 0; }

.secret + .secret { border-top: 1px solid var(--border); }

.secret-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }

.host { padding-right: 64px; font-family: var(--font-mono); font-weight: 500; overflow-wrap: anywhere; }

.secret summary { position: absolute; top: 8px; right: -10px; }

.secret details[open] > summary { right: 0; }

summary { list-style: none; }

summary::-webkit-details-marker { display: none; }

details[open] .when-closed, details:not([open]) .when-open { display: none; }

.confirm {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 12px;
  padding: 12px 14px;
  border-radius: var(--radius-md);
  background: var(--muted);
}

.confirm .button { align-self: flex-start; }

.danger-zone { padding-top: 12px; border-top: 1px solid var(--border); }

.danger-zone > summary { margin-left: -10px; }

.empty { color: var(--muted-foreground); }

@media (min-width: 640px) {
  header { padding: 0 28px; }

  .card {
    padding: 32px;
    border: 1px solid var(--border);
    border-radius: var(--radius-xl);
    background: var(--card);
    box-shadow: var(--elevation-lg);
  }
}

@media (prefers-reduced-motion: reduce) {
  *, ::before, ::after {
    transition-duration: 0.01ms !important;
  }
}
`;

export const LOGO_MARK = `<svg viewBox="0 0 224 224" aria-hidden="true"><path class="logo-agent" d="M0,168V80A80,80 0 0 1 160,80V128H128V80A48,48 0 0 0 32,80V168Z"/><path class="logo-jam" d="M224,56V144A80,80 0 0 1 64,144V96H96V144A48,48 0 0 0 192,144V56Z"/></svg>`;

export const CIRCLE_ALERT_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>`;

export const CIRCLE_CHECK_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>`;

export const SECRET_PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  // WARNING: "no-referrer" makes browsers send `Origin: null` on the pages' own form posts,
  // which the same-origin check then rejects.
  "referrer-policy": "same-origin",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

import { fileURLToPath } from "node:url";

export const TEMPLATE_NAME = process.env.E2B_TEMPLATE ?? "agentjam-security";

export const TEMPLATE_DIRECTORY = fileURLToPath(
  new URL("../../template/", import.meta.url),
);

export const SANDBOX_VCPUS = 4;

export const SANDBOX_MEMORY_MIB = 8192;

export const SANDBOX_TIMEOUT_MS = 100 * 60_000;

export const MAX_DELIVERY_BYTES = 50 * 1024 * 1024;

export const UBUNTU_VERSION = "24.04";

export const MITMPROXY_VERSION = "12.3.1";

export const PYTHON_TOOLS = [
  "requests==2.34.2",
  "beautifulsoup4==4.15.0",
  "playwright==1.65.2",
  "PyYAML==6.0.4",
  "bandit==1.9.4",
  "detect-secrets==1.5.0",
];

export const ZAP_VERSION = "2.17.0";

export const ZAP_URL = `https://github.com/zaproxy/zaproxy/releases/download/v${ZAP_VERSION}/ZAP_${ZAP_VERSION}_Linux.tar.gz`;

export const ZAP_SHA256 =
  "efe799aaa3627db683b43f00c9c210aea0b75c00cc8f0a0f0434d12bb3ddde5a";

// WARNING: Playwright's bundled Node needs libatomic1, which `playwright install --with-deps` doesn't
// install and the Ubuntu image lacks, so without it the browser install fails.
export const APT_PACKAGES = [
  "ca-certificates",
  "curl",
  "jq",
  "libatomic1",
  "libnss3-tools",
  "nftables",
  "openjdk-17-jre-headless",
  "openssl",
  "passwd",
  "python3",
  "python3-venv",
  "sudo",
  "util-linux",
];

export const SEC_DIR = "/opt/sec";

export const ZAP_DIR = "/opt/zap";

export const BROWSERS_DIR = `${SEC_DIR}/browsers`;

export const PROXY_USER = "secproxy";

export const PROXY_URL = "http://127.0.0.1:8080";

export const POLICY_FILE = "/etc/sec/policy.json";

export const AUDIT_FILE = "/var/log/sec/traffic.jsonl";

export const CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";

export const WORKSPACE_DIR = "/home/user/assessment";

export const PROJECT_DIR = `${WORKSPACE_DIR}/project`;

export const SKILLS_DIR = `${WORKSPACE_DIR}/skills`;

export const UPLOADS_DIR = `${WORKSPACE_DIR}/uploads`;

export const OUTPUTS_DIR = `${WORKSPACE_DIR}/outputs`;

// WARNING: the account is kept outside the project directory, since everything in the project can
// be delivered to the requester and the account's password never is.
export const ACCOUNT_FILE = `${WORKSPACE_DIR}/account.json`;

// INVARIANT: `sec code scan` writes the values of the secrets it found in a reviewed repository here,
// outside the project, for the host to take out of every tool result.
export const SCANNED_SECRETS_FILE = `${WORKSPACE_DIR}/scanned-secrets.json`;

// INVARIANT: these are the names `sec replay --as` and `assess.account(name)` take, in the order
// the accounts are given.
export const ACCOUNT_NAMES = ["first", "second"];

export const LOCKDOWN_SCRIPT = `/usr/bin/python3 -I ${SEC_DIR}/bin/lockdown.py`;

export const PREFLIGHT_SCRIPT = `/usr/bin/python3 -I ${SEC_DIR}/bin/preflight.py`;

export const LOCKDOWN_TIMEOUT_MS = 120_000;

// INVARIANT: a kept sandbox's proxy goes on appending to the audit trail it was started with, so a task
// that takes the sandbox over empties it first, and delivers only its own requests.
export const AUDIT_RESET_SCRIPT = `truncate -c -s 0 ${AUDIT_FILE}`;

export const AUDIT_RESET_TIMEOUT_MS = 30_000;

export const PREFLIGHT_TIMEOUT_MS = 90_000;

// WARNING: every HTTP client in the sandbox is pointed at the proxy here, which is a convenience
// and not the enforcement: the sandbox's firewall refuses a client that ignores these.
export const SANDBOX_ENVS = {
  PATH: `${SEC_DIR}/venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
  HTTP_PROXY: PROXY_URL,
  HTTPS_PROXY: PROXY_URL,
  http_proxy: PROXY_URL,
  https_proxy: PROXY_URL,
  NO_PROXY: "127.0.0.1,localhost",
  no_proxy: "127.0.0.1,localhost",
  SSL_CERT_FILE: CA_BUNDLE,
  REQUESTS_CA_BUNDLE: CA_BUNDLE,
  CURL_CA_BUNDLE: CA_BUNDLE,
  NODE_EXTRA_CA_CERTS: CA_BUNDLE,
  PLAYWRIGHT_BROWSERS_PATH: BROWSERS_DIR,
  PYTHONDONTWRITEBYTECODE: "1",
  SEC_PROJECT: PROJECT_DIR,
  SEC_ACCOUNT: ACCOUNT_FILE,
  SEC_REDACTIONS: SCANNED_SECRETS_FILE,
  ZAP_HOME: ZAP_DIR,
};

export const AUDIT_ARTIFACT_NAME = "traffic.jsonl";

export const MAX_AUDIT_BYTES = 20 * 1024 * 1024;

export const REDACTED = "[redacted]";

export const HTML_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

// INVARIANT: these name every step `template/bin/lockdown.py` takes and every check
// `template/bin/preflight.py` makes. A sandbox is used only when each one of them reported it held.
export const LOCKDOWN_STEPS = [
  "privileges",
  "files",
  "proxy",
  "trust",
  "firewall",
  "reach",
];

export const PREFLIGHT_CHECKS = [
  "sudo",
  "su",
  "daemon",
  "direct",
  "dns",
  "proxy",
  "files",
];

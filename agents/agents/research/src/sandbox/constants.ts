import type { WorkspaceLayout } from "@agentjam/lib-harness";
import { fileURLToPath } from "node:url";

// INVARIANT: these match HOME and PROJECT in template/res/common.py.
export const WORKSPACE_DIR = "/home/user/research";
export const PROJECT_DIR = `${WORKSPACE_DIR}/project`;

export const SKILLS_DIR = `${WORKSPACE_DIR}/skills`;

export const UPLOADS_DIR = `${WORKSPACE_DIR}/uploads`;

export const OUTPUTS_DIR = `${WORKSPACE_DIR}/outputs`;

export const WORKSPACE_LAYOUT: WorkspaceLayout = {
  root: WORKSPACE_DIR,
  project: PROJECT_DIR,
  skills: SKILLS_DIR,
  uploads: UPLOADS_DIR,
  outputs: OUTPUTS_DIR,
};

// INVARIANT: this matches SEARCH_LOG in template/res/common.py, where `res search` logs each search.
export const SEARCH_LOG_FILE = `${WORKSPACE_DIR}/usage/searches.jsonl`;

// INVARIANT: `res search` asks Exa for a search of type `auto` with at most ten results (SEARCH_TYPE
// and MAX_RESULTS in template/res/search.py), which Exa charges this much for. Change it only with them.
export const SEARCH_CENTS = 0.7;

// WARNING: a task is billed for at most this many searches, which `res search` refuses to go
// beyond, so that searching can't take a task past what its skill holds up front. Raise it only
// with the hold, or by lowering RESEARCH_BUDGET's cents to match.
export const MAX_SEARCHES = 20;

// INVARIANT: package.json lists template/ in its files, so the deployed agent ships it beside dist/.
export const TEMPLATE_DIR = fileURLToPath(
  new URL("../../template/", import.meta.url),
);

export const RES_SOURCE_DIR = "res";

export const RES_DIR = "/opt/res";

export const DEFAULT_TEMPLATE_NAME = "agentjam-research";

export const SANDBOX_VCPUS = 4;

export const SANDBOX_MEMORY_MIB = 4096;

export const SANDBOX_TIMEOUT_MS = 45 * 60 * 1000;

export const MAX_DELIVERY_BYTES = 100 * 1024 * 1024;

export const BROWSERS_DIR = "/opt/ms-playwright";

export const SANDBOX_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";

// WARNING: these are passed when the sandbox is created, since a template's environment variables
// only exist during its build. Python and the tools built on it ship their own CA bundles, so they
// are pointed at the system bundle, where E2B installs the CA its egress proxy signs with when it
// adds the search key to a request.
export const SANDBOX_ENVS = {
  SSL_CERT_FILE: SANDBOX_CA_BUNDLE,
  REQUESTS_CA_BUNDLE: SANDBOX_CA_BUNDLE,
  NODE_EXTRA_CA_CERTS: SANDBOX_CA_BUNDLE,
  PLAYWRIGHT_BROWSERS_PATH: BROWSERS_DIR,
  MPLBACKEND: "Agg",
  PYTHONDONTWRITEBYTECODE: "1",
  RES_MAX_SEARCHES: String(MAX_SEARCHES),
};

// INVARIANT: the host matches the default SEARCH_URL in template/res/search.py.
export const SEARCH_HOST = "api.exa.ai";

export const SEARCH_KEY_HEADER = "x-api-key";

export const SEARCH_KEY_SECRET = "exa_api_key";

export const SEARCH_KEY_VARIABLE = "EXA_API_KEY";

export const UV_VERSION = "0.13.10";

export const PYTHON_PACKAGES = [
  "pandas==3.1.1",
  "numpy==2.5.5",
  "scipy==1.18.1",
  "pyarrow==26.0.1",
  "duckdb==2.0.1",
  "matplotlib==3.11.2",
  "trafilatura==2.4.0",
  "markitdown[docx,pptx,xlsx]==0.1.9",
  "pymupdf==2.2",
  "playwright==1.65.2",
  "openpyxl==3.1.5",
  "python-docx==1.2.0",
  "python-pptx==1.0.2",
  "lxml==6.1.3",
];

export const PANDOC_VERSION = "3.14";

export const PANDOC_URL = `https://github.com/jgm/pandoc/releases/download/${PANDOC_VERSION}/pandoc-${PANDOC_VERSION}-linux-amd64.tar.gz`;

export const PANDOC_SHA256 =
  "c5f4720cdefb3f7bdc5d07202ef579feef0d1370773c873804dd8fdaa8c4f1b8";

export const TYPST_VERSION = "0.15.1";

export const TYPST_URL = `https://github.com/typst/typst/releases/download/v${TYPST_VERSION}/typst-x86_64-unknown-linux-musl.tar.xz`;

export const TYPST_SHA256 =
  "a6d077d0a95eed5a2eba715b2dae06be954f624ccbf85758a03f389ded33118c";

export const APT_PACKAGES = [
  "xz-utils",
  "zip",
  "unzip",
  "fonts-dejavu-core",
  "fonts-liberation",
  "fonts-noto-cjk",
];

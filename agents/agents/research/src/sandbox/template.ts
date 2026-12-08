import { Template } from "e2b";
import {
  APT_PACKAGES,
  BROWSERS_DIR,
  PANDOC_SHA256,
  PANDOC_URL,
  PANDOC_VERSION,
  PROJECT_DIR,
  PYTHON_PACKAGES,
  RES_DIR,
  RES_SOURCE_DIR,
  SKILLS_DIR,
  TEMPLATE_DIR,
  TYPST_SHA256,
  TYPST_URL,
  UPLOADS_DIR,
  UV_VERSION,
} from "./constants.js";

const download = (url: string, sha256: string, file: string) => [
  `python -c "import urllib.request; urllib.request.urlretrieve('${url}', '${file}')"`,
  `echo '${sha256}  ${file}' | sha256sum --check --quiet -`,
];

const installPandoc = [
  ...download(PANDOC_URL, PANDOC_SHA256, "/tmp/pandoc.tar.gz"),
  `tar xzf /tmp/pandoc.tar.gz -C /usr/local/bin --strip-components=2 --no-same-owner pandoc-${PANDOC_VERSION}/bin/pandoc`,
  "rm /tmp/pandoc.tar.gz",
];

const installTypst = [
  ...download(TYPST_URL, TYPST_SHA256, "/tmp/typst.tar.xz"),
  "tar xJf /tmp/typst.tar.xz -C /usr/local/bin --strip-components=1 --no-same-owner typst-x86_64-unknown-linux-musl/typst",
  "rm /tmp/typst.tar.xz",
];

// WARNING: Playwright downloads its browser into the home of whoever installs it, which is root
// here, so the browser goes to a directory the sandbox's own user can read instead.
const installBrowser = [
  "playwright install-deps chromium",
  `PLAYWRIGHT_BROWSERS_PATH=${BROWSERS_DIR} playwright install chromium`,
  `chmod -R a+rX ${BROWSERS_DIR}`,
];

const installRes = [
  `test -f ${RES_DIR}/res.py`,
  `python -m compileall -q ${RES_DIR}`,
  `printf '#!/bin/sh\\nexec python ${RES_DIR}/res.py "$@"\\n' > /usr/local/bin/res && chmod a+rx /usr/local/bin/res`,
  `chmod -R a+rX ${RES_DIR}`,
];

const launchBrowser =
  `PLAYWRIGHT_BROWSERS_PATH=${BROWSERS_DIR} python -c "from playwright.sync_api import sync_playwright; ` +
  'session = sync_playwright().start(); session.chromium.launch().close(); session.stop()"';

// INVARIANT: the build fails here unless the sandbox's own user can run `res`, import what it
// builds on, start the browser and make a PDF, so a template that builds is one research can run on.
const checkTools = [
  `mkdir -p ${PROJECT_DIR} ${SKILLS_DIR} ${UPLOADS_DIR}`,
  "res --help > /dev/null",
  'python -c "import pandas, duckdb, matplotlib, trafilatura, markitdown, pymupdf, openpyxl, docx, pptx"',
  launchBrowser,
  "printf '# Check\\n\\nA line.[^1]\\n\\n[^1]: A note.\\n' > /tmp/check.md",
  "pandoc /tmp/check.md -o /tmp/check.pdf --pdf-engine=typst && test -s /tmp/check.pdf",
  "rm /tmp/check.md /tmp/check.pdf",
];

export const SANDBOX_TEMPLATE = Template({
  fileContextPath: TEMPLATE_DIR,
  fileIgnorePatterns: ["**/__pycache__"],
})
  .fromPythonImage("3.12")
  .aptInstall(APT_PACKAGES)
  .runCmd(
    [
      `pip install uv==${UV_VERSION}`,
      `uv pip install --system --compile-bytecode ${PYTHON_PACKAGES.map((pinned) => `'${pinned}'`).join(" ")}`,
    ],
    {
      user: "root",
    },
  )
  .runCmd(installPandoc, { user: "root" })
  .runCmd(installTypst, { user: "root" })
  .runCmd(installBrowser, { user: "root" })
  .copy(RES_SOURCE_DIR, `${RES_DIR}/`, { user: "root" })
  .runCmd(installRes, { user: "root" })
  .runCmd(checkTools);

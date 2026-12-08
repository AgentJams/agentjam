import { Template } from "e2b";
import {
  CLI_DIR,
  DUCKDB_VERSION,
  JQ_SHA256,
  JQ_URL,
  SKILLS_DIR,
  TEMPLATE_DIR,
} from "./constants.js";

const installJq = [
  `python -c "import urllib.request; urllib.request.urlretrieve('${JQ_URL}', '/usr/local/bin/jq')"`,
  `echo '${JQ_SHA256}  /usr/local/bin/jq' | sha256sum --check --quiet -`,
  "chmod a+rx /usr/local/bin/jq",
];

const shim = (name: string, script: string) =>
  `printf '#!/bin/sh\\n${script}\\n' > /usr/local/bin/${name} && chmod a+rx /usr/local/bin/${name}`;

export const SANDBOX_TEMPLATE = Template({
  fileContextPath: TEMPLATE_DIR,
  fileIgnorePatterns: ["**/__pycache__"],
})
  .fromPythonImage("3.12")
  .runCmd(`pip install --no-cache-dir duckdb==${DUCKDB_VERSION}`, {
    user: "root",
  })
  .runCmd(installJq, { user: "root" })
  .copy("leads", `${CLI_DIR}/`, { user: "root" })
  .runCmd(
    [
      `chmod -R a+rX ${CLI_DIR}`,
      shim("leads", `exec python ${CLI_DIR}/leads.py "$@"`),
    ],
    { user: "root" },
  )
  .runCmd([
    `mkdir -p ${SKILLS_DIR}`,
    'python -c "import duckdb"',
    "leads --help > /dev/null",
    "jq --version",
  ]);

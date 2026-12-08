import { Template } from "e2b";
import {
  JQ_SHA256,
  JQ_URL,
  OBS_DIR,
  OBS_FILES,
  PYTHON_PACKAGES,
  PYTHON_VERSION,
  TEMPLATE_DIR,
  WORKSPACE_DIR,
} from "./constants.js";

const installJq = [
  `python -c "import urllib.request; urllib.request.urlretrieve('${JQ_URL}', '/usr/local/bin/jq')"`,
  `echo '${JQ_SHA256}  /usr/local/bin/jq' | sha256sum --check --quiet -`,
  "chmod a+rx /usr/local/bin/jq",
];

const shim = (name: string, script: string) =>
  `printf '#!/bin/sh\\n${script}\\n' > /usr/local/bin/${name} && chmod a+rx /usr/local/bin/${name}`;

export const SANDBOX_TEMPLATE = Template({ fileContextPath: TEMPLATE_DIR })
  .fromPythonImage(PYTHON_VERSION)
  .runCmd(
    [
      `pip install --no-cache-dir --compile ${PYTHON_PACKAGES.join(" ")}`,
      ...installJq,
    ],
    { user: "root" },
  )
  .copy(
    OBS_FILES.map((file) => `obs/${file}`),
    `${OBS_DIR}/`,
    { user: "root" },
  )
  .runCmd(
    [
      `chmod -R a+rX ${OBS_DIR}`,
      shim("obs", `exec python ${OBS_DIR}/obs.py "$@"`),
      "obs --help > /dev/null",
    ],
    { user: "root" },
  )
  .runCmd(`mkdir -p ${WORKSPACE_DIR}`);

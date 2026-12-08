import { Template } from "e2b";
import {
  APT_PACKAGES,
  BROWSERS_DIR,
  MITMPROXY_VERSION,
  PROXY_USER,
  PYTHON_TOOLS,
  SEC_DIR,
  TEMPLATE_DIRECTORY,
  UBUNTU_VERSION,
  ZAP_DIR,
  ZAP_SHA256,
  ZAP_URL,
} from "./constants.js";

const TOOLS_PYTHON = `${SEC_DIR}/venv/bin`;

// WARNING: the proxy gets a virtual environment of its own, which the model's tools never share, so
// nothing the tools install or pin can change the code every request passes through.
const installProxy = [
  `mkdir -p ${SEC_DIR}`,
  `useradd --system --user-group --no-create-home --shell /usr/sbin/nologin ${PROXY_USER}`,
  `python3 -m venv ${SEC_DIR}/proxy-venv`,
  `${SEC_DIR}/proxy-venv/bin/pip install --no-cache-dir mitmproxy==${MITMPROXY_VERSION}`,
];

// WARNING: a .pth file adds the CLI's library to the end of the tools' import path, so a script a
// model writes anywhere can `import assess`, and nothing in the library shadows an installed package.
const linkLibrary =
  `${TOOLS_PYTHON}/python -c "import pathlib, sysconfig; ` +
  `pathlib.Path(sysconfig.get_paths()['purelib'], 'sec.pth').write_text('${SEC_DIR}/lib\\n')"`;

const installTools = [
  `python3 -m venv ${SEC_DIR}/venv`,
  `${TOOLS_PYTHON}/pip install --no-cache-dir ${PYTHON_TOOLS.join(" ")}`,
  linkLibrary,
  `PLAYWRIGHT_BROWSERS_PATH=${BROWSERS_DIR} ${TOOLS_PYTHON}/playwright install --with-deps chromium`,
];

const installZap = [
  `curl --fail --silent --show-error --location --output /tmp/zap.tar.gz ${ZAP_URL}`,
  `echo '${ZAP_SHA256}  /tmp/zap.tar.gz' | sha256sum --check --quiet -`,
  `mkdir -p ${ZAP_DIR}`,
  `tar xzf /tmp/zap.tar.gz -C ${ZAP_DIR} --strip-components=1 --no-same-owner`,
  "rm /tmp/zap.tar.gz",
];

const sealFiles = [
  `printf '#!/bin/sh\\nexec ${TOOLS_PYTHON}/python ${SEC_DIR}/lib/sec.py "$@"\\n' > /usr/local/bin/sec`,
  "chmod a+rx /usr/local/bin/sec",
  `chown -R root:root ${SEC_DIR} ${ZAP_DIR}`,
  `chmod -R u=rwX,go=rX ${SEC_DIR} ${ZAP_DIR}`,
];

export const SANDBOX_TEMPLATE = Template({
  fileContextPath: TEMPLATE_DIRECTORY,
  fileIgnorePatterns: ["**/__pycache__"],
})
  .fromUbuntuImage(UBUNTU_VERSION)
  .aptInstall(APT_PACKAGES)
  .runCmd(installProxy, { user: "root" })
  .runCmd(installTools, { user: "root" })
  .runCmd(installZap, { user: "root" })
  .copy("sec", `${SEC_DIR}/lib`, { user: "root" })
  .copy("bin", `${SEC_DIR}/bin`, { user: "root" })
  .runCmd(sealFiles, { user: "root" });

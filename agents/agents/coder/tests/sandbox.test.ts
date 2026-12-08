import { Secret, type SandboxNetworkSelector } from "e2b";
import { describe, expect, it } from "vitest";
import { PI_CGROUP } from "../src/sandbox/constants.js";
import {
  authenticatedGit,
  memoryCapped,
  sandboxNetwork,
} from "../src/sandbox/utils.js";

const select = (
  selector: SandboxNetworkSelector | undefined,
  rules: Map<string, unknown[]>,
) =>
  typeof selector === "function"
    ? selector({ allTraffic: "0.0.0.0/0", rules: rules as never })
    : selector;

describe("sandboxNetwork", () => {
  it("injects only the selected provider's key, into its own header", () => {
    const network = sandboxNetwork("google", []);
    const rules = new Map(Object.entries(network.rules ?? {}));

    expect([...rules.keys()]).toEqual(["generativelanguage.googleapis.com"]);

    expect(rules.get("generativelanguage.googleapis.com")).toEqual([
      {
        transform: {
          headers: { "x-goog-api-key": Secret.fill("gemini_api_key") },
        },
      },
    ]);

    expect(select(network.allowOut, rules)).toEqual([
      "*",
      "generativelanguage.googleapis.com",
    ]);

    expect(select(network.denyOut, rules)).toEqual(["0.0.0.0/0"]);
  });

  it("adds the repository's secrets, merging every header a host gets into its one rule", () => {
    const { rules } = sandboxNetwork("anthropic", [
      {
        host: "npm.pkg.github.com",
        header: "authorization",
        prefix: "Bearer ",
        secretName: "coder_repo_a",
      },
      {
        host: "npm.pkg.github.com",
        header: "x-org",
        prefix: "",
        secretName: "coder_repo_b",
      },
    ]);

    expect(rules).toEqual({
      "api.anthropic.com": [
        {
          transform: {
            headers: { "x-api-key": Secret.fill("anthropic_api_key") },
          },
        },
      ],
      "npm.pkg.github.com": [
        {
          transform: {
            headers: {
              authorization: `Bearer ${Secret.fill("coder_repo_a")}`,
              "x-org": Secret.fill("coder_repo_b"),
            },
          },
        },
      ],
    });
  });

  it("sends OpenAI's key as a bearer token", () => {
    const { rules } = sandboxNetwork("openai", []);

    expect(rules).toEqual({
      "api.openai.com": [
        {
          transform: {
            headers: {
              Authorization: `Bearer ${Secret.fill("openai_api_key")}`,
            },
          },
        },
      ],
    });
  });
});

describe("memoryCapped", () => {
  it("joins pi's cgroup as root, then runs the command as written as the sandbox's user, in a login shell", () => {
    const command = memoryCapped("pi --mode json 'Fix the bug'");

    expect(command).toBe(
      `{ echo $$ > ${PI_CGROUP}/cgroup.procs; } 2>/dev/null; ` +
        "exec setpriv --reuid=user --regid=user --init-groups " +
        "env HOME=/home/user USER=user LOGNAME=user " +
        `bash -l -c 'exec "$0" "$@"' pi --mode json 'Fix the bug'`,
    );
  });
});

describe("authenticatedGit", () => {
  it("ignores hooks and global config, and quotes the auth header", () => {
    const command = authenticatedGit("ghu_token", "fetch origin");

    const credentials = Buffer.from("x-access-token:ghu_token").toString(
      "base64",
    );

    expect(command).toBe(
      "GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -c core.hooksPath=/dev/null " +
        `-c http.https://github.com/.extraheader='AUTHORIZATION: basic ${credentials}' fetch origin`,
    );
  });
});

import { TemplateServices } from "@agentjam/lib-harness";
import { stubSandbox, testBuiltTag } from "@agentjam/lib-testing";
import { Secret } from "e2b";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SandboxCommands } from "../src/sandbox/commands.js";
import {
  MAX_SEARCHES,
  PYTHON_PACKAGES,
  RES_SOURCE_DIR,
  SANDBOX_ENVS,
  SANDBOX_MEMORY_MIB,
  SANDBOX_VCPUS,
  SEARCH_HOST,
  SEARCH_KEY_HEADER,
  SEARCH_KEY_SECRET,
  SEARCH_KEY_VARIABLE,
  TEMPLATE_DIR,
} from "../src/sandbox/constants.js";
import { SandboxServices } from "../src/sandbox/services.js";
import { SANDBOX_TEMPLATE } from "../src/sandbox/template.js";
import {
  billedSearches,
  pagesNetwork,
  sandboxNetwork,
} from "../src/sandbox/utils.js";

const SEARCH_KEY = "exa-key-that-must-stay-outside";

const ALL_TRAFFIC = "0.0.0.0/0";

const selected = (selector: ReturnType<typeof sandboxNetwork>["allowOut"]) => {
  const rules = new Map(Object.entries(sandboxNetwork().rules ?? {}));

  return typeof selector === "function"
    ? selector({ allTraffic: ALL_TRAFFIC, rules })
    : selector;
};

const logOf = (...entries: object[]) =>
  entries.map((entry) => JSON.stringify(entry)).join("\n");

describe("the research sandbox's network", () => {
  it("reaches every host over HTTP and HTTPS and closes every other port", () => {
    const { allowOut, denyOut } = sandboxNetwork();

    expect(selected(allowOut)).toEqual(["*", SEARCH_HOST]);
    expect(selected(denyOut)).toEqual([ALL_TRAFFIC]);
  });

  it("names the search key's secret for the egress proxy to fill, on the search host alone", () => {
    vi.stubEnv(SEARCH_KEY_VARIABLE, SEARCH_KEY);

    const { rules } = sandboxNetwork();

    expect(rules).toEqual({
      [SEARCH_HOST]: [
        {
          transform: {
            headers: { [SEARCH_KEY_HEADER]: Secret.fill(SEARCH_KEY_SECRET) },
          },
        },
      ],
    });

    expect(JSON.stringify(rules)).not.toContain(SEARCH_KEY);
  });

  it("gives the sandbox's commands no key of any provider", () => {
    expect(
      Object.keys(SANDBOX_ENVS).filter((name) =>
        /KEY|TOKEN|SECRET/i.test(name),
      ),
    ).toEqual([]);
  });

  it("refuses to open a sandbox while E2B holds no search key", async () => {
    vi.spyOn(Secret, "exists").mockResolvedValue(false);

    await expect(SandboxCommands.network()).rejects.toThrow(
      /exa_api_key.*pnpm secrets:sync/,
    );
  });

  it("opens a sandbox once E2B holds the search key", async () => {
    const exists = vi.spyOn(Secret, "exists").mockResolvedValue(true);

    expect((await SandboxCommands.network()).rules).toHaveProperty(SEARCH_HOST);
    expect(exists).toHaveBeenCalledWith(SEARCH_KEY_SECRET);
  });
});

describe("the searches a research sandbox is billed for", () => {
  it("counts every search logged, less those the provider didn't answer", () => {
    const log = logOf(
      { search: 1, query: "a" },
      { search: 2, query: "b" },
      { search: 2, failed: true },
      { search: 3, query: "c" },
    );

    expect(billedSearches(log)).toBe(2);
    expect(billedSearches("")).toBe(0);
  });

  it("skips what isn't an entry, and never counts past a task's allowance, since the sandbox's shell can write to the log", () => {
    const flooded = logOf(
      ...Array.from({ length: MAX_SEARCHES + 30 }, (_, index) => ({
        search: index + 1,
      })),
    );

    expect(
      billedSearches(
        `not json\n{"search":"many"}\n[1]\n${logOf({ search: 1 })}`,
      ),
    ).toBe(1);

    expect(billedSearches(flooded)).toBe(MAX_SEARCHES);
  });

  it("tells `res search` the allowance, and bills none when the sandbox kept no log", async () => {
    const { workspace } = stubSandbox();

    expect(SANDBOX_ENVS.RES_MAX_SEARCHES).toBe(String(MAX_SEARCHES));
    expect(await SandboxCommands.searches(workspace)).toBe(0);
  });
});

describe("a monitoring sandbox's network", () => {
  it("reaches every host over HTTP and HTTPS, with no rule and no secret for the egress proxy to fill", () => {
    const { allowOut, denyOut, ...others } = pagesNetwork();

    expect(selected(allowOut)).toEqual(["*"]);
    expect(selected(denyOut)).toEqual([ALL_TRAFFIC]);
    expect(others).toEqual({});
  });
});

describe("the research sandbox's template", () => {
  it("is tagged with a hash that follows the res command line", async () => {
    const copy = mkdtempSync(join(tmpdir(), "research-template-"));

    const template = {
      name: "agentjam-research",
      definition: SANDBOX_TEMPLATE,
      cpuCount: SANDBOX_VCPUS,
      memoryMB: SANDBOX_MEMORY_MIB,
      directory: copy,
    };

    const tag = await SandboxServices.templateTag();

    cpSync(TEMPLATE_DIR, copy, { recursive: true });

    expect(tag).toMatch(/^[0-9a-f]+$/);
    expect(await TemplateServices.tag(template)).toBe(tag);

    writeFileSync(join(copy, RES_SOURCE_DIR, "cite.py"), "# changed\n", {
      flag: "a",
    });

    expect(await TemplateServices.tag(template)).not.toBe(tag);
  });

  testBuiltTag("research", TEMPLATE_DIR, () => SandboxServices.templateTag());

  it("pins the version of every Python package it installs", () => {
    expect(
      PYTHON_PACKAGES.filter(
        (pinned) => !/^[a-z0-9-]+(\[[a-z,]+\])?==\d[\w.]*$/.test(pinned),
      ),
    ).toEqual([]);
  });
});

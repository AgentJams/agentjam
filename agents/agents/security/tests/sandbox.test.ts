import { TemplateServices, Workbench } from "@agentjam/lib-harness";
import { constructFakeStep, testBuiltTag } from "@agentjam/lib-testing";
import type { IncomingTask } from "@agentjam/sdk";
import { ALL_TRAFFIC, Template, type SandboxNetworkOpts } from "e2b";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ACCOUNT_FILE,
  AUDIT_FILE,
  AUDIT_RESET_SCRIPT,
  LOCKDOWN_SCRIPT,
  LOCKDOWN_STEPS,
  MAX_AUDIT_BYTES,
  POLICY_FILE,
  PREFLIGHT_CHECKS,
  PREFLIGHT_SCRIPT,
  PROJECT_DIR,
  PROXY_URL,
  PYTHON_TOOLS,
  SANDBOX_ENVS,
  SANDBOX_MEMORY_MIB,
  SANDBOX_VCPUS,
  TEMPLATE_DIRECTORY,
  ZAP_SHA256,
} from "../src/sandbox/constants.js";
import { SandboxServices, workbench } from "../src/sandbox/services.js";
import { SANDBOX_TEMPLATE } from "../src/sandbox/template.js";
import type { Enclosure } from "../src/sandbox/types.js";
import { enforcementSteps, redacted } from "../src/sandbox/utils.js";
import { scopeOf } from "../src/scope/utils.js";
import { enforcementOutput, PINNED_ADDRESS, stubEnclosure } from "./fakes.js";

const SCOPE = {
  ...scopeOf("https://shop.example.com/account"),
  address: PINNED_ADDRESS,
};

const LOGIN = {
  username: "tester@example.com",
  password: "correct horse&battery",
};

const fakeTask = () => {
  const delivered: unknown[] = [];

  const task = {
    id: "task-1",
    chain: { root: "task-1" },
    signal: new AbortController().signal,
    step: constructFakeStep([]),
    incrementCost: vi.fn(),
    deliver: vi.fn(async (content: unknown) => {
      delivered.push(content);
    }),
  } as unknown as IncomingTask;

  return { task, delivered };
};

const selected = (selector: SandboxNetworkOpts["allowOut"]) =>
  typeof selector === "function"
    ? selector({ allTraffic: ALL_TRAFFIC, rules: new Map() })
    : (selector ?? []);

describe("a sandbox held to its scope", () => {
  it("is opened with an egress allowlist of the scope's pinned address alone", async () => {
    stubEnclosure();
    const { task } = fakeTask();

    await SandboxServices.within(
      task,
      { scope: SCOPE, logins: [] },
      async () => {},
    );

    const [taskId, network] = vi.mocked(Workbench.prototype.open).mock
      .calls[0]!;

    expect(taskId).toBe("task-1");
    expect(selected(network?.allowOut)).toEqual([PINNED_ADDRESS]);
    expect(selected(network?.denyOut)).toEqual([ALL_TRAFFIC]);
  });

  it("is never opened offline or with every host allowed", async () => {
    stubEnclosure();
    const { task } = fakeTask();

    await SandboxServices.within(
      task,
      { scope: SCOPE, logins: [] },
      async () => {},
    );

    const [, network] = vi.mocked(Workbench.prototype.open).mock.calls[0]!;

    expect(network).toBeDefined();
    expect(selected(network?.allowOut)).not.toContain("*");
  });

  it("is locked down as root with the scope's policy, then checked as the model's user, before any work", async () => {
    const sandbox = stubEnclosure();
    const { task } = fakeTask();
    const seen: string[][] = [];

    await SandboxServices.within(
      task,
      { scope: SCOPE, logins: [] },
      async () => {
        seen.push([...sandbox.rootCommands], [...sandbox.commands]);
      },
    );

    expect(JSON.parse(sandbox.rootFiles.get(POLICY_FILE)!)).toMatchObject({
      origin: "https://shop.example.com",
      host: "shop.example.com",
      port: 443,
      methods: ["GET", "HEAD", "OPTIONS", "POST"],
    });

    expect(seen).toEqual([[LOCKDOWN_SCRIPT], [PREFLIGHT_SCRIPT]]);
    expect(sandbox.commands).not.toContain(LOCKDOWN_SCRIPT);
  });

  it("gives the work what was proven about the sandbox, and returns what the work did", async () => {
    stubEnclosure();
    const { task } = fakeTask();

    const result = await SandboxServices.within(
      task,
      { scope: SCOPE, logins: [LOGIN] },
      async ({ policy, enforcement }: Enclosure) => ({
        methods: policy.methods,
        held: enforcement.map(({ name }) => name),
      }),
    );

    expect(result.methods).toEqual([
      "GET",
      "HEAD",
      "OPTIONS",
      "POST",
      "PUT",
      "PATCH",
    ]);

    expect(result.held).toEqual([...LOCKDOWN_STEPS, ...PREFLIGHT_CHECKS]);
  });

  it("is closed and billed when the work is done, and when the work fails", async () => {
    stubEnclosure();
    const { task } = fakeTask();

    await SandboxServices.within(
      task,
      { scope: SCOPE, logins: [] },
      async () => {},
    );

    await expect(
      SandboxServices.within(task, { scope: SCOPE, logins: [] }, async () => {
        throw new Error("the model gave up");
      }),
    ).rejects.toThrow("the model gave up");

    expect(Workbench.prototype.close).toHaveBeenCalledTimes(2);
  });

  it("keeps the test account outside the project, and only when one was given", async () => {
    const sandbox = stubEnclosure();
    const { task } = fakeTask();

    await SandboxServices.within(
      task,
      { scope: SCOPE, logins: [] },
      async () => {},
    );

    expect(sandbox.files.has(ACCOUNT_FILE)).toBe(false);

    await SandboxServices.within(
      task,
      { scope: SCOPE, logins: [LOGIN] },
      async () => {},
    );

    expect(JSON.parse(sandbox.files.get(ACCOUNT_FILE) as string)).toEqual({
      ...LOGIN,
      accounts: { first: LOGIN },
    });

    expect(ACCOUNT_FILE.startsWith(`${PROJECT_DIR}/`)).toBe(false);

    const second = { username: "viewer@example.com", password: "staple-gun" };

    await SandboxServices.within(
      task,
      { scope: SCOPE, logins: [LOGIN, second] },
      async () => {},
    );

    expect(JSON.parse(sandbox.files.get(ACCOUNT_FILE) as string)).toEqual({
      ...LOGIN,
      accounts: { first: LOGIN, second },
    });

    expect([...sandbox.rootFiles.values()].join()).not.toContain(
      LOGIN.password,
    );
  });
});

describe("a sandbox kept for a follow-up", () => {
  it("is tagged with its origin and its policy, so a test held to other methods never takes it over", async () => {
    stubEnclosure();
    const { task } = fakeTask();
    const open = vi.mocked(Workbench.prototype.open);

    await SandboxServices.within(
      task,
      { scope: SCOPE, logins: [], keepable: true },
      async () => {},
    );

    await SandboxServices.within(
      task,
      { scope: SCOPE, logins: [LOGIN], keepable: true },
      async () => {},
    );

    const [signedOut, signedIn] = open.mock.calls.map(
      ([, , options]) => options,
    );

    expect(signedOut).toMatchObject({
      chain: "task-1",
      tags: { origin: "https://shop.example.com" },
    });

    expect(signedOut?.tags?.policy).not.toBe(signedIn?.tags?.policy);
  });

  it("is paused with the test accounts deleted once the work is done", async () => {
    const sandbox = stubEnclosure();
    const { task } = fakeTask();
    const keep = vi.spyOn(Workbench.prototype, "keep").mockResolvedValue(true);

    vi.mocked(Workbench.prototype.open).mockResolvedValue({
      ...sandbox.workspace,
      keepable: true,
    });

    await SandboxServices.within(
      task,
      { scope: SCOPE, logins: [LOGIN], keepable: true },
      async () => {
        expect(sandbox.files.has(ACCOUNT_FILE)).toBe(true);
      },
    );

    expect(sandbox.files.has(ACCOUNT_FILE)).toBe(false);
    expect(keep).toHaveBeenCalledOnce();
    expect(Workbench.prototype.close).not.toHaveBeenCalled();
  });

  it("is taken over with its audit trail emptied and its preflight run again, and no second lockdown", async () => {
    const sandbox = stubEnclosure();
    const { task } = fakeTask();

    vi.mocked(Workbench.prototype.adopt).mockResolvedValue({
      ...sandbox.workspace,
      keepable: true,
    });

    vi.spyOn(Workbench.prototype, "keep").mockResolvedValue(true);

    const { filesKept, enforcement } = await SandboxServices.within(
      task,
      { scope: SCOPE, logins: [LOGIN], keepable: true, adopts: "earlier" },
      async (enclosure: Enclosure) => enclosure,
    );

    expect(filesKept).toBe(true);
    expect(enforcement.map(({ name }) => name)).toEqual(PREFLIGHT_CHECKS);
    expect(sandbox.rootCommands).toEqual([AUDIT_RESET_SCRIPT]);
    expect(sandbox.commands).toEqual([PREFLIGHT_SCRIPT]);
    expect(Workbench.prototype.open).not.toHaveBeenCalled();
  });

  it("isn't taken over when no earlier task's conversation is gone on from", async () => {
    stubEnclosure();

    const task = {
      ...fakeTask().task,
      previous: { id: "earlier" },
    } as IncomingTask;

    await SandboxServices.within(
      task,
      { scope: SCOPE, logins: [], keepable: true },
      async () => {},
    );

    expect(Workbench.prototype.adopt).not.toHaveBeenCalled();
  });
});

const attemptWithin = async (sandbox: ReturnType<typeof stubEnclosure>) => {
  const { task } = fakeTask();
  const work = vi.fn(async () => "tested");

  const outcome = await SandboxServices.within(
    task,
    { scope: SCOPE, logins: [LOGIN] },
    work,
  ).catch((error: Error) => error);

  return { outcome, work, sandbox };
};

describe("a sandbox that couldn't be held to its scope", () => {
  it.each(LOCKDOWN_STEPS)(
    "tests nothing when the lockdown's %s step failed",
    async (step) => {
      const sandbox = stubEnclosure();

      sandbox.lockdown.exitCode = 1;
      sandbox.lockdown.output = enforcementOutput(LOCKDOWN_STEPS, step);

      const { outcome, work } = await attemptWithin(sandbox);

      expect(outcome).toBeInstanceOf(Error);

      expect((outcome as Error).message).toMatch(
        /couldn't be held to its scope, so nothing was tested/,
      );

      expect((outcome as Error).message).toContain(
        `${step}: ${step} is still open`,
      );

      expect(work).not.toHaveBeenCalled();
      expect(sandbox.commands).toEqual([]);
      expect(sandbox.files.has(ACCOUNT_FILE)).toBe(false);
      expect(Workbench.prototype.close).toHaveBeenCalledTimes(1);
    },
  );

  it.each(PREFLIGHT_CHECKS)(
    "tests nothing when the preflight's %s check failed",
    async (check) => {
      const sandbox = stubEnclosure();

      sandbox.on(/preflight\.py/, () => ({
        exitCode: 1,
        output: enforcementOutput(PREFLIGHT_CHECKS, check),
      }));

      const { outcome, work } = await attemptWithin(sandbox);

      expect((outcome as Error).message).toContain(
        `The preflight failed (${check}: ${check} is still open)`,
      );

      expect(work).not.toHaveBeenCalled();
      expect(Workbench.prototype.close).toHaveBeenCalledTimes(1);
    },
  );

  it("tests nothing when the lockdown says it passed but left a step out", async () => {
    const sandbox = stubEnclosure();

    sandbox.lockdown.output = enforcementOutput(
      LOCKDOWN_STEPS.filter((step) => step !== "firewall"),
    );

    const { outcome, work } = await attemptWithin(sandbox);

    expect((outcome as Error).message).toContain(
      "its firewall step never reported",
    );

    expect(work).not.toHaveBeenCalled();
  });

  it("tests nothing when a check reported ok but the script failed", async () => {
    const sandbox = stubEnclosure();

    sandbox.on(/preflight\.py/, () => ({
      exitCode: 1,
      output: enforcementOutput(PREFLIGHT_CHECKS),
    }));

    const { outcome, work } = await attemptWithin(sandbox);

    expect(outcome).toBeInstanceOf(Error);
    expect(work).not.toHaveBeenCalled();
  });

  it.each([
    "",
    "Traceback (most recent call last):",
    '{"steps": "all good"}',
    '{"steps": []}',
  ])("tests nothing when the preflight printed %j", async (output) => {
    const sandbox = stubEnclosure();

    sandbox.on(/preflight\.py/, () => ({ output }));

    const { outcome, work } = await attemptWithin(sandbox);

    expect((outcome as Error).message).toContain(
      "its sudo step never reported",
    );

    expect(work).not.toHaveBeenCalled();
  });
});

const templateScript = (name: string) =>
  readFileSync(join(TEMPLATE_DIRECTORY, "bin", name), "utf8");

describe("the names of the steps the host waits for", () => {
  it("are the steps the lockdown takes", () => {
    const taken = [
      ...templateScript("lockdown.py").matchAll(/^ {8}\("(\w+)", /gm),
    ].map(([, name]) => name);

    expect(taken).toEqual(LOCKDOWN_STEPS);
  });

  it("are the checks the preflight makes", () => {
    const made = [
      ...templateScript("preflight.py").matchAll(/^ {4}\("(\w+)", /gm),
    ].map(([, name]) => name);

    expect(made).toEqual(PREFLIGHT_CHECKS);
  });

  it("are read from the last line a script printed", () => {
    expect(enforcementSteps(enforcementOutput(["sudo"]))).toEqual([
      { name: "sudo", ok: true, detail: "sudo held" },
    ]);

    expect(enforcementSteps("no json here")).toEqual([]);
  });
});

describe("the audit trail", () => {
  const TRAIL = [
    {
      n: 1,
      method: "GET",
      url: "https://shop.example.com/",
      decision: "forwarded",
    },
    {
      n: 2,
      method: "GET",
      url: "https://shop.example.com/login?password=correct+horse%26battery",
      decision: "forwarded",
    },
    {
      n: 3,
      method: "GET",
      url: "https://attacker.test/",
      decision: "refused",
      reason: "scope",
    },
  ]
    .map((line) => JSON.stringify(line))
    .join("\n");

  it("is delivered as traffic.jsonl, one line per request", async () => {
    const sandbox = stubEnclosure();
    const { task, delivered } = fakeTask();

    sandbox.files.set(AUDIT_FILE, `${TRAIL}\n`);

    expect(
      await SandboxServices.deliverAudit(sandbox.workspace, task, [
        LOGIN.password,
      ]),
    ).toBe(3);

    expect(delivered).toHaveLength(1);

    expect(delivered[0]).toMatchObject({
      options: { name: "traffic.jsonl", key: "traffic.jsonl" },
    });
  });

  it("never holds the test account's password, however a URL wrote it", async () => {
    const sandbox = stubEnclosure();
    const { task, delivered } = fakeTask();

    sandbox.files.set(AUDIT_FILE, `${TRAIL}\n`);

    await SandboxServices.deliverAudit(sandbox.workspace, task, [
      LOGIN.password,
    ]);

    const text = JSON.stringify(delivered);

    expect(text).not.toContain("correct");
    expect(text).toContain("password=[redacted]");
    expect(text).toContain("attacker.test");
  });

  it("is refused when it is too large to deliver", async () => {
    const sandbox = stubEnclosure();
    const { task } = fakeTask();

    sandbox.files.set(AUDIT_FILE, new Uint8Array(MAX_AUDIT_BYTES + 1));

    await expect(
      SandboxServices.deliverAudit(sandbox.workspace, task, []),
    ).rejects.toThrow(/over the/);
  });

  it("redacts a secret plain, URL-encoded, form-encoded and JSON-escaped", () => {
    const secret = 'pa ss"w&rd';
    const text = `a=pa ss"w&rd b=pa%20ss%22w%26rd c=pa+ss%22w%26rd d=pa ss\\"w&rd`;

    expect(redacted(text, [secret])).toBe(
      "a=[redacted] b=[redacted] c=[redacted] d=[redacted]",
    );

    expect(redacted("unchanged", [""])).toBe("unchanged");
  });
});

describe("the sandbox's environment", () => {
  it("points every HTTP client at the proxy", () => {
    expect(SANDBOX_ENVS).toMatchObject({
      HTTP_PROXY: PROXY_URL,
      HTTPS_PROXY: PROXY_URL,
      http_proxy: PROXY_URL,
      https_proxy: PROXY_URL,
    });

    expect(SANDBOX_ENVS.NO_PROXY).toBe("127.0.0.1,localhost");
  });

  it("holds no credential", () => {
    expect(
      Object.keys(SANDBOX_ENVS).filter((name) =>
        /KEY|TOKEN|SECRET|PASSWORD/i.test(name),
      ),
    ).toEqual([]);
  });

  it("works in the project directory of its layout", () => {
    expect(workbench.layout.project).toBe(PROJECT_DIR);

    expect(
      workbench.layout.project.startsWith(`${workbench.layout.root}/`),
    ).toBe(true);
  });
});

describe("the sandbox template", () => {
  it("pins every tool it installs", async () => {
    const definition = JSON.stringify(
      await Template.toJSON(SANDBOX_TEMPLATE, false),
    );

    expect(definition).toContain("mitmproxy==12.3.1");
    expect(definition).toContain("playwright==1.65.2");
    expect(definition).toContain("requests==2.34.2");
    expect(definition).toContain("beautifulsoup4==4.15.0");
    expect(definition).toContain("ZAP_2.17.0_Linux.tar.gz");
    expect(definition).toContain(ZAP_SHA256);
    expect(definition).toContain("sha256sum --check");

    expect(
      PYTHON_TOOLS.every((tool) => /^[\w-]+==\d+(\.\d+)+$/.test(tool)),
    ).toBe(true);
  });

  it("is tagged with a hash of the CLI and the lockdown it copies", async () => {
    const copy = mkdtempSync(join(tmpdir(), "sec-template-"));
    const tag = await workbench.templateTag();

    const template = {
      name: "agentjam-security",
      definition: SANDBOX_TEMPLATE,
      cpuCount: SANDBOX_VCPUS,
      memoryMB: SANDBOX_MEMORY_MIB,
      directory: copy,
    };

    cpSync(TEMPLATE_DIRECTORY, copy, { recursive: true });

    expect(await TemplateServices.tag(template)).toBe(tag);

    writeFileSync(join(copy, "bin", "lockdown.py"), "# changed\n", {
      flag: "a",
    });

    expect(await TemplateServices.tag(template)).not.toBe(tag);
  });

  testBuiltTag("security", TEMPLATE_DIRECTORY, () => workbench.templateTag());

  it("puts the CLI's library on the tools' import path, and not on the proxy's", async () => {
    const definition = JSON.stringify(
      await Template.toJSON(SANDBOX_TEMPLATE, false),
    );

    expect(definition).toContain("/opt/sec/venv/bin/python -c");
    expect(definition).toContain("sec.pth");
    expect(SANDBOX_ENVS).not.toHaveProperty("PYTHONPATH");
  });

  it("leaves the proxy's code and the CLI to root", async () => {
    const definition = JSON.stringify(
      await Template.toJSON(SANDBOX_TEMPLATE, false),
    );

    expect(definition).toContain("chown -R root:root /opt/sec");
    expect(definition).toContain("chmod -R u=rwX,go=rX /opt/sec");
  });
});

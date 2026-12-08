import { startClock } from "@agentjam/lib-harness";
import { stubSandbox } from "@agentjam/lib-testing";
import { tool, type ToolSet } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ACCOUNT_FILE, REDACTED } from "../src/sandbox/constants.js";
import { redacted, redactedValue, secretsOf } from "../src/sandbox/utils.js";
import { ToolboxServices } from "../src/toolbox/services.js";

const LOGIN = { username: "tester@example.com", password: "correct horse&<1>" };
const SECRETS = secretsOf([LOGIN]);
const CALL = { toolCallId: "call-1", messages: [] };

const run = (tools: ToolSet, name: string, input: object) => {
  const execute = tools[name]?.execute as unknown as (
    input: object,
    options: typeof CALL,
  ) => Promise<unknown>;

  return execute(input, CALL);
};

const messageOf = async (tools: ToolSet, name: string, input: object) =>
  ((await run(tools, name, input)) as { message: string }).message;

const toolsIn = (sandbox: ReturnType<typeof stubSandbox>, closing?: ToolSet) =>
  ToolboxServices.tools(
    {
      workspace: sandbox.workspace,
      signal: new AbortController().signal,
      clock: startClock(
        {
          targetMs: 60_000,
          ceilingMs: 120_000,
          maxCents: 100,
          pricedAt: "gpt-6-luna",
        },
        "gpt-6-luna",
      ),
      steps: { used: 0, max: 10 },
      skills: [],
      read: [],
      scope: undefined,
      closingTool: "finish",
    },
    SECRETS,
    closing,
  );

describe("what is taken out of text before it leaves the agent", () => {
  it.each([
    ["as it is", LOGIN.password],
    ["in a URL", encodeURIComponent(LOGIN.password)],
    ["in a submitted form", "correct+horse%26%3C1%3E"],
    ["in JSON", JSON.stringify(LOGIN.password)],
    ["in a page's HTML", "correct horse&amp;&lt;1&gt;"],
    ["in base64", Buffer.from(LOGIN.password).toString("base64")],
    [
      "in a Basic authentication header",
      `Authorization: Basic ${Buffer.from(`${LOGIN.username}:${LOGIN.password}`).toString("base64")}`,
    ],
  ])("is a password %s", (_form, text) => {
    const cleaned = redacted(`before ${text} after`, SECRETS);

    expect(cleaned).toContain(REDACTED);
    expect(cleaned).not.toContain("correct");

    expect(cleaned).not.toContain(
      Buffer.from(LOGIN.password).toString("base64"),
    );

    expect(cleaned).toMatch(/^before .* after$/);
  });

  it("is every account's password, and nothing when no account was given", () => {
    const second = {
      username: "viewer@example.com",
      password: "battery-staple",
    };

    expect(secretsOf([LOGIN, second])).toEqual([
      LOGIN.password,
      `${LOGIN.username}:${LOGIN.password}`,
      second.password,
      `${second.username}:${second.password}`,
    ]);

    expect(secretsOf([])).toEqual([]);
    expect(redacted("nothing to hide", [])).toBe("nothing to hide");
  });

  it("is found however deep a value holds it, and leaves the value's shape and its bytes alone", () => {
    const bytes = new Uint8Array([1, 2, 3]);

    expect(
      redactedValue(
        {
          message: `password=${LOGIN.password}`,
          rows: [{ note: LOGIN.password, count: 2 }],
          images: [{ data: bytes, mediaType: "image/png" }],
          ok: true,
        },
        SECRETS,
        ["images"],
      ),
    ).toEqual({
      message: `password=${REDACTED}`,
      rows: [{ note: REDACTED, count: 2 }],
      images: [{ data: bytes, mediaType: "image/png" }],
      ok: true,
    });
  });
});

describe("the tools a model works with", () => {
  it("show a model that prints the account file only the redacted text", async () => {
    const sandbox = stubSandbox();

    sandbox.files.set(ACCOUNT_FILE, JSON.stringify(LOGIN));

    sandbox.on(/^cat /, () => ({
      output: String(sandbox.files.get(ACCOUNT_FILE)),
    }));

    const message = await messageOf(toolsIn(sandbox), "bash", {
      command: `cat ${ACCOUNT_FILE}`,
      timeoutSeconds: null,
    });

    expect(message).toContain(LOGIN.username);
    expect(message).toContain(`"password":"${REDACTED}"`);
    expect(message).not.toContain("correct horse");
  });

  it("show a model that views the account file only the redacted text", async () => {
    const sandbox = stubSandbox();

    sandbox.files.set(ACCOUNT_FILE, JSON.stringify(LOGIN, null, 2));

    const message = await messageOf(toolsIn(sandbox), "view", {
      path: ACCOUNT_FILE,
    });

    expect(message).toContain(LOGIN.username);
    expect(message).toContain(REDACTED);
    expect(message).not.toContain("correct horse");
  });

  it("redact what a loop's own closing tool answers as well", async () => {
    const finish = tool({
      description: "Hands the work in",
      inputSchema: z.object({}),
      execute: async () => `F-001's script printed ${LOGIN.password}`,
    });

    const tools = toolsIn(stubSandbox(), { finish });

    expect(Object.keys(tools).toSorted()).toEqual([
      "bash",
      "edit",
      "finish",
      "readSkill",
      "view",
      "write",
    ]);

    expect(await run(tools, "finish", {})).toBe(
      `F-001's script printed ${REDACTED}`,
    );
  });

  it("redact a secret however deep a loop's own tool's result holds it, and leave its shape and its bytes alone", async () => {
    const bytes = new Uint8Array([1, 2, 3]);

    const report = tool({
      description: "Reports what a script found",
      inputSchema: z.object({}),
      execute: async () => ({
        message: `password=${LOGIN.password}`,
        rows: [{ note: LOGIN.password, count: 2 }],
        images: [{ data: bytes, mediaType: "image/png" }],
        ok: true,
      }),
    });

    expect(await run(toolsIn(stubSandbox(), { report }), "report", {})).toEqual(
      {
        message: `password=${REDACTED}`,
        rows: [{ note: REDACTED, count: 2 }],
        images: [{ data: bytes, mediaType: "image/png" }],
        ok: true,
      },
    );
  });

  it("keep each tool's description, schema and way of showing its result", () => {
    const plain = tool({
      description: "Says hello",
      inputSchema: z.object({ name: z.string() }),
      execute: async ({ name }) => `hello ${name}`,
      toModelOutput: ({ output }) => ({ type: "text", value: output }),
    });

    const { hello } = toolsIn(stubSandbox(), { hello: plain });

    expect(hello?.description).toBe(plain.description);
    expect(hello?.inputSchema).toBe(plain.inputSchema);
    expect(hello?.toModelOutput).toBe(plain.toModelOutput);
  });
});

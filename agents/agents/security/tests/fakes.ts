import { DEFAULT_MODEL, type ModelFactory } from "@agentjam/lib-models";
import {
  constructFakeStep,
  MemoryOAuthRelay,
  stubSandbox,
} from "@agentjam/lib-testing";
import {
  create,
  type Artifact,
  type Attachment,
  type IncomingTask,
  type LabeledContent,
} from "@agentjam/sdk";
import type { LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { vi } from "vitest";
import { AGENT_NAME } from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import {
  FINDINGS_FILE_NAME,
  REPORT_FILE_NAME,
  SARIF_FILE_NAME,
} from "../src/blackbox/constants.js";
import type { LoginRequirement } from "../src/blackbox/types.js";
import type { FixAssessment } from "../src/fixes/types.js";
import { GATE_FILE } from "../src/gate/constants.js";
import type { GateReading } from "../src/gate/types.js";
import {
  BUNDLE_FILE_NAME,
  RETEST_FILE_NAME,
} from "../src/retests/constants.js";
import type { GatheredBundle, RetestOutcome } from "../src/retests/types.js";
import { SandboxCommands } from "../src/sandbox/commands.js";
import {
  AUDIT_FILE,
  LOCKDOWN_STEPS,
  PREFLIGHT_CHECKS,
  PROJECT_DIR,
} from "../src/sandbox/constants.js";
import { ScopeCommands } from "../src/scope/commands.js";
import { gateReading, passingReview } from "./readings.js";

export const REPORT = "## Summary\n\nNo findings";

export const REPORT_WITH_FINDINGS =
  "## Findings\n\n### Reflected XSS in coupon field (high)\n\nThe coupon code is echoed unescaped.";

const NOT_FIXABLE: FixAssessment = {
  fixable: false,
  reason: "The report has no findings.",
};

interface MockModelOptions {
  assessFix?: () => FixAssessment;
  /** What the director does at each of its steps, which is to call finish at once unless given. */
  steps?: LanguageModelV4GenerateResult[];
  /** What the reviewer says of the findings it is shown, which is to pass each unless given. */
  review?: typeof passingReview;
}

const USAGE = {
  inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 100, text: 100, reasoning: 0 },
};

const FINISH_REASON = { unified: "stop", raw: undefined } as const;

export const textStep = (text: string): LanguageModelV4GenerateResult => ({
  content: [{ type: "text", text }],
  finishReason: FINISH_REASON,
  usage: USAGE,
  warnings: [],
});

export const toolCallStep = (
  toolName: string,
  input: object = {},
): LanguageModelV4GenerateResult => ({
  content: [
    {
      type: "tool-call",
      toolCallId: `${toolName}-call`,
      toolName,
      input: JSON.stringify(input),
    },
  ],
  finishReason: { unified: "tool-calls", raw: undefined },
  usage: USAGE,
  warnings: [],
});

export const bashStep = (command: string) =>
  toolCallStep("bash", { command, timeoutSeconds: null });

const SCREENER_QUESTION = /requiresLogin|fixable/;

/**
 * Builds the one model a task runs on, which answers each call as the role the call asks it to
 * play, and records the call under that role: the screener when it is asked whether a test needs
 * a login or a report is fixable, the director when it is given tools, and the reviewer otherwise.
 *
 * @param assessLogin What the screener says of whether a proposed test needs a login.
 * @param options What the screener says of a report's fixability, the director's steps, and the reviewer's verdicts.
 * @return The model, the mock of each role, a model factory that always builds the model, and the
 * models that factory was asked for, in order.
 */
export const createMockModels = (
  assessLogin: () => LoginRequirement,
  {
    assessFix = () => NOT_FIXABLE,
    steps = [toolCallStep("finish")],
    review = passingReview,
  }: MockModelOptions = {},
) => {
  const screener = new MockLanguageModelV4({
    modelId: "gpt-6-luna",
    doGenerate: async ({ responseFormat }) =>
      textStep(
        JSON.stringify(
          JSON.stringify(responseFormat).includes("fixable")
            ? assessFix()
            : assessLogin(),
        ),
      ),
  });

  const director = new MockLanguageModelV4({
    modelId: "gpt-6.2-sol",
    doGenerate: steps,
  });

  const reviewer = new MockLanguageModelV4({
    modelId: "gpt-6.2-sol",
    doGenerate: async ({ prompt }) =>
      textStep(JSON.stringify(review(JSON.stringify(prompt)))),
  });

  const model = new MockLanguageModelV4({
    modelId: DEFAULT_MODEL,
    doGenerate: async (call) => {
      if (call.tools?.length) {
        return director.doGenerate(call);
      }

      return SCREENER_QUESTION.test(JSON.stringify(call.responseFormat))
        ? screener.doGenerate(call)
        : reviewer.doGenerate(call);
    },
  });

  const chosen: string[] = [];

  const modelFor: ModelFactory = (choice) => {
    chosen.push(choice);

    return model;
  };

  return { screener, director, reviewer, model, modelFor, chosen };
};

export type MockModels = ReturnType<typeof createMockModels>;

export const promptOf = (model: MockLanguageModelV4, call = 0) =>
  JSON.stringify(model.doGenerateCalls[call]?.prompt);

export const reportText = ([report]: Artifact[]) => {
  if (report?.type !== "text") {
    throw new Error("Expected a text report");
  }

  return report.text;
};

export const artifactText = (artifacts: Artifact[], name: string) => {
  const found = artifacts.find(
    (artifact) => artifact.type === "text" && artifact.name === name,
  );

  if (found?.type !== "text") {
    throw new Error(`Expected a text artifact named ${name}`);
  }

  return found.text;
};

export const GITHUB_REPOSITORY = {
  id: 42,
  full_name: "acme/shop",
  default_branch: "main",
};

export const pullRequest = (number: number, mergedAt: Date | null) => ({
  number,
  title: `Pull request ${number}`,
  body: `Changes for pull request ${number}`,
  html_url: `https://github.com/acme/shop/pull/${number}`,
  draft: false,
  created_at: "2026-10-01T12:00:00Z",
  merged_at: mergedAt?.toISOString() ?? null,
  merge_commit_sha: mergedAt === null ? null : `sha-${number}`,
  changed_files: 1,
  head: {
    ref: `feature-${number}`,
    sha: `head-${number}`,
    repo: { id: GITHUB_REPOSITORY.id },
  },
  base: { ref: "main" },
  user: { login: "octocat" },
});

export const stubGitHub = (responses: Record<string, unknown>) => {
  const requested: URL[] = [];

  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const body = responses[url.pathname];

    requested.push(url);

    if (body === undefined) {
      return new Response("Not Found", { status: 404 });
    }

    return body instanceof Uint8Array
      ? new Response(new Blob([Uint8Array.from(body)]))
      : Response.json(body);
  });

  return requested;
};

export const enforcementOutput = (names: string[], failed?: string) =>
  `starting\n${JSON.stringify({
    steps: names.map((name) => ({
      name,
      ok: name !== failed,
      detail: name === failed ? `${name} is still open` : `${name} held`,
    })),
  })}\n`;

export const stubEnclosure = () => {
  // WARNING: the test file must restore mocks between tests, with `restoreMocks` in its Vitest config.
  const sandbox = stubSandbox();
  const rootCommands: string[] = [];
  const rootFiles = new Map<string, string>();
  const lockdown = { exitCode: 0, output: enforcementOutput(LOCKDOWN_STEPS) };

  vi.spyOn(SandboxCommands, "asRoot").mockImplementation(
    async (_sandbox, script) => {
      rootCommands.push(script);

      return { ...lockdown };
    },
  );

  vi.spyOn(SandboxCommands, "writeAsRoot").mockImplementation(
    async (_sandbox, path, data) => {
      rootFiles.set(path, data);
    },
  );

  sandbox.on(/preflight\.py/, () => ({
    output: enforcementOutput(PREFLIGHT_CHECKS),
  }));

  return { ...sandbox, rootCommands, rootFiles, lockdown };
};

interface AssessmentOptions {
  report?: string;
  /** What each `sec gate` reads in turn, the last of them from then on. */
  readings?: GateReading[];
  /** The files `sec report` writes and the audit trail the proxy wrote, by name. */
  files?: Record<string, string>;
  /** What `sec bundle` gathers for a later retest. */
  bundle?: GatheredBundle;
  /** What `sec retest` writes once it ran a bundle's scripts again. */
  retest?: RetestOutcome;
}

export const BUNDLE: GatheredBundle = {
  version: 1,
  origin: "https://shop.example.com",
  findings: [
    {
      id: "F-001",
      title: "The coupon field reflects its value unescaped",
      category: "INJT",
      severity: "high",
      url: "https://shop.example.com/cart",
      summary: "The coupon code is echoed into the page without escaping.",
      fix: "Escape the coupon code where the page shows it.",
      repro: "repro/F-001.py",
      script: "import assess, sys\nsys.exit(0)\n",
    },
  ],
  map: { pages: ["https://shop.example.com/"] },
};

export const RETEST: RetestOutcome = {
  origin: "https://shop.example.com",
  retestedAt: "2026-11-26T10:00:00+00:00",
  results: [
    {
      id: "F-001",
      title: "The coupon field reflects its value unescaped",
      category: "INJT",
      severity: "high",
      url: "https://shop.example.com/cart",
      fix: "Escape the coupon code where the page shows it.",
      reproduced: false,
      exitCode: 1,
      output: "The coupon code is escaped now.",
      seconds: 1.2,
    },
  ],
};

export const PINNED_ADDRESS = "203.0.113.20";

/**
 * Replaces the sandbox with a fake a whole test runs in: its lockdown and preflight hold, `sec gate`
 * writes the readings given, and `sec report` writes the report and the files beside it.
 *
 * Precondition: the test file restores mocks between tests, with `restoreMocks` in its Vitest config.
 *
 * @param options The report `sec report` writes, and what each `sec gate` reads.
 * @return The fake sandbox, as `stubEnclosure` returns it.
 */
export const stubAssessment = ({
  report = REPORT,
  readings = [gateReading()],
  files = {},
  bundle = BUNDLE,
  retest = RETEST,
}: AssessmentOptions = {}) => {
  const enclosure = stubEnclosure();
  const queue = [...readings];

  vi.spyOn(ScopeCommands, "resolve").mockResolvedValue([PINNED_ADDRESS]);

  const written: Record<string, string> = {
    [REPORT_FILE_NAME]: report,
    [SARIF_FILE_NAME]: '{"version":"2.1.0","runs":[]}',
    [FINDINGS_FILE_NAME]: '{"findings":[]}',
    ...files,
  };

  enclosure.files.set(
    AUDIT_FILE,
    files["traffic.jsonl"] ??
      '{"n":1,"method":"GET","url":"https://shop.example.com/","decision":"forwarded"}\n',
  );

  enclosure.on(/^sec gate/, () => {
    const reading = queue.length > 1 ? queue.shift() : queue[0];

    enclosure.files.set(GATE_FILE, JSON.stringify(reading));

    return { output: "Ran the scripts again." };
  });

  enclosure.on(/^sec report/, () => {
    Object.entries(written).forEach(([name, text]) =>
      enclosure.files.set(`${PROJECT_DIR}/${name}`, text),
    );

    return { output: "Wrote security-report.md" };
  });

  enclosure.on(/^sec bundle/, () => {
    enclosure.files.set(
      `${PROJECT_DIR}/${BUNDLE_FILE_NAME}`,
      JSON.stringify(bundle),
    );

    return { output: "Kept the findings." };
  });

  enclosure.on(/^sec retest/, () => {
    enclosure.files.set(
      `${PROJECT_DIR}/${RETEST_FILE_NAME}`,
      JSON.stringify(retest),
    );

    return { output: "Ran the scripts again." };
  });

  return enclosure;
};

export const attachedFile = (text: string, name: string) =>
  ({
    id: name,
    type: "file",
    name,
    stream: () => new Blob([text]).stream(),
  }) as Attachment;

export const fakeTask = <Input = unknown>(
  text = "Test my shop",
  input?: Input,
) => {
  const delivered: { name: string; text: string }[] = [];

  const task = {
    id: "task-1",
    from: "alice",
    principal: "owner@example.com",
    text,
    input,
    attachments: [],
    previous: undefined,
    chain: { root: "task-1" },
    signal: new AbortController().signal,
    update: vi.fn(),
    step: constructFakeStep([]),
    incrementCost: vi.fn(),
    deliver: vi.fn(async ({ content, options }: LabeledContent) => {
      if (content instanceof File) {
        delivered.push({ name: content.name, text: await content.text() });

        return;
      }

      if (typeof content !== "string") {
        throw new Error("The fake task records only text and file artifacts");
      }

      delivered.push({ name: options.name ?? "", text: content });
    }),
  } as unknown as IncomingTask<Input>;

  return { task, delivered };
};

export const connectSecurity = async (modelFor: ModelFactory) => {
  const network = new MemoryOAuthRelay();

  const handle = await create({
    name: AGENT_NAME,
    network,
    ...AgentServices.profile(),
  });

  const security = await handle.connect(AgentServices.connection(modelFor));
  const requester = await (await create({ name: "alice", network })).connect();

  return {
    requester,
    close: () => Promise.all([requester.close(), security.close()]),
  };
};

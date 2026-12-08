import { computeUsageCostCents } from "@agentjam/lib-costs";
import type { Skill } from "@agentjam/lib-harness";
import { stubSandbox } from "@agentjam/lib-testing";
import type {
  LanguageModelV4GenerateResult,
  LanguageModelV4Prompt,
  LanguageModelV4Usage,
} from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { PREVIOUS_BRIEF_FILE } from "../src/digests/constants.js";
import { PROJECT_DIR } from "../src/sandbox/constants.js";
import type { Crew, FakeResearch, ScriptedModel } from "./types.js";

export const USAGE: LanguageModelV4Usage = {
  inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 100, text: 100, reasoning: 0 },
};

export const stepCents = (model: string) =>
  computeUsageCostCents(model, {
    inputTokens: USAGE.inputTokens.total,
    inputTokenDetails: {
      noCacheTokens: USAGE.inputTokens.noCache,
      cacheReadTokens: USAGE.inputTokens.cacheRead,
      cacheWriteTokens: USAGE.inputTokens.cacheWrite,
    },
    outputTokens: USAGE.outputTokens.total,
    outputTokenDetails: {
      textTokens: USAGE.outputTokens.text,
      reasoningTokens: USAGE.outputTokens.reasoning,
    },
    totalTokens: undefined,
  });

export const SKILLS: Skill[] = [
  {
    name: "research-workflow",
    description: "How a research task runs from brief to report",
    body: "# Research workflow\n\nPlan, read, write.",
    files: [],
  },
];

export const textStep = (
  text: string,
  usage = USAGE,
): LanguageModelV4GenerateResult => ({
  content: [{ type: "text", text }],
  finishReason: { unified: "stop", raw: undefined },
  usage,
  warnings: [],
});

export const toolStep = (
  toolName: string,
  input: object,
  usage = USAGE,
): LanguageModelV4GenerateResult => ({
  content: [
    {
      type: "tool-call",
      toolCallId: `call-${toolName}-${Math.random().toString(36).slice(2, 8)}`,
      toolName,
      input: JSON.stringify(input),
    },
  ],
  finishReason: { unified: "tool-calls", raw: undefined },
  usage,
  warnings: [],
});

export const jsonStep = (value: object) => textStep(JSON.stringify(value));

export const planStep = (...questions: string[]) => jsonStep({ questions });

export const writeStep = (path: string, content: string) =>
  toolStep("write", { path, content });

export const bashStep = (command: string) =>
  toolStep("bash", { command, timeoutSeconds: null });

export const researchStep = (...orders: { id: string; rows: string[] }[]) =>
  toolStep("research", {
    orders: orders.map((order) => ({
      ...order,
      brief: `Find out what ${order.rows.join(" and ")} ask`,
    })),
  });

export const finishStep = (
  input: {
    files?: string[];
    unmet?: { id: string; reason: string }[];
    offer?: object;
  } = {},
) => toolStep("finish", { files: [], unmet: [], offer: null, ...input });

export const reviewStep =
  (
    failing: Record<string, string> = {},
    remarks: { where: string; issue: string; broken: boolean }[] = [],
  ) =>
  (ids: string[]) =>
    jsonStep({
      rows: ids.map((id) => ({
        id,
        seen: `The report covers ${id}.`,
        pass: failing[id] === undefined,
        note: failing[id] ?? "",
      })),
      remarks,
    });

export const scriptedModel = (): ScriptedModel => {
  const steps: LanguageModelV4GenerateResult[] = [];

  return {
    model: new MockLanguageModelV4({
      doGenerate: async () =>
        steps.shift() ?? textStep("There is nothing more to do."),
    }),
    steps,
  };
};

const promptText = (prompt: unknown) => JSON.stringify(prompt);

const RESEARCHER_INSTRUCTIONS = "You are a researcher on a team";

const REVIEWER_INSTRUCTIONS = "You did not write the report";

const CLASSIFIER_INSTRUCTIONS = "You sort a research request";

const instructionsOf = (prompt: LanguageModelV4Prompt) =>
  prompt
    .flatMap((message) => (message.role === "system" ? [message.content] : []))
    .join("\n");

export const crewModel = (
  { director, researcher, reviewer, classifier }: Crew,
  modelId: string,
) =>
  new MockLanguageModelV4({
    modelId,
    doGenerate: (options) => {
      const instructions = instructionsOf(options.prompt);

      if (instructions.includes(RESEARCHER_INSTRUCTIONS))
        return researcher.doGenerate(options);

      if (instructions.includes(CLASSIFIER_INSTRUCTIONS))
        return classifier.doGenerate(options);

      return (
        instructions.includes(REVIEWER_INSTRUCTIONS) ? reviewer : director
      ).doGenerate(options);
    },
  });

export const researcherModel = (
  scripts: Record<string, LanguageModelV4GenerateResult[]>,
) => {
  const defaults = new Map<string, LanguageModelV4GenerateResult[]>();

  return new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      const id =
        /You are researcher ([a-z0-9-]+)/.exec(promptText(prompt))?.[1] ?? "";

      if (!defaults.has(id)) {
        defaults.set(id, [
          writeStep(
            `notes/${id}/notes.md`,
            `## Notes of ${id}\n\nA finding.[^q1]\n`,
          ),
          toolStep("submitNotes", { summary: `${id} found it` }),
        ]);
      }

      return (
        (scripts[id] ?? defaults.get(id))?.shift() ??
        textStep("There is nothing more to do.")
      );
    },
  });
};

export const classifierModel = (kinds: string[]) =>
  new MockLanguageModelV4({
    doGenerate: async () => jsonStep({ kind: kinds.shift() ?? "research" }),
  });

export const reviewerModel = (reviews: ReturnType<typeof reviewStep>[]) =>
  new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      const ids = [
        ...new Set(
          [...promptText(prompt).matchAll(/- (r\d+): /g)].map(([, id]) => id!),
        ),
      ];

      return (reviews.shift() ?? reviewStep())(ids);
    },
  });

export const promptOf = (model: MockLanguageModelV4, call: number) =>
  promptText(model.doGenerateCalls.at(call)?.prompt);

export const quoted = (command: string) =>
  [...command.matchAll(/'([^']+)'/g)].map(([, value]) => value!);

const projectPath = (file: string) => `${PROJECT_DIR}/${file}`;

/**
 * Replaces the sandbox with files in memory and answers `res` the way the real command line does,
 * as far as the research's own code depends on it.
 *
 * Precondition: the test file restores mocks between tests.
 *
 * @return The fake sandbox, with what a test sets `res` to find.
 */
export const researchSandbox = (): FakeResearch => {
  const sandbox = stubSandbox();

  const fake: FakeResearch = {
    sandbox,
    citeProblems: new Map(),
    packed: undefined,
    packs: true,
    staleExports: [],
    file: (file) => {
      const stored = sandbox.files.get(projectPath(file));

      return typeof stored === "string" ? stored : undefined;
    },
    write: (file, text) => {
      sandbox.files.set(projectPath(file), text);
    },
  };

  sandbox.on(/^res cite check /, (command) => {
    const [file = ""] = quoted(command);
    const problems = fake.citeProblems.get(file)?.shift() ?? [];

    return problems.length === 0
      ? {
          output: `Citations hold in ${file}: 1 citation of 1 quote from 1 source.`,
        }
      : {
          exitCode: 1,
          output: [
            `${problems.length} citation problems in ${file}:`,
            ...problems.map((problem) => `- ${problem}`),
          ].join("\n"),
        };
  });

  sandbox.on(/^res cite render /, (command) => {
    const [file = "", output = ""] = quoted(command);
    const text = fake.file(file);

    if (text === undefined)
      return { exitCode: 1, output: `${file} doesn't exist yet` };

    fake.write(
      output,
      `${text.trimEnd()}\n\n## Sources\n\n- [A source](https://example.com/a), read 2026-11-26\n`,
    );
  });

  sandbox.on(/^res unpack /, () => {
    if (fake.packed === undefined)
      return {
        exitCode: 1,
        output: "research-project.zip isn't a project packed by `res pack`",
      };

    Object.entries(fake.packed).forEach(([file, text]) =>
      fake.write(file, text),
    );
  });

  sandbox.on(/^mv -f report\.md /, () => {
    const report = fake.file("report.md");

    if (report === undefined)
      return {
        exitCode: 1,
        output: "mv: cannot stat 'report.md': No such file or directory",
      };

    fake.write(PREVIOUS_BRIEF_FILE, report);
    sandbox.files.delete(projectPath("report.md"));
  });

  sandbox.on(/^res status/, () => ({
    output:
      "Sources: 3 saved. Notes: 1 researcher. Report: report.md, 120 words.",
  }));

  sandbox.on(/^res pack/, () => {
    if (!fake.packs)
      return { exitCode: 1, output: "There is nothing to pack yet" };

    fake.write("out/research-project.zip", "packed project");
  });

  sandbox.on(/^test ! /, () => ({
    exitCode: fake.staleExports.shift() ? 1 : 0,
  }));

  return fake;
};

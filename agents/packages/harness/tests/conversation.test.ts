import { registerTelemetry, type ModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import { followUpSession } from "../src/conversation/utils.js";
import { CrewServices } from "../src/crew/services.js";
import { DraftServices } from "../src/draft/services.js";
import { ReviewServices } from "../src/review/services.js";
import { reviewSchema } from "../src/review/types.js";
import { clockAt, fakeTask, scriptedModel, textStep } from "./fakes.js";

const traced: (string | undefined)[] = [];

registerTelemetry({
  onStepStart: (event) => {
    traced.push(event.functionId);
  },
});

const earlier: ModelMessage[] = [
  { role: "user", content: "Find three leads" },
  {
    role: "assistant",
    content: [{ type: "text", text: "Found them" }],
    providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
  },
];

describe("followUpSession", () => {
  it("puts the new request after the earlier conversation, with a note on what it picks up", () => {
    const session = followUpSession(
      { messages: earlier, resumed: false },
      "Find three more",
      { filesKept: true },
    );

    const prompt = session.at(-1);

    expect(session).toHaveLength(3);
    expect(session[1]?.providerOptions).toEqual({});
    expect(prompt?.role).toBe("user");
    expect(prompt?.content).toContain("earlier task this one follows up on");

    expect(prompt?.content).toContain(
      "files it wrote are still in your workspace",
    );

    expect(prompt?.content).toContain("Find three more");
  });

  it("tells a resumed attempt in a new sandbox to carry on and remake its files", () => {
    const [, , prompt] = followUpSession(
      { messages: earlier, resumed: true },
      [{ type: "text", text: "Find three leads" }],
      { filesKept: false },
    );

    expect(JSON.stringify(prompt)).toContain("Carry on from where it stops");
    expect(JSON.stringify(prompt)).toContain("None of the files it wrote");
  });

  it("drops a tool call no tool answered", () => {
    const session = followUpSession(
      {
        messages: [
          ...earlier,
          {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                toolCallId: "call",
                toolName: "bash",
                input: {},
              },
            ],
          },
        ],
        resumed: true,
      },
      "Go on",
      { filesKept: true },
    );

    expect(session.map(({ role }) => role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
  });
});

describe("loop names", () => {
  it("traces each loop's model calls under its name", async () => {
    const context = {
      signal: new AbortController().signal,
      clock: clockAt(),
      ...fakeTask(),
    };

    await CrewServices.work({
      ...context,
      model: scriptedModel([textStep("done")]),
      instructions: "Work.",
      prompt: "Go",
      tools: {},
      steps: { used: 0, max: 1 },
      done: () => true,
    });

    await CrewServices.direct({
      ...context,
      name: "studio",
      model: scriptedModel([textStep("done")]),
      instructions: "Direct.",
      session: {
        messages: [{ role: "user", content: "Go" }],
        steps: { used: 0, max: 1 },
        nudges: 0,
      },
      tools: {},
      nudge: "Finish.",
      maxNudges: 0,
      done: () => false,
      save: async () => {},
    });

    await ReviewServices.review({
      ...context,
      model: scriptedModel([
        textStep(
          JSON.stringify({
            rows: [{ id: "r1", seen: "It works.", pass: true, note: "" }],
            remarks: [],
          }),
        ),
      ]),
      output: "json",
      instructions: "Review.",
      evidence: "r1: it works",
      rows: [{ id: "r1" }],
      maxDrafts: 1,
    });

    await DraftServices.object({
      ...context,
      model: scriptedModel([
        textStep(JSON.stringify({ rows: [], remarks: [] })),
      ]),
      output: "json",
      schema: reviewSchema,
      noun: "review",
      instructions: "Draft.",
      prompt: "Go",
      maxDrafts: 1,
      problems: () => [],
    });

    expect(traced).toEqual(["worker", "studio", "review", "draft"]);
  });
});

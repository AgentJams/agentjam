import { tool, type ModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { Clock } from "../src/clock/types.js";
import { clockNote, timeIsUp } from "../src/clock/utils.js";
import {
  IMAGE_PRUNE_BATCH,
  KEPT_IMAGES,
  PRUNED_IMAGE_NOTE,
} from "../src/conversation/constants.js";
import {
  cachedInstructions,
  pruneImages,
  withCacheBreakpoint,
  withoutImages,
} from "../src/conversation/utils.js";
import type { Skill } from "../src/skill/types.js";
import type { ToolboxContext, ToolOutput } from "../src/toolbox/types.js";
import {
  clockAt,
  FAKE_JPEG,
  fakeSandbox,
  LAYOUT,
  projectPath,
} from "./fakes.js";
import type { FakeSandbox } from "./types.js";

const toolOptions = { toolCallId: "call", messages: [], context: {} };

const SKILLS: Skill[] = [
  {
    name: "motion",
    description: "How things move",
    body: "# Motion\n\nEase out.",
    files: [
      {
        path: "references/easing.md",
        text: "# Easing\n\nexpo.out for entrances.",
      },
    ],
  },
];

const context = (
  sandbox: FakeSandbox,
  overrides: Partial<ToolboxContext> = {},
): ToolboxContext => ({
  workspace: sandbox.workspace,
  signal: new AbortController().signal,
  clock: clockAt(),
  steps: { used: 3, max: 40 },
  skills: SKILLS,
  read: [],
  scope: undefined,
  closingTool: "finish",
  ...overrides,
});

const run = async (loopTool: { execute?: unknown }, input: unknown) =>
  await (
    loopTool.execute as (
      input: unknown,
      options: typeof toolOptions,
    ) => Promise<ToolOutput>
  )(input, toolOptions);

const hidePassword = (text: string) => text.replaceAll("hunter2", "[hidden]");

const pauseClock = (clock: Clock, pausedMs: number): Clock => ({
  ...clock,
  pausedMs,
});

const imageMessage = (count: number): ModelMessage => ({
  role: "tool",
  content: [
    {
      type: "tool-result",
      toolCallId: "call",
      toolName: "bash",
      output: {
        type: "content",
        value: [
          { type: "text", text: "charts" },
          ...Array.from({ length: count }, () => ({
            type: "file" as const,
            data: { type: "data" as const, data: FAKE_JPEG },
            mediaType: "image/jpeg",
          })),
        ],
      },
    },
  ],
});

const shownImages = (messages: ModelMessage[]) =>
  messages.flatMap((message) =>
    message.role === "tool"
      ? message.content.flatMap((part) =>
          part.type === "tool-result" && part.output.type === "content"
            ? part.output.value.map(({ type }) => type === "file")
            : [],
        )
      : [],
  );

describe("toolbox tools", () => {
  it("runs a command in the project, shows the images it made, and ends with the clock", async () => {
    const sandbox = fakeSandbox();

    sandbox.files.set(projectPath("charts/revenue.jpg"), FAKE_JPEG);

    sandbox.on(/plot/, () => ({
      output: "Plotted 4 series\nview: charts/revenue.jpg",
    }));

    const { message, images } = await run(
      sandbox.toolbox.tools(context(sandbox)).bash,
      { command: "plot revenue", timeoutSeconds: null },
    );

    expect(sandbox.commands).toEqual(["plot revenue"]);
    expect(message).toContain("Plotted 4 series");

    expect(message).toMatch(
      /\[0:00 used, target 20:00, ceiling 30:00; step 3 of 40\]$/,
    );

    expect(images).toEqual([{ data: FAKE_JPEG, mediaType: "image/jpeg" }]);
  });

  it("reports a failed command's exit code", async () => {
    const sandbox = fakeSandbox();

    sandbox.on(/check/, () => ({
      exitCode: 1,
      output: "error: 2 tests failed",
    }));

    const { message } = await run(
      sandbox.toolbox.tools(context(sandbox)).bash,
      { command: "check", timeoutSeconds: 30 },
    );

    expect(message).toContain("error: 2 tests failed\n[exit code 1]");
  });

  it("writes and edits files, holding a worker to its own directory", async () => {
    const sandbox = fakeSandbox();

    const tools = sandbox.toolbox.tools(
      context(sandbox, { scope: "parts/opener" }),
    );

    expect(
      (
        await run(tools.write, {
          path: "parts/opener/index.html",
          content: "<h1>Stuck</h1>\n<p>Stuck</p>",
        })
      ).message,
    ).toContain("Wrote parts/opener/index.html, 2 lines.");

    expect(
      (await run(tools.write, { path: "parts/other/index.html", content: "x" }))
        .message,
    ).toContain("outside parts/opener/");

    expect(
      (await run(tools.write, { path: "../../etc/passwd", content: "x" }))
        .message,
    ).toContain("Nothing was written");

    const edit = (oldText: string, newText: string, replaceAll = false) =>
      run(tools.edit, {
        path: "parts/opener/index.html",
        oldText,
        newText,
        replaceAll,
      });

    expect((await edit("Stuck", "Stone")).message).toContain("2 times");
    expect((await edit("Missing", "Stone")).message).toContain("isn't in");

    expect(
      (await edit("<h1>Stuck</h1>", "<h1>Stone $& Age</h1>")).message,
    ).toContain("replacing 1 place");

    expect(sandbox.files.get(projectPath("parts/opener/index.html"))).toBe(
      "<h1>Stone $& Age</h1>\n<p>Stuck</p>",
    );

    expect((await edit("St", "st", true)).message).toContain(
      "replacing 2 places",
    );
  });

  it("holds a model with no scope to the project", async () => {
    const sandbox = fakeSandbox();
    const tools = sandbox.toolbox.tools(context(sandbox));

    expect(
      (await run(tools.write, { path: "notes.md", content: "x" })).message,
    ).toContain("Wrote notes.md");

    expect(
      (
        await run(tools.write, {
          path: `${LAYOUT.skills}/motion/SKILL.md`,
          content: "x",
        })
      ).message,
    ).toContain(`outside the project and ${LAYOUT.outputs}/`);
  });

  it("lets a model with no scope write and edit its outputs, but not a worker", async () => {
    const sandbox = fakeSandbox();
    const tools = sandbox.toolbox.tools(context(sandbox));
    const chart = `${LAYOUT.outputs}/charts/q3.svg`;

    const written = await run(tools.write, { path: chart, content: "<svg/>" });

    const edited = await run(tools.edit, {
      path: chart,
      oldText: "<svg/>",
      newText: "<svg></svg>",
      replaceAll: false,
    });

    const worker = sandbox.toolbox.tools(
      context(sandbox, { scope: "parts/opener" }),
    );

    const refused = await run(worker.write, { path: chart, content: "x" });

    expect(written.message).toContain("Wrote ../outputs/charts/q3.svg");
    expect(edited.message).toContain("replacing 1 place");
    expect(sandbox.files.get(chart)).toBe("<svg></svg>");
    expect(refused.message).toContain("outside parts/opener/");
  });

  it("shows an image, reads a text file, and says when a file is missing", async () => {
    const sandbox = fakeSandbox();
    const tools = sandbox.toolbox.tools(context(sandbox));

    sandbox.files.set(projectPath("out/final.jpg"), FAKE_JPEG);
    sandbox.files.set(projectPath("plan.md"), "# Plan");

    expect(
      (await run(tools.view, { path: "out/final.jpg" })).images,
    ).toHaveLength(1);

    expect((await run(tools.view, { path: "plan.md" })).message).toContain(
      "# Plan",
    );

    expect((await run(tools.view, { path: "missing.md" })).message).toContain(
      "doesn't exist",
    );

    expect((await run(tools.view, { path: "missing.jpg" })).message).toContain(
      "Make it again with plot.",
    );

    expect((await run(tools.view, { path: "/etc/passwd" })).message).toContain(
      "outside the sandbox's workspace",
    );
  });

  it("reads a skill's guide and the files beside it, recording the skill as read", async () => {
    const sandbox = fakeSandbox();
    const read: string[] = [];
    const tools = sandbox.toolbox.tools(context(sandbox, { read }));

    const guide = await run(tools.readSkill, { name: "motion", file: null });

    expect(guide.message).toContain("# Motion");
    expect(guide.message).toContain(`${LAYOUT.skills}/motion/`);
    expect(guide.message).toContain("references/easing.md");

    expect(
      (
        await run(tools.readSkill, {
          name: "motion",
          file: "references/easing.md",
        })
      ).message,
    ).toContain("expo.out");

    expect(
      (
        await run(tools.readSkill, {
          name: "motion",
          file: "references/none.md",
        })
      ).message,
    ).toContain("has no file");

    expect(
      (await run(tools.readSkill, { name: "color", file: null })).message,
    ).toContain("No skill is named color");

    expect(read).toEqual(["motion"]);
  });

  it("refuses every tool once time is up, pointing at the closing tool", async () => {
    const sandbox = fakeSandbox();

    const late = context(sandbox, {
      clock: clockAt(31 * 60_000),
      closingTool: "submit",
    });

    const { message } = await run(sandbox.toolbox.tools(late).bash, {
      command: "status",
      timeoutSeconds: null,
    });

    expect(message).toContain("Time is up. Call submit now");
    expect(sandbox.commands).toEqual([]);
  });

  it("passes every result, the loop's own tools' included, through the context's filter, leaving images as they are", async () => {
    const sandbox = fakeSandbox();

    const finish = tool({
      description: "Hands the work in",
      inputSchema: z.object({}),
      execute: async () => ({
        summary: "Logged in with hunter2",
        rows: [{ note: "hunter2", count: 2 }],
        ok: true,
      }),
      toModelOutput: ({ output }) => ({ type: "json", value: output }),
    });

    sandbox.files.set(projectPath("login.jpg"), FAKE_JPEG);

    sandbox.on(/login/, () => ({
      output: "password: hunter2\nview: login.jpg",
    }));

    const tools = sandbox.toolbox.tools(
      context(sandbox, { filter: hidePassword }),
      {
        finish,
      },
    );

    const shown = await run(tools.bash, {
      command: "login",
      timeoutSeconds: null,
    });

    expect(shown.message).toContain("password: [hidden]");

    expect(shown.images).toEqual([
      { data: FAKE_JPEG, mediaType: "image/jpeg" },
    ]);

    expect(await run(tools.finish, {})).toEqual({
      summary: "Logged in with [hidden]",
      rows: [{ note: "[hidden]", count: 2 }],
      ok: true,
    });

    expect(tools.finish.description).toBe(finish.description);
    expect(tools.finish.inputSchema).toBe(finish.inputSchema);
    expect(tools.finish.toModelOutput).toBe(finish.toModelOutput);
  });

  it("hands the loop's own tools back as they are when the context has no filter", () => {
    const sandbox = fakeSandbox();

    const finish = tool({
      description: "Hands the work in",
      inputSchema: z.object({}),
      execute: async () => "Done.",
    });

    expect(sandbox.toolbox.tools(context(sandbox), { finish }).finish).toBe(
      finish,
    );
  });

  it("says in its tools what the agent says of its sandbox", () => {
    const sandbox = fakeSandbox();
    const tools = sandbox.toolbox.tools(context(sandbox));

    expect(tools.bash.description).toContain(
      "The sandbox is offline. Charts that plot makes",
    );

    expect(tools.view.description).toContain("such as a chart");
  });
});

describe("task clock", () => {
  it("says where the task stands against its target, its ceiling and its cost", () => {
    const steps = { used: 7, max: 40 };

    expect(clockNote(clockAt(6 * 60_000 + 12_000), steps)).toBe(
      "[6:12 used, target 20:00, ceiling 30:00; step 7 of 40]",
    );

    expect(clockNote(clockAt(22 * 60_000), steps)).toContain(
      "past the target, wrap up",
    );

    expect(clockNote(clockAt(30 * 60_000), steps)).toContain("time is up");
    expect(timeIsUp({ ...clockAt(), spentCents: 1000 })).toBe(true);
    expect(timeIsUp(clockAt(60_000))).toBe(false);
    expect(timeIsUp(pauseClock(clockAt(31 * 60_000), 5 * 60_000))).toBe(false);
  });
});

describe("conversation upkeep", () => {
  it("keeps every image until a batch more than it keeps has been shown", () => {
    const messages = Array.from(
      { length: KEPT_IMAGES + IMAGE_PRUNE_BATCH - 1 },
      () => imageMessage(1),
    );

    expect(pruneImages(messages)).toBe(messages);
  });

  it("drops the oldest images a batch at a time, so the conversation's start holds between batches", () => {
    const messages = Array.from(
      { length: KEPT_IMAGES + IMAGE_PRUNE_BATCH },
      () => imageMessage(1),
    );

    const pruned = pruneImages(messages);
    const next = pruneImages([...pruned, imageMessage(1)]);

    expect(shownImages(pruned).filter(Boolean)).toHaveLength(KEPT_IMAGES);

    expect(shownImages(pruned).slice(0, IMAGE_PRUNE_BATCH)).toEqual(
      Array(IMAGE_PRUNE_BATCH).fill(false),
    );

    expect(JSON.stringify(pruned)).toContain(PRUNED_IMAGE_NOTE);
    expect(next.slice(0, pruned.length)).toEqual(pruned);

    expect(
      pruneImages([...messages, imageMessage(1)]).slice(0, messages.length),
    ).toEqual(pruned);
  });

  it("drops images from inside one result that shows several", () => {
    const pruned = pruneImages([imageMessage(6), imageMessage(4)]);

    expect(shownImages(pruned).filter(Boolean)).toHaveLength(6);

    expect(shownImages([pruned[0]!])).toEqual([
      false,
      false,
      false,
      false,
      false,
      true,
      true,
    ]);
  });

  it("moves the cache mark to the conversation's last message", () => {
    const first = withCacheBreakpoint([{ role: "user", content: "Start" }]);
    const second = withCacheBreakpoint([...first, imageMessage(1)]);

    expect(first[0]!.providerOptions).toEqual({
      anthropic: { cacheControl: { type: "ephemeral" } },
    });

    expect(second[0]!.providerOptions).toEqual({});

    expect(second[1]!.providerOptions).toEqual({
      anthropic: { cacheControl: { type: "ephemeral" } },
    });

    expect(cachedInstructions("Direct").providerOptions).toEqual({
      anthropic: { cacheControl: { type: "ephemeral" } },
    });
  });

  it("takes every image out of a conversation to save it", () => {
    const saved = withoutImages(
      withCacheBreakpoint([
        { role: "user", content: "Start" },
        imageMessage(2),
      ]),
    );

    expect(shownImages(saved).filter(Boolean)).toEqual([]);
    expect(JSON.stringify(saved)).not.toContain("cacheControl");
  });
});

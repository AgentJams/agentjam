import { openRows, type Acceptance } from "@agentjam/lib-harness";
import {
  attachment,
  create,
  MemoryRelay,
  TaskCanceledError,
  type Agent,
} from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_NAME,
  IMPLEMENT_CHANGE_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { TaskCheckpointCommands } from "../src/checkpoints/commands.js";
import { GitHubServices } from "../src/github/services.js";
import { PULL_REQUEST_FILE_PATH } from "../src/pi/constants.js";
import { PiServices } from "../src/pi/services.js";
import { CodingSandbox } from "../src/sandbox/services.js";
import { LEDGER_FILE_PATH } from "../src/task/constants.js";
import {
  fakeSandbox,
  REPOSITORY,
  textArtifact,
  USER,
  type FakeSandbox,
} from "./fakes.js";

vi.mock("../src/connections/constants.js", () => ({
  githubOAuth: {
    provider: "github-app",
    scopes: [],
    authorize: async () => undefined,
    token: async () => "gh-test-token",
    release: async () => {},
    watch: () => () => {},
  },
}));

vi.mock("../src/checkpoints/commands.js");

vi.mock("../src/conversations/commands.js");

vi.mock("../src/credentials/commands.js");

vi.mock("../src/reviews/commands.js");

vi.mock("../src/sandbox/services.js", () => ({
  CodingSandbox: {
    supportsModel: vi.fn(),
    boot: vi.fn(),
    reconnect: vi.fn(),
    adopt: vi.fn(),
  },
}));

vi.mock("../src/snapshots/services.js", () => ({
  RepoSnapshotServices: {
    claim: async () => undefined,
    replace: async () => {},
  },
}));

const ROWS = [
  { id: "r1", text: "Coupon codes are trimmed before they are looked up" },
  { id: "r2", text: "An empty code is refused with a message" },
];

const REVIEW = {
  summary: "One row is unmet.",
  comments: [
    {
      path: "src/coupons.ts",
      line: 4,
      body: "An empty code still reaches the lookup.",
    },
  ],
};

let network: MemoryRelay;
let requester: Agent;
let coder: Agent;

const reviewed = (
  acceptance: Acceptance | undefined,
  review?: typeof REVIEW,
) => ({
  summary: "Reviewed.",
  failure: undefined,
  acceptance,
  review,
});

const sandboxWith = (rows: object[] | undefined) => {
  const sandbox = fakeSandbox(
    {
      [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" },
      ...(rows && { [LEDGER_FILE_PATH]: JSON.stringify({ rows }) }),
    },
    { commitCount: 1, summary: "Trimmed coupon codes." },
  );

  vi.mocked(CodingSandbox.boot).mockResolvedValue(
    sandbox as unknown as CodingSandbox,
  );

  return sandbox;
};

const implementChange = async (
  attachments: ReturnType<typeof attachment>[] = [],
) => {
  const task = await requester.propose(AGENT_NAME, "Trim coupon codes", {
    skill: IMPLEMENT_CHANGE_SKILL_NAME,
    subscribe: false,
    input: { repository: "acme/widgets" },
    attachments,
  });

  return task.result();
};

const ledgersWritten = (sandbox: FakeSandbox) =>
  sandbox.writeFiles.mock.calls
    .flatMap(([files]) => files)
    .filter(({ path }) => path === LEDGER_FILE_PATH)
    .map(({ data }) => JSON.parse(data as string).rows);

beforeEach(async () => {
  vi.resetAllMocks();
  vi.mocked(CodingSandbox.supportsModel).mockResolvedValue(true);
  vi.spyOn(GitHubServices, "waitForAccess").mockResolvedValue(REPOSITORY);
  vi.spyOn(GitHubServices, "getUser").mockResolvedValue(USER);

  vi.spyOn(GitHubServices, "createPullRequest").mockResolvedValue({
    number: 12,
    url: "https://github.com/acme/widgets/pull/12",
  });

  network = new MemoryRelay();

  const handle = await create({
    name: AGENT_NAME,
    network,
    ...AgentServices.profile(),
  });

  coder = await handle.connect({ skills: AgentServices.skills });
  requester = await (await create({ name: "alice", network })).connect();
});

afterEach(async () => {
  await requester.close();
  await coder.close();
});

describe("Implement Change's acceptance review", () => {
  it("pushes a change without rows unreviewed, as before", async () => {
    const sandbox = sandboxWith(undefined);
    const artifacts = await implementChange();

    expect(sandbox.review).not.toHaveBeenCalled();
    expect(sandbox.push).toHaveBeenCalledTimes(1);

    expect(artifacts.map(({ name }) => name ?? "").toSorted()).toEqual([
      "pull-request.json",
      "pull-request.md",
    ]);

    expect(textArtifact(artifacts, "pull-request.md")).not.toContain(
      "## Acceptance",
    );
  });

  it("has a blind reviewer judge the change against pi's rows before it pushes", async () => {
    const sandbox = sandboxWith(openRows(ROWS.map(({ text }) => text)));

    sandbox.review.mockResolvedValue(
      reviewed({
        rows: [
          {
            id: "r1",
            met: true,
            reason: "coupons.test.ts covers padded codes.",
          },
          {
            id: "r2",
            met: true,
            reason: "An empty code throws EmptyCodeError.",
          },
        ],
      }),
    );

    const artifacts = await implementChange();
    const report = textArtifact(artifacts, "pull-request.md");

    expect(sandbox.review).toHaveBeenCalledTimes(1);

    expect(sandbox.review.mock.calls[0]![0].prompt).toBe(
      PiServices.acceptancePrompt(),
    );

    expect(sandbox.code).toHaveBeenCalledTimes(1);

    expect(sandbox.review.mock.invocationCallOrder[0]).toBeLessThan(
      sandbox.push.mock.invocationCallOrder[0]!,
    );

    expect(ledgersWritten(sandbox)[0]).toEqual(
      openRows(ROWS.map(({ text }) => text)),
    );

    expect(report).toContain(
      "## Acceptance\n\nA reviewer that hadn't seen the coding conversation judged the change against each acceptance row.\n\n" +
        `- **r1** (met): ${ROWS[0]!.text} Reviewer: coupons.test.ts covers padded codes.\n` +
        `- **r2** (met): ${ROWS[1]!.text} Reviewer: An empty code throws EmptyCodeError.`,
    );

    expect(JSON.parse(textArtifact(artifacts, "acceptance.json"))).toEqual({
      rows: [
        { id: "r1", met: true, reason: "coupons.test.ts covers padded codes." },
        { id: "r2", met: true, reason: "An empty code throws EmptyCodeError." },
      ],
    });
  });

  it("shows what the reviewer noted on the change even when every row is met", async () => {
    const sandbox = sandboxWith(openRows(ROWS.map(({ text }) => text)));

    sandbox.review.mockResolvedValue(
      reviewed(
        {
          rows: ROWS.map(({ id }) => ({ id, met: true, reason: "Tested." })),
        },
        REVIEW,
      ),
    );

    const report = textArtifact(await implementChange(), "pull-request.md");

    expect(sandbox.code).toHaveBeenCalledTimes(1);

    expect(report).toContain(
      "The reviewer also noted:\n\n- `src/coupons.ts:4`: An empty code still reaches the lookup.",
    );
  });

  it("gives pi one round to repair unmet rows, then has the change judged again", async () => {
    const sandbox = sandboxWith(openRows(ROWS.map(({ text }) => text)));

    sandbox.review
      .mockResolvedValueOnce(
        reviewed(
          {
            rows: [
              { id: "r1", met: true, reason: "Covered by a test." },
              {
                id: "r2",
                met: false,
                reason: "An empty code reaches the lookup.",
              },
            ],
          },
          REVIEW,
        ),
      )
      .mockResolvedValueOnce(
        reviewed({
          rows: [
            { id: "r1", met: true, reason: "Covered by a test." },
            { id: "r2", met: true, reason: "Now refused, with a test." },
          ],
        }),
      );

    sandbox.code
      .mockResolvedValueOnce({
        summary: "Trimmed coupon codes.",
        failure: undefined,
        commitCount: 1,
        question: undefined,
        gate: undefined,
      })
      .mockResolvedValueOnce({
        summary: "Refused empty codes.",
        failure: undefined,
        commitCount: 1,
        question: undefined,
        gate: undefined,
      });

    const artifacts = await implementChange();
    const report = textArtifact(artifacts, "pull-request.md");
    const repair = sandbox.code.mock.calls[1]![0].prompt;

    expect(sandbox.code).toHaveBeenCalledTimes(2);
    expect(repair).toContain("<Review of your change>");

    expect(repair).toContain(
      `r2: ${ROWS[1]!.text} Reviewer: An empty code reaches the lookup.`,
    );

    expect(repair).not.toContain(ROWS[0]!.text);

    expect(repair).toContain(
      "src/coupons.ts:4: An empty code still reaches the lookup.",
    );

    expect(sandbox.review).toHaveBeenCalledTimes(2);

    expect(ledgersWritten(sandbox)).toEqual([
      openRows(ROWS.map(({ text }) => text)),
      [
        { ...ROWS[0], verdict: "pass", note: "Covered by a test." },
        {
          ...ROWS[1],
          verdict: "fail",
          note: "An empty code reaches the lookup.",
        },
      ],
      openRows(ROWS.map(({ text }) => text)),
      [
        { ...ROWS[0], verdict: "pass", note: "Covered by a test." },
        { ...ROWS[1], verdict: "pass", note: "Now refused, with a test." },
      ],
    ]);

    expect(sandbox.push).toHaveBeenCalledTimes(1);

    expect(sandbox.review.mock.invocationCallOrder[1]).toBeLessThan(
      sandbox.push.mock.invocationCallOrder[0]!,
    );

    expect(report).toContain(
      "## Summary\n\nTrimmed coupon codes.\n\nRefused empty codes.",
    );

    expect(report).toContain(
      "judged the change against each acceptance row, again after one round of repairs.",
    );

    expect(report).toContain("- **r2** (met):");

    expect(
      JSON.parse(textArtifact(artifacts, "acceptance.json")).rows.map(
        ({ met }: { met: boolean }) => met,
      ),
    ).toEqual([true, true]);
  });

  it("pushes a change whose rows stay unmet after the repair, and says which", async () => {
    const sandbox = sandboxWith(openRows(ROWS.map(({ text }) => text)));

    const unmet = reviewed({
      rows: [
        { id: "r1", met: true, reason: "Covered by a test." },
        { id: "r2", met: false, reason: "An empty code reaches the lookup." },
      ],
    });

    sandbox.review.mockResolvedValue(unmet);

    const artifacts = await implementChange();

    expect(sandbox.code).toHaveBeenCalledTimes(2);
    expect(sandbox.review).toHaveBeenCalledTimes(2);
    expect(sandbox.push).toHaveBeenCalledTimes(1);

    expect(textArtifact(artifacts, "pull-request.md")).toContain(
      `- **r2** (not met): ${ROWS[1]!.text} Reviewer: An empty code reaches the lookup.`,
    );

    expect(
      JSON.parse(textArtifact(artifacts, "acceptance.json")).rows[1],
    ).toEqual({
      id: "r2",
      met: false,
      reason: "An empty code reaches the lookup.",
    });
  });

  it("keeps the first verdicts when the repair round committed nothing", async () => {
    const sandbox = sandboxWith(openRows(ROWS.map(({ text }) => text)));

    sandbox.review.mockResolvedValue(
      reviewed({
        rows: [{ id: "r1", met: false, reason: "No test covers it." }],
      }),
    );

    sandbox.code
      .mockResolvedValueOnce({
        summary: "Trimmed coupon codes.",
        failure: undefined,
        commitCount: 1,
        question: undefined,
        gate: undefined,
      })
      .mockResolvedValueOnce({
        summary: "The reviewer is wrong.",
        failure: undefined,
        commitCount: 0,
        question: undefined,
        gate: undefined,
      });

    const report = textArtifact(await implementChange(), "pull-request.md");

    expect(sandbox.review).toHaveBeenCalledTimes(1);
    expect(report).toContain("- **r1** (not met):");
    expect(report).toContain("- **r2** (not judged):");
    expect(report).toContain("The reviewer is wrong.");
  });

  it("pushes anyway when the reviewer leaves no verdicts, and says the rows weren't judged", async () => {
    const sandbox = sandboxWith(openRows(ROWS.map(({ text }) => text)));
    const artifacts = await implementChange();

    expect(sandbox.code).toHaveBeenCalledTimes(1);
    expect(sandbox.push).toHaveBeenCalledTimes(1);

    expect(textArtifact(artifacts, "pull-request.md")).toContain(
      "The review of the change against its acceptance rows left no verdicts, so the rows weren't judged.",
    );

    expect(JSON.parse(textArtifact(artifacts, "acceptance.json")).rows).toEqual(
      ROWS.map(({ id }) => ({ id, met: false, reason: "It was not judged." })),
    );
  });

  it("judges the requester's rows as they were handed over, whatever pi made of them", async () => {
    const sandbox = sandboxWith([
      {
        id: "r1",
        text: "Coupon codes are trimmed, mostly",
        verdict: "pass",
        note: "Trust me.",
      },
      {
        id: "r9",
        text: "The README mentions trimming",
        verdict: "pass",
        note: "Done.",
      },
      { id: "r9", text: "A repeated id" },
      { id: "r10", text: " " },
    ]);

    sandbox.review.mockResolvedValue(
      reviewed({
        rows: [{ id: "r1", met: true, reason: "Covered by a test." }],
      }),
    );

    await implementChange([
      attachment(JSON.stringify({ rows: ROWS }), { name: "ledger.json" }),
    ]);

    expect(ledgersWritten(sandbox).at(1)).toEqual([
      { ...ROWS[0], verdict: "open", note: null },
      { ...ROWS[1], verdict: "open", note: null },
      {
        id: "r9",
        text: "The README mentions trimming",
        verdict: "open",
        note: null,
      },
    ]);
  });

  it("reports what the last finish check still found when the work was delivered anyway", async () => {
    const sandbox = sandboxWith(undefined);

    sandbox.code.mockResolvedValue({
      summary: "Trimmed coupon codes.",
      failure: undefined,
      commitCount: 1,
      question: undefined,
      gate: {
        finished: true,
        forced: true,
        refusals: 2,
        overridden: ["`dev check` failed:\ntest in .: failed with exit code 1"],
      },
    });

    const report = textArtifact(await implementChange(), "pull-request.md");

    expect(report).toContain(
      "## Open problems at delivery\n\nThe change was delivered although its last finish check still found:\n\n" +
        "````text\n`dev check` failed:\ntest in .: failed with exit code 1\n````",
    );
  });

  it("records the verdicts with the push, so a resumed task reports them without reviewing again", async () => {
    const sandbox = sandboxWith(openRows(ROWS.map(({ text }) => text)));

    sandbox.review.mockResolvedValue(
      reviewed({
        rows: [{ id: "r1", met: true, reason: "Covered by a test." }],
      }),
    );

    await implementChange();

    expect(TaskCheckpointCommands.savePush).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        pushedSha: "abc123",
        notes: [
          expect.stringContaining("## Verification"),
          expect.stringContaining("## Acceptance"),
        ],
        acceptance: {
          rows: [
            { id: "r1", met: true, reason: "Covered by a test." },
            { id: "r2", met: false, reason: "It was not judged." },
          ],
        },
      }),
    );
  });

  it("doesn't push a change whose review was cut short by the task being canceled", async () => {
    const sandbox = sandboxWith(openRows(ROWS.map(({ text }) => text)));

    const task = await requester.propose(AGENT_NAME, "Trim coupon codes", {
      skill: IMPLEMENT_CHANGE_SKILL_NAME,
      subscribe: false,
      input: { repository: "acme/widgets" },
    });

    sandbox.review.mockImplementation(async () => {
      await task.cancel();

      await vi.waitFor(() =>
        expect(sandbox.review.mock.calls[0]![0].signal.aborted).toBe(true),
      );

      return reviewed(undefined);
    });

    await expect(task.result()).rejects.toThrow(TaskCanceledError);
    expect(sandbox.push).not.toHaveBeenCalled();
  });
});

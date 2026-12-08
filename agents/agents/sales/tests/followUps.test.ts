import {
  stubSandbox,
  useMemoryMongo,
  type FakeSandbox,
} from "@agentjam/lib-testing";
import type {
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
} from "@ai-sdk/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROSPECT_SKILL } from "../src/agent/constants.js";
import { database } from "../src/database/models.js";
import { SandboxServices } from "../src/sandbox/services.js";
import { earlierSelection } from "../src/selection/utils.js";
import { TraceCommands } from "../src/traces/commands.js";
import { linkedinHit, stubSearch } from "./fakes.js";
import {
  promptText,
  startNetwork,
  stubApollo,
  toolCallStep,
} from "./network.js";
import { jsonl, sandboxRows } from "./sandbox.js";
import type { SalesNetwork } from "./types.js";

const REQUEST = {
  request: "Find buyers for our sales coaching product",
  limit: 2,
};

const PROSPECTS_FILE = "out/prospects.jsonl";
const EARLIER_FILE = "leads/000-earlier.jsonl";

const JANE = linkedinHit("Jane Doe - VP Sales at Acme", "janedoe");
const JOHN = linkedinHit("John Smith - VP Sales at Acme", "johnsmith");

const row = (name: string, linkedinUrl: string) => ({
  name,
  linkedinUrl,
  rationale: "Owns the sales budget",
});

const search = () =>
  toolCallStep("searchPeople", { query: "VPs of Sales at fintech startups" });

const write = (rows: object[]) =>
  toolCallStep("write", { path: PROSPECTS_FILE, content: jsonl(rows) });

const submit = () =>
  toolCallStep("submitProspects", {
    icp: "Sales leaders at fintech startups",
    file: PROSPECTS_FILE,
  });

let network: SalesNetwork;
let sandbox: FakeSandbox;

useMemoryMongo(database, { clearAfterEach: true });

const script = (...steps: LanguageModelV4GenerateResult[]) => {
  const doGenerate =
    vi.fn<
      (
        options: LanguageModelV4CallOptions,
      ) => Promise<LanguageModelV4GenerateResult>
    >();

  steps.forEach((step) => doGenerate.mockResolvedValueOnce(step));
  network.model.doGenerate = doGenerate;

  return doGenerate;
};

const names = (artifacts: Awaited<ReturnType<SalesNetwork["runTask"]>>) => {
  const [result] = artifacts;

  if (result?.type !== "text") throw new Error("Expected a JSON artifact");

  return (
    JSON.parse(result.text) as { prospects: { name: string }[] }
  ).prospects.map(({ name }) => name);
};

const firstTask = async () => {
  stubSearch(() => [JANE]);
  script(search(), write([row("Jane Doe", JANE.url)]), submit());

  const task = await network.propose(PROSPECT_SKILL, REQUEST);

  expect(names(await task.result())).toEqual(["Jane Doe"]);

  await vi.waitFor(async () => {
    expect((await TraceCommands.trace(task.id))?.endedAt).toBeDefined();
  });

  return task;
};

beforeEach(async () => {
  sandbox = stubSandbox();
  network = await startNetwork();
  stubApollo();
});

afterEach(() => network.close());

describe("a follow-up search for prospects", () => {
  it("picks up the earlier conversation and the people its searches found, in a sandbox of its own", async () => {
    const first = await firstTask();

    stubSearch(() => [JOHN]);

    const doGenerate = script(
      search(),
      write([row("Jane Doe", JANE.url), row("John Smith", JOHN.url)]),
      submit(),
    );

    const followUp = await network.propose(
      PROSPECT_SKILL,
      { ...REQUEST, request: "Add someone else from Acme" },
      { follows: first.id },
    );

    const prospects = names(await followUp.result());
    const opening = promptText(doGenerate.mock.calls[0]![0]);

    expect(prospects).toEqual(["Jane Doe", "John Smith"]);
    expect(opening).toContain("Find buyers for our sales coaching product");
    expect(opening).toContain("Add someone else from Acme");

    expect(opening).toContain(
      "None of the files it wrote are in your workspace",
    );

    expect(opening).toContain(EARLIER_FILE);

    expect(sandboxRows(sandbox, EARLIER_FILE)).toMatchObject([
      { name: "Jane Doe", linkedinUrl: JANE.url },
    ]);
  });

  it("works in the earlier task's kept sandbox when it can adopt it", async () => {
    const first = await firstTask();

    vi.mocked(SandboxServices.adopt).mockResolvedValueOnce(sandbox.workspace);
    sandbox.files.clear();

    const doGenerate = script(write([row("Jane Doe", JANE.url)]), submit());

    const followUp = await network.propose(
      PROSPECT_SKILL,
      { ...REQUEST, request: "Only keep Jane" },
      { follows: first.id },
    );

    const prospects = names(await followUp.result());
    const opening = promptText(doGenerate.mock.calls[0]![0]);

    expect(prospects).toEqual(["Jane Doe"]);

    expect(vi.mocked(SandboxServices.adopt)).toHaveBeenCalledWith(
      first.id,
      first.id,
      expect.any(String),
      expect.anything(),
    );

    expect(vi.mocked(SandboxServices.open)).toHaveBeenCalledTimes(1);
    expect(opening).toContain("files it wrote are still in your workspace");
    expect(opening).not.toContain(EARLIER_FILE);
  });
});

describe("the records of an earlier search", () => {
  it("add up to every person found and the furthest count of each", () => {
    const jane = { linkedinUrl: JANE.url, name: "Jane Doe" };
    const john = { linkedinUrl: JOHN.url, name: "John Smith" };

    expect(
      earlierSelection([
        { selection: { leads: [jane], searches: 1, notes: 0 } },
        { other: true },
        { selection: { leads: [john], searches: 2, notes: 1 } },
        { selection: { sandboxSeconds: 30 } },
      ]),
    ).toEqual({
      leads: [jane, john],
      searches: 2,
      notes: 1,
      sandboxSeconds: 30,
    });
  });
});

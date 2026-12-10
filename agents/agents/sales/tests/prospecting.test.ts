import { stubSandbox, type FakeSandbox } from "@agentjam/lib-testing";
import type {
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
} from "@ai-sdk/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROSPECT_SKILL } from "../src/agent/constants.js";
import type { Lead } from "../src/leads/types.js";
import { OUTPUTS_DIR, SKILLS_DIR } from "../src/sandbox/constants.js";
import { SandboxServices } from "../src/sandbox/services.js";
import {
  MAX_RESEARCH_REQUESTS,
  NO_ICP_SUMMARY,
} from "../src/selection/constants.js";
import {
  checkSubmission,
  customerListFile,
  icpSummary,
} from "../src/selection/utils.js";
import { HAS_DUCKDB } from "./cli.js";
import { linkedinHit, stubSearch } from "./fakes.js";
import {
  promptText,
  startNetwork,
  stubApollo,
  textStep,
  toolCallStep,
  usageOf,
} from "./network.js";
import {
  jsonl,
  projectPath,
  runLeadsForReal,
  sandboxRows,
  sandboxText,
} from "./sandbox.js";
import type { SalesNetwork } from "./types.js";

const REQUEST = {
  request: "Find buyers for our sales coaching product",
  limit: 2,
};

const PROSPECTS_FILE = "out/prospects.jsonl";

const TEAM = [
  "Jane Doe",
  "John Smith",
  "Mary Major",
  "Rick Roe",
  "Sam Poe",
].map((name) =>
  linkedinHit(
    `${name} - VP Sales at Acme`,
    name.toLowerCase().replace(" ", ""),
  ),
);

const [JANE, JOHN] = TEAM as [(typeof TEAM)[number], (typeof TEAM)[number]];

const row = (name: string, linkedinUrl: string, extra: object = {}) => ({
  name,
  linkedinUrl,
  rationale: "Owns the sales budget",
  ...extra,
});

const bash = (command: string) =>
  toolCallStep("bash", { command, timeoutSeconds: null });

const search = (query = "VPs of Sales at fintech startups") =>
  toolCallStep("searchPeople", { query });

const submit = (file = PROSPECTS_FILE) =>
  toolCallStep("submitProspects", {
    icp: "Sales leaders at fintech startups",
    file,
  });

const write = (path: string, rows: object[]) =>
  toolCallStep("write", { path, content: jsonl(rows) });

const lead = (name: string, slug: string): Lead => ({
  query: "a search",
  name,
  linkedinUrl: `https://www.linkedin.com/in/${slug}`,
  title: "VP Sales",
  company: "Acme",
  headline: undefined,
  location: undefined,
});

let network: SalesNetwork;
let sandbox: FakeSandbox;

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

const prospect = async (input: object = REQUEST) => {
  const [result] = await network.runTask(PROSPECT_SKILL, { ...input });

  if (result?.type !== "text") throw new Error("Expected a JSON artifact");

  return JSON.parse(result.text) as {
    icp: string;
    prospects: {
      name: string;
      linkedinUrl: string;
      score?: number;
      rationale: string;
    }[];
  };
};

const selecting = (rows: object[]) =>
  sandbox.on(/leads select/, () => {
    sandbox.files.set(projectPath(PROSPECTS_FILE), jsonl(rows));
  });

beforeEach(async () => {
  sandbox = stubSandbox();
  network = await startNetwork();
  stubApollo();
});

afterEach(() => network.close());

describe("prospecting in the sandbox", () => {
  it("keeps the people a search finds in a file, and shows the model only a few of them", async () => {
    stubSearch((_, { category }) =>
      category === "people"
        ? [
            ...TEAM,
            { title: "Acme blog", url: "https://acme.com/blog", text: "" },
          ]
        : [],
    );

    selecting([row("Jane Doe", JANE.url)]);

    const doGenerate = script(
      search(),
      bash("leads dedupe && leads score && leads select --limit 2"),
      submit(),
    );

    await prospect();

    const afterSearch = promptText(doGenerate.mock.calls[1]![0]);

    expect(afterSearch).toContain(
      "Saved 5 people to leads/001-vps-of-sales-at-fintech-startups.jsonl: 5 new, 0 already found.",
    );

    expect(afterSearch).toContain("Jane Doe: VP Sales at Acme");
    expect(afterSearch).toContain("Mary Major");
    expect(afterSearch).not.toContain("Rick Roe");
    expect(afterSearch).not.toContain("Sam Poe");

    expect(afterSearch).toMatch(
      /\[0:0\d used, target 4:00, ceiling 8:00; step 1 of 40\]/,
    );

    expect(
      sandboxRows(sandbox, "leads/001-vps-of-sales-at-fintech-startups.jsonl"),
    ).toEqual(
      TEAM.map(({ url }, index) => ({
        query: "VPs of Sales at fintech startups",
        name: ["Jane Doe", "John Smith", "Mary Major", "Rick Roe", "Sam Poe"][
          index
        ],
        linkedinUrl: url,
        title: "VP Sales",
        company: "Acme",
        headline: "VP Sales at Acme",
      })),
    );
  });

  it("works offline, with the skills in the sandbox and no credential", async () => {
    stubSearch(() => [JANE]);
    selecting([row("Jane Doe", JANE.url)]);
    script(search(), bash("leads select --limit 2"), submit());

    await prospect();

    const written = [...sandbox.files.entries()]
      .map(([path, data]) => `${path}\n${typeof data === "string" ? data : ""}`)
      .join("\n");

    expect(vi.mocked(SandboxServices.open).mock.calls).toEqual([
      [expect.any(String), undefined, { chain: expect.any(String) }],
    ]);

    expect(vi.mocked(SandboxServices.close)).toHaveBeenCalledTimes(1);

    expect(
      sandbox.files.has(`${SKILLS_DIR}/lead-scoring/references/rubric.md`),
    ).toBe(true);

    expect(
      sandbox.files.has(`${SKILLS_DIR}/icp-definition/starters/icp.json`),
    ).toBe(true);

    expect(`${written}\n${sandbox.commands.join("\n")}`).not.toMatch(
      /test-exa-key|test-e2b-key|test-key/,
    );
  });

  it("delivers the files the model put in its outputs before the prospects", async () => {
    stubSearch(() => [JANE]);
    selecting([row("Jane Doe", JANE.url)]);

    const doGenerate = script(
      search(),
      bash("leads select --limit 2"),
      submit(),
    );

    sandbox.files.set(`${OUTPUTS_DIR}/market-map.csv`, "company,fit\n");

    const artifacts = await network.runTask(PROSPECT_SKILL, { ...REQUEST });

    expect(artifacts.map(({ name }) => name)).toEqual([
      "market-map.csv",
      "prospect.json",
    ]);

    expect(promptText(doGenerate.mock.calls[0]![0])).toContain(
      `Anything you write to ${OUTPUTS_DIR}/ is delivered`,
    );
  });

  it("refuses a file naming someone no search returned, and accepts it once it is fixed", async () => {
    stubSearch(() => [JANE]);

    const doGenerate = script(
      search(),
      write(PROSPECTS_FILE, [
        row("Jane Doe", JANE.url),
        row("Made Up", "https://www.linkedin.com/in/made-up"),
      ]),
      submit(),
      write(PROSPECTS_FILE, [row("Jane Doe", JANE.url)]),
      submit(),
    );

    const { prospects } = await prospect();
    const refusal = promptText(doGenerate.mock.calls[3]![0]);

    expect(refusal).toContain("out/prospects.jsonl wasn't accepted, because");

    expect(refusal).toContain(
      "Row 2 (Made Up): no searchPeople result returned https://www.linkedin.com/in/made-up",
    );

    expect(refusal).toContain("submitProspects can be refused 1 more time");
    expect(prospects.map(({ name }) => name)).toEqual(["Jane Doe"]);
  });

  it("takes each prospect's name and LinkedIn URL from the search, whatever the file says", async () => {
    stubSearch(() => [JANE, JOHN]);

    script(
      search(),
      write(PROSPECTS_FILE, [
        row("Dr. Jane", "https://uk.linkedin.com/in/JaneDoe?trk=public", {
          score: 88,
          companyDomain: "acme.com",
        }),
        row("John Smith", JOHN.url, { title: "Chief Revenue Officer" }),
      ]),
      submit(),
    );

    const { icp, prospects } = await prospect();

    expect(icp).toBe("Sales leaders at fintech startups");

    expect(prospects).toMatchObject([
      {
        name: "Jane Doe",
        linkedinUrl: JANE.url,
        title: "VP Sales",
        companyDomain: "acme.com",
        score: 88,
        email: { address: "jane@acme.com" },
      },
      {
        name: "John Smith",
        linkedinUrl: JOHN.url,
        title: "Chief Revenue Officer",
        email: { address: "john@acme.com" },
      },
    ]);
  });

  it("refuses a file outside the project, a missing file and a file of more people than asked for", async () => {
    stubSearch(() => TEAM);

    const doGenerate = script(
      search(),
      submit("../../../etc/passwd"),
      submit("out/nothing.jsonl"),
      write(
        PROSPECTS_FILE,
        TEAM.slice(0, 3).map(({ url }, index) => row(`Person ${index}`, url)),
      ),
      submit(),
    );

    const { prospects } = await prospect();

    expect(promptText(doGenerate.mock.calls[2]![0])).toContain(
      "../../../etc/passwd is outside the project",
    );

    expect(promptText(doGenerate.mock.calls[3]![0])).toContain(
      "There is no file at out/nothing.jsonl.",
    );

    expect(promptText(doGenerate.mock.calls[3]![0])).toContain(
      "The next submitProspects delivers the work as it stands.",
    );

    expect(prospects.map(({ name }) => name)).toEqual([
      "Jane Doe",
      "John Smith",
    ]);
  });

  it("builds the list itself once the model's budget is spent, and stops the model's tools", async () => {
    stubSearch(() => [JANE, JOHN]);
    selecting([row("Jane Doe", JANE.url, { score: 80 })]);

    sandbox.files.set(
      projectPath("icp.json"),
      JSON.stringify({ summary: "Sales leaders who coach reps" }),
    );

    const expensive = { ...search(), usage: usageOf(2_400_000) };

    const doGenerate = script(
      expensive,
      bash("leads status"),
      search("more people"),
      search("yet more people"),
      search("never asked"),
    );

    const { icp, prospects } = await prospect();

    expect(doGenerate).toHaveBeenCalledTimes(3);

    expect(promptText(doGenerate.mock.calls[2]![0])).toContain(
      "Time is up. Call submitProspects now with what you have.",
    );

    expect(sandbox.commands).toEqual([
      "leads dedupe && leads score && leads select --limit 2",
    ]);

    expect(icp).toBe("Sales leaders who coach reps");
    expect(prospects).toMatchObject([{ name: "Jane Doe", score: 80 }]);
  });

  it("hands in the list of a Claude model that never calls submitProspects, which no call forces it to", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-anthropic-key");
    stubSearch(() => [JANE, JOHN]);

    selecting([
      row("Jane Doe", JANE.url, { score: 80 }),
      row("John Smith", JOHN.url, { score: 70 }),
    ]);

    sandbox.files.set(
      projectPath("icp.json"),
      JSON.stringify({ summary: "Sales leaders who coach reps" }),
    );

    const doGenerate = script(
      search(),
      bash("leads select --limit 2"),
      textStep("Here is the list."),
      textStep("It is ready."),
      textStep("Done."),
    );

    const { icp, prospects } = await prospect({
      ...REQUEST,
      model: "claude-fable-5-2",
    });

    const toolChoices = doGenerate.mock.calls.map(
      ([{ toolChoice }]) => toolChoice?.type ?? "auto",
    );

    expect(network.chosenModels).toEqual(["claude-fable-5-2"]);
    expect(toolChoices).toEqual(Array(5).fill("auto"));

    expect(promptText(doGenerate.mock.calls[3]![0])).toContain(
      "You stopped without calling submitProspects",
    );

    expect(sandbox.commands).toEqual(["leads select --limit 2"]);
    expect(icp).toBe("Sales leaders who coach reps");

    expect(prospects.map(({ name }) => name)).toEqual([
      "Jane Doe",
      "John Smith",
    ]);
  });

  it("reminds a model that stops without submitting, then fails when there is nothing to hand in", async () => {
    stubSearch(() => []);

    const doGenerate = script(
      search(),
      textStep("I am done."),
      textStep("Really done."),
      textStep("Done."),
    );

    await expect(prospect()).rejects.toThrow(
      /stopped without submitting any prospects/,
    );

    expect(doGenerate).toHaveBeenCalledTimes(4);

    expect(promptText(doGenerate.mock.calls[1]![0])).toContain(
      "No LinkedIn profiles matched, so nothing was saved.",
    );

    expect(promptText(doGenerate.mock.calls[2]![0])).toContain(
      "You stopped without calling submitProspects",
    );

    expect(vi.mocked(SandboxServices.close)).toHaveBeenCalledTimes(1);
  });

  it("saves what the research agent and a web search found as files, and caps the research requests", async () => {
    stubSearch((_, { category }) =>
      category === "people"
        ? [JANE]
        : [
            {
              title: "Acme pricing",
              url: "https://acme.com/pricing",
              text: `Plans ${"x".repeat(400)}`,
            },
          ],
    );

    selecting([row("Jane Doe", JANE.url)]);

    const ask = toolCallStep("researchWithAgent", {
      request: "Who does Acme sell to?",
    });

    const doGenerate = script(
      toolCallStep("searchWeb", { query: "Acme pricing" }),
      ...Array.from({ length: MAX_RESEARCH_REQUESTS + 1 }, () => ask),
      search(),
      bash("leads select --limit 2"),
      submit(),
    );

    await prospect();

    expect(network.researchRequests).toHaveLength(MAX_RESEARCH_REQUESTS);

    expect(vi.mocked(SandboxServices.whilePaused)).toHaveBeenCalledTimes(
      MAX_RESEARCH_REQUESTS,
    );

    expect(promptText(doGenerate.mock.calls[1]![0])).toContain(
      `Acme pricing (https://acme.com/pricing): Plans ${"x".repeat(294)}`,
    );

    expect(promptText(doGenerate.mock.calls[1]![0])).not.toContain(
      "x".repeat(295),
    );

    expect(
      sandboxRows(sandbox, "research/001-acme-pricing.jsonl")[0],
    ).toMatchObject({ text: `Plans ${"x".repeat(400)}` });

    expect(sandboxText(sandbox, "research/002-research-agent.md")).toBe(
      "Acme sells payroll software to fintech startups.",
    );

    expect(promptText(doGenerate.mock.calls[4]![0])).toContain(
      `Error: research is limited to ${MAX_RESEARCH_REQUESTS} requests per task`,
    );
  });
});

describe.skipIf(!HAS_DUCKDB)("prospecting with the real leads command", () => {
  it("dedupes, scores and selects the people two searches found, and hands in the best", async () => {
    const hits = [
      linkedinHit("Ada Lovelace - Head of Support at Acme", "ada-lovelace"),
      linkedinHit("Linus Torvalds - Support Intern at Acme", "linus-torvalds"),
      linkedinHit(
        "Alan Turing - Director of Customer Support at Initech",
        "alan-turing",
      ),
      linkedinHit(
        "Tim Berners-Lee - Director of Customer Support at Hooli",
        "tim-berners-lee",
      ),
      linkedinHit("Grace Hopper - Support Manager at Globex", "grace-hopper"),
    ];

    runLeadsForReal(sandbox);

    stubSearch((query) =>
      query.includes("heads")
        ? hits.slice(0, 3)
        : [
            {
              ...hits[0]!,
              url: "https://uk.linkedin.com/in/Ada-Lovelace?trk=x",
            },
            ...hits.slice(2),
          ],
    );

    const doGenerate = script(
      toolCallStep("write", {
        path: "icp.json",
        content: JSON.stringify({
          summary: "Support leaders at software companies",
          titles: ["Head of Support", "Director of Customer Support"],
          seniority: ["vp", "director"],
          excludeCompanies: ["Hooli"],
          excludeTitles: ["intern"],
          domains: { Acme: "acme.com" },
        }),
      }),
      search("heads of support at software companies"),
      search("directors of customer support"),
      bash("leads dedupe && leads score && leads select --limit 2"),
      submit(),
    );

    const { prospects } = await prospect();
    const afterSelect = promptText(doGenerate.mock.calls[4]![0]);

    expect(promptText(doGenerate.mock.calls[3]![0])).toContain(
      "2 new, 2 already found. 5 people found so far.",
    );

    expect(afterSelect).toContain(
      "Read 7 rows from 2 files: 5 people in work/deduped.jsonl after merging 2 duplicates.",
    );

    expect(afterSelect).toContain(
      "Scored 5 leads into work/scored.jsonl: 2 A, 0 B, 1 C, 2 skip.",
    );

    expect(afterSelect).toContain("Wrote 2 prospects to out/prospects.jsonl.");

    expect(prospects).toMatchObject([
      {
        name: "Ada Lovelace",
        linkedinUrl: "https://www.linkedin.com/in/ada-lovelace",
        companyDomain: "acme.com",
        score: 100,
        rationale:
          'Scored 100 of 100 against the profile: title matches "Head of Support" (exact); seniority vp.',
        email: { address: "ada@acme.com" },
      },
      { name: "Alan Turing", score: 100 },
    ]);
  });

  it("builds the list with the real command when the model never submits", async () => {
    runLeadsForReal(sandbox);
    stubSearch(() => [JANE, JOHN]);

    script(
      toolCallStep("write", {
        path: "icp.json",
        content: JSON.stringify({
          summary: "Sales leaders",
          titles: ["VP Sales"],
        }),
      }),
      search(),
      textStep("Done."),
      textStep("Done."),
      textStep("Done."),
    );

    const { icp, prospects } = await prospect({ ...REQUEST, limit: 1 });

    expect(icp).toBe("Sales leaders");
    expect(prospects).toMatchObject([{ name: "Jane Doe", score: 100 }]);
  });
});

describe("a submitted file", () => {
  const found = new Map([
    ["jane-doe", lead("Jane Doe", "jane-doe")],
    ["john-smith", lead("John Smith", "john-smith")],
  ]);

  it("keeps the people a search returned, once each, and says what is wrong with the rest", () => {
    const { prospects, problems } = checkSubmission(
      {
        problem: undefined,
        rows: [
          row("Jane", "https://www.linkedin.com/in/Jane-Doe/", {
            score: null,
            title: null,
          }),
          row("Jane Doe", "https://www.linkedin.com/in/jane-doe"),
          {
            name: "John Smith",
            linkedinUrl: "https://www.linkedin.com/in/john-smith",
          },
          row("Acme", "https://www.linkedin.com/company/acme"),
          "not a row",
        ],
      },
      found,
      5,
    );

    expect(prospects).toEqual([
      {
        name: "Jane Doe",
        linkedinUrl: "https://www.linkedin.com/in/jane-doe",
        title: "VP Sales",
        company: "Acme",
        companyDomain: undefined,
        score: undefined,
        rationale: "Owns the sales budget",
      },
    ]);

    expect(problems).toEqual([
      "Row 2 (Jane Doe) is the same person as an earlier row.",
      expect.stringMatching(/^Row 3 can't be read \(rationale: /),
      "Row 4 (Acme): no searchPeople result returned https://www.linkedin.com/company/acme, so this person can't be submitted.",
      expect.stringMatching(/^Row 5 can't be read \(row: /),
    ]);
  });

  it("is refused when it is empty, unreadable or over the limit", () => {
    const rows = [
      row("Jane Doe", "https://www.linkedin.com/in/jane-doe"),
      row("John Smith", "https://www.linkedin.com/in/john-smith"),
    ];

    expect(
      checkSubmission({ rows: [], problem: undefined }, found, 5).problems,
    ).toEqual(["The file holds no prospects."]);

    expect(
      checkSubmission({ rows: [], problem: "There is no file at x." }, found, 5)
        .problems,
    ).toEqual(["There is no file at x."]);

    expect(checkSubmission({ rows, problem: undefined }, found, 1)).toEqual({
      prospects: [expect.objectContaining({ name: "Jane Doe" })],
      problems: [
        "The file holds 2 prospects, and at most 1 may be submitted. Run leads select --limit 1.",
      ],
    });
  });

  it("names a customer list by a known extension only, and reads a profile's summary", () => {
    expect(customerListFile("Customers 2026.XLSX")).toBe("customers.xlsx");
    expect(customerListFile("list.csv; rm -rf .")).toBe("customers.csv");
    expect(customerListFile("customers")).toBe("customers.csv");

    expect(icpSummary('{"summary": " Support leaders "}')).toBe(
      "Support leaders",
    );

    expect(icpSummary("{ not json")).toBeUndefined();
    expect(icpSummary(undefined)).toBeUndefined();
    expect(NO_ICP_SUMMARY.length).toBeGreaterThan(10);
  });
});

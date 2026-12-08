import { DEFAULT_MODEL } from "@agentjam/lib-models";
import {
  artifactText,
  stubSandbox,
  type FakeSandbox,
} from "@agentjam/lib-testing";
import { attachment, type LabeledContent } from "@agentjam/sdk";
import type {
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
} from "@ai-sdk/provider";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROSPECT_SKILL } from "../src/agent/constants.js";
import { UPLOADS_DIR } from "../src/sandbox/constants.js";
import { MAX_CUSTOMER_LIST_BYTES } from "../src/selection/constants.js";
import { customerListProblem } from "../src/selection/utils.js";
import { FIXTURES_DIR, HAS_DUCKDB } from "./cli.js";
import { linkedinHit, stubSearch } from "./fakes.js";
import {
  promptText,
  startNetwork,
  stubApollo,
  toolCallStep,
} from "./network.js";
import { jsonl, projectPath, runLeadsForReal, sandboxText } from "./sandbox.js";
import type { SalesNetwork } from "./types.js";

const CUSTOMERS = readFileSync(`${FIXTURES_DIR}customers.csv`, "utf8");

const PROFILE =
  "Read 3 customers from input/customers.csv into work/customers.jsonl.\nindustry: SaaS (2), Food (1)";

const ADA = linkedinHit(
  "Ada Lovelace - Head of Support at Acme",
  "ada-lovelace",
);

const GRACE = linkedinHit(
  "Grace Hopper - VP of Customer Support at Globex",
  "grace-hopper",
);

const ALAN = linkedinHit(
  "Alan Turing - Director of Customer Support at Initech",
  "alan-turing",
);

let network: SalesNetwork;
let sandbox: FakeSandbox;

const list = (
  name = "customers.csv",
  content: string = CUSTOMERS,
): LabeledContent => attachment(content, { name, mimeType: "text/csv" });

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

const lookalikes = async (
  attachments: LabeledContent[],
  input: object = { limit: 2 },
) =>
  JSON.parse(
    artifactText(
      await network.runTask(PROSPECT_SKILL, { ...input }, { attachments }),
      "prospect.json",
    ),
  ) as {
    icp: string;
    prospects: {
      name: string;
      score?: number;
      email: { address: string } | null;
    }[];
  };

const steps = [
  toolCallStep("searchPeople", { query: "heads of support at SaaS companies" }),
  toolCallStep("bash", {
    command: "leads dedupe && leads score && leads select --limit 2",
    timeoutSeconds: null,
  }),
  toolCallStep("submitProspects", {
    icp: "Support leaders at SaaS companies",
    file: "out/prospects.jsonl",
  }),
];

beforeEach(async () => {
  sandbox = stubSandbox();
  network = await startNetwork();
  stubApollo();
  stubSearch(() => [ADA, GRACE, ALAN]);
});

afterEach(() => network.close());

describe("prospect with a customer list attached", () => {
  it("puts the attached list in the sandbox, profiles it, and shows the model the profile", async () => {
    sandbox.on(/leads customers/, () => ({ output: PROFILE }));

    sandbox.on(/leads select/, () => {
      sandbox.files.set(
        projectPath("out/prospects.jsonl"),
        jsonl([
          {
            name: "Ada Lovelace",
            linkedinUrl: ADA.url,
            score: 90,
            rationale: "Leads support at a company like the customers",
          },
        ]),
      );
    });

    const doGenerate = script(...steps);

    const report = await lookalikes([list("Our Customers; $(rm -rf ~).CSV")], {
      limit: 2,
      request: "Only in Europe",
    });

    const first = promptText(doGenerate.mock.calls[0]![0]);

    expect(report).toMatchObject({
      icp: "Support leaders at SaaS companies",
      prospects: [
        { name: "Ada Lovelace", score: 90, email: { address: "ada@acme.com" } },
      ],
    });

    expect(sandboxText(sandbox, "input/customers.csv")).toBe(CUSTOMERS);
    expect(sandbox.commands[0]).toBe("leads customers 'input/customers.csv'");

    expect(first).toContain(
      "attached a list of their existing customers for the people to resemble",
    );

    expect(first).toContain("# Customer List");
    expect(first).toContain("industry: SaaS (2), Food (1)");
    expect(first).toContain("Only in Europe");

    expect(first).toContain(
      "Never submit someone who works at an existing customer",
    );

    expect(first).not.toContain("Globex, LLC");
    expect(network.chosenModels).toEqual([DEFAULT_MODEL]);
  });

  it("keeps the customer list the task it follows up on was sent, and copies the other files beside the project", async () => {
    sandbox.on(/leads customers/, () => ({ output: PROFILE }));

    sandbox.on(/leads select/, () => {
      sandbox.files.set(
        projectPath("out/prospects.jsonl"),
        jsonl([
          { name: "Ada Lovelace", linkedinUrl: ADA.url, rationale: "Fits" },
        ]),
      );
    });

    const notes = attachment("Sells to support teams", { name: "notes.txt" });

    script(...steps);

    const first = await network.propose(
      PROSPECT_SKILL,
      { limit: 2 },
      { attachments: [list(), notes] },
    );

    await first.result();
    sandbox.files.clear();

    const doGenerate = script(...steps);

    await network.runTask(
      PROSPECT_SKILL,
      { limit: 2, request: "Only in Europe" },
      { follows: first.id },
    );

    const opening = promptText(doGenerate.mock.calls[0]![0]);

    expect(sandboxText(sandbox, "input/customers.csv")).toBe(CUSTOMERS);
    expect(opening).toContain("industry: SaaS (2), Food (1)");
    expect(opening).toContain("# Attached Files");
    expect(opening).toContain("../uploads/notes.txt");

    expect(
      new TextDecoder().decode(
        sandbox.files.get(`${UPLOADS_DIR}/notes.txt`) as Uint8Array,
      ),
    ).toBe("Sells to support teams");
  });

  it("runs the search on the model it is given, and passes that model and the other attached files on to the research agent", async () => {
    sandbox.on(/leads customers/, () => ({ output: PROFILE }));

    sandbox.on(/leads select/, () => {
      sandbox.files.set(
        projectPath("out/prospects.jsonl"),
        jsonl([
          {
            name: "Ada Lovelace",
            linkedinUrl: ADA.url,
            rationale: "Leads support",
          },
        ]),
      );
    });

    script(
      toolCallStep("researchWithAgent", {
        request: "Who buys from the customers on the list?",
      }),
      ...steps,
    );

    await lookalikes(
      [list(), attachment("Sells to support teams", { name: "notes.txt" })],
      {
        limit: 2,
        model: "gpt-6.2-astra",
      },
    );

    expect(network.chosenModels).toEqual(["gpt-6.2-astra"]);
    expect(network.researchInputs).toEqual([{ model: "gpt-6.2-astra" }]);
    expect(network.researchAttachments).toEqual([["notes.txt"]]);
  });

  it("fails when the list can't be read, saying why", async () => {
    sandbox.on(/leads customers/, () => ({
      exitCode: 1,
      output: "error: input/customers.csv has no column naming a company\n",
    }));

    script(...steps);

    await expect(lookalikes([list()])).rejects.toThrow(
      /The attached customer list couldn't be read: error: input\/customers.csv has no column naming a company/,
    );

    expect(network.model.doGenerate).not.toHaveBeenCalled();
  });

  it("is refused on a model whose provider has no API key", async () => {
    const proposal = network.propose(
      PROSPECT_SKILL,
      { model: "claude-opus-5-5" },
      { attachments: [list()] },
    );

    await expect(proposal).rejects.toThrow(
      "claude-opus-5-5 isn't available right now. Choose another model",
    );
  });

  it("is refused with neither a request nor a customer list it reads", async () => {
    const missing =
      /"prospect" needs a request saying who to find, or an attached CSV, TSV, XLSX, JSON or JSONL customer list to find lookalikes of/;

    await expect(
      network.propose(PROSPECT_SKILL, {}, { attachments: [] }),
    ).rejects.toThrow(missing);

    await expect(
      network.propose(
        PROSPECT_SKILL,
        {},
        { attachments: [list("customers.pdf")] },
      ),
    ).rejects.toThrow(missing);

    expect(
      customerListProblem([
        { name: "big.xlsx", size: MAX_CUSTOMER_LIST_BYTES + 1 } as never,
      ]),
    ).toBe('"big.xlsx" is larger than 5 MB. Attach a shorter customer list.');

    expect(
      customerListProblem([{ name: "ok.JSONL", size: 10 } as never]),
    ).toBeUndefined();
  });

  it.skipIf(!HAS_DUCKDB)(
    "drafts the profile from the real list and leaves out people at existing customers",
    async () => {
      runLeadsForReal(sandbox);

      const doGenerate = script(...steps);
      const { prospects } = await lookalikes([list()]);
      const first = promptText(doGenerate.mock.calls[0]![0]);

      expect(first).toContain(
        "Read 3 customers from input/customers.csv into work/customers.jsonl.",
      );

      expect(first).toContain("Drafted icp.json from the list");

      expect(JSON.parse(sandboxText(sandbox, "icp.json")!)).toMatchObject({
        titles: expect.arrayContaining(["Head of Support"]),
      });

      expect(promptText(doGenerate.mock.calls[2]![0])).toContain(
        "1 lead excluded by the profile or the customer list.",
      );

      expect(prospects.map(({ name }) => name).toSorted()).toEqual([
        "Ada Lovelace",
        "Alan Turing",
      ]);
    },
  );
});

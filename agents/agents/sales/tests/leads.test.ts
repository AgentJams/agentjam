import { TemplateServices } from "@agentjam/lib-harness";
import { testBuiltTag } from "@agentjam/lib-testing";
import { Template } from "e2b";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CRAFT_SKILLS_DIR } from "../src/craft/constants.js";
import { CLI_SOURCE_DIR } from "../src/leads/constants.js";
import { linkedinKey } from "../src/leads/utils.js";
import {
  SANDBOX_MEMORY_MIB,
  SANDBOX_VCPUS,
  TEMPLATE_DIR,
} from "../src/sandbox/constants.js";
import { SandboxServices } from "../src/sandbox/services.js";
import { SANDBOX_TEMPLATE } from "../src/sandbox/template.js";
import {
  createProject,
  FIXTURES_DIR,
  HAS_DUCKDB,
  HAS_OPENPYXL,
  HAS_PYTHON,
  PYTHON,
  readProjectRows,
  readSheet,
  runLeads,
  writeProjectFile,
} from "./cli.js";
import type { ScoredLead, SelectedRow } from "./types.js";

const SEARCHES = { leads: "leads", "icp.json": "icp.json" };

const DEDUPED = {
  "deduped.jsonl": "work/deduped.jsonl",
  "icp.json": "icp.json",
};

const PROSPECT_LIST = {
  icp: "Support leaders",
  prospects: [
    {
      name: "Ada Lovelace",
      firstName: "Ada",
      lastName: "Lovelace",
      title: "Head of Support",
      company: "Acme",
      companyDomain: "acme.com",
      linkedinUrl: "https://www.linkedin.com/in/ada-lovelace",
      location: "San Francisco",
      phone: "+1 415 555 0100",
      email: { address: "ada@acme.com", status: "valid", source: "apollo" },
      rationale: '=HYPERLINK("http://evil.example")',
    },
    { name: "Cher", email: null, title: "-5 years as CEO" },
    { name: "Grace Hopper", email: "grace@globex.com" },
  ],
};

const byName = <Row extends { name: string }>(rows: Row[]) =>
  Object.fromEntries(rows.map((row) => [row.name, row]));

const sqlQueries = (markdown: string) =>
  [...markdown.matchAll(/```sql\n([\s\S]*?)```/g)]
    .flatMap(([, block]) => block!.split(";"))
    .map((query) => query.replace(/^\s*--.*$/gm, "").trim())
    .filter((query) => query !== "");

describe("the leads command's files", () => {
  it("ship with the deployed agent, and are baked into the template whole", async () => {
    const { files } = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { files: string[] };

    const { steps } = JSON.parse(
      await Template.toJSON(SANDBOX_TEMPLATE, false),
    ) as { steps: { type: string; args: string[] }[] };

    expect(files).toEqual(expect.arrayContaining(["skills", "template"]));
    expect(CLI_SOURCE_DIR).toBe(`${TEMPLATE_DIR}leads/`);

    expect(
      steps
        .filter(({ type }) => type === "COPY")
        .map(({ args }) => args.slice(0, 2)),
    ).toEqual([["leads", "/opt/leads/"]]);
  });

  it("is tagged with the leads command's contents, so a change to it asks for a new build", async () => {
    const copy = mkdtempSync(join(tmpdir(), "sales-template-"));

    const template = {
      name: "agentjam-sales",
      definition: SANDBOX_TEMPLATE,
      cpuCount: SANDBOX_VCPUS,
      memoryMB: SANDBOX_MEMORY_MIB,
      directory: copy,
    };

    const tag = await SandboxServices.templateTag();

    cpSync(TEMPLATE_DIR, copy, { recursive: true });

    expect(await TemplateServices.tag(template)).toBe(tag);

    writeFileSync(join(copy, "leads", "rubric.py"), "# changed\n", {
      flag: "a",
    });

    expect(await TemplateServices.tag(template)).not.toBe(tag);
  });

  testBuiltTag("sales", TEMPLATE_DIR, () => SandboxServices.templateTag());

  it("run in a template that pins DuckDB and jq, creates the skills directory, and holds no credential", async () => {
    const definition = JSON.stringify(
      await Template.toJSON(SANDBOX_TEMPLATE, false),
    );

    expect(definition).toContain("pip install --no-cache-dir duckdb==2.0.1");
    expect(definition).toContain("releases/download/jq-1.8.2/jq-linux-amd64");

    expect(definition).toContain(
      "b1c22172dd303f3be49e935aa56aa48a8b7a46e0bc838b4997d3bb451495870f  /usr/local/bin/jq",
    );

    expect(definition).toContain("mkdir -p /home/user/sales/skills");
    expect(definition).toContain("exec python /opt/leads/leads.py");
    expect(definition).not.toMatch(/API_KEY|test-exa-key|test-e2b-key/);

    expect(await SandboxServices.templateName()).toMatch(
      /^agentjam-sales:[0-9a-f]+$/,
    );
  });
});

describe.skipIf(!HAS_PYTHON)(
  "the leads command, on the standard library",
  () => {
    it("scores each lead against the profile as the lead-scoring skill's worked example says", () => {
      const project = createProject(DEDUPED);
      const { exitCode, output } = runLeads(project, "score");

      const scored = byName(
        readProjectRows<ScoredLead>(project, "work/scored.jsonl"),
      );

      expect(exitCode).toBe(0);

      expect(output).toContain(
        "Scored 7 leads into work/scored.jsonl: 2 A, 2 B, 1 C, 2 skip.",
      );

      expect(
        Object.values(scored).map(({ name, score, grade }) => [
          name,
          score,
          grade,
        ]),
      ).toEqual([
        ["Ada Lovelace", 100, "A"],
        ["Alan Turing", 89, "A"],
        ["Tim Berners-Lee", 89, "skip"],
        ["Grace Hopper", 62, "B"],
        ["Katherine Johnson", 62, "B"],
        ["Margaret Hamilton", 33, "C"],
        ["Linus Torvalds", 29, "skip"],
      ]);

      expect(scored["Ada Lovelace"]).toMatchObject({
        seniority: "vp",
        companyDomain: "acme.com",
        reasons: [
          'title matches "Head of Support" (exact)',
          "seniority vp",
          "mentions saas, support",
          "in United States",
        ],
      });

      expect(scored["Margaret Hamilton"]?.reasons).toEqual([
        "seniority vp",
        "in United States",
      ]);

      expect(scored["Tim Berners-Lee"]?.excluded).toBe(
        "works at Hooli, which the profile excludes",
      );

      expect(scored["Linus Torvalds"]?.excluded).toBe(
        'title matches "intern", which the profile excludes',
      );
    });

    it("scores only the criteria the profile defines", () => {
      const project = createProject({ "deduped.jsonl": "work/deduped.jsonl" });

      writeProjectFile(
        project,
        "icp.json",
        JSON.stringify({ seniority: ["director"] }),
      );

      expect(runLeads(project, "score").exitCode).toBe(0);

      expect(
        Object.values(
          byName(readProjectRows<ScoredLead>(project, "work/scored.jsonl")),
        ).map(({ name, score }) => [name, score]),
      ).toEqual([
        ["Alan Turing", 100],
        ["Katherine Johnson", 100],
        ["Ada Lovelace", 50],
        ["Grace Hopper", 50],
        ["Margaret Hamilton", 50],
        ["Tim Berners-Lee", 50],
        ["Linus Torvalds", 0],
      ]);
    });

    it("refuses to score without a usable profile, saying what to fix", () => {
      const project = createProject({ "deduped.jsonl": "work/deduped.jsonl" });

      expect(runLeads(project, "score")).toMatchObject({
        exitCode: 1,
        output: expect.stringContaining("There is no icp.json yet"),
      });

      writeProjectFile(
        project,
        "icp.json",
        JSON.stringify({ summary: "Anyone", seniority: ["boss"] }),
      );

      expect(runLeads(project, "score").output).toContain(
        '"seniority" in icp.json takes ic, manager, director, vp, c_level, not boss',
      );

      writeProjectFile(
        project,
        "icp.json",
        JSON.stringify({ summary: "Anyone" }),
      );

      expect(runLeads(project, "score").output).toContain(
        "icp.json gives nothing to score against",
      );

      writeProjectFile(project, "icp.json", "{ not json");

      expect(runLeads(project, "score").output).toContain(
        "icp.json isn't valid JSON",
      );
    });

    it("reads a customer list, profiles it, drafts a profile from it, and excludes the customers when scoring", () => {
      const project = createProject({
        "deduped.jsonl": "work/deduped.jsonl",
        "customers.csv": "input/customers.csv",
      });

      const { exitCode, output } = runLeads(
        project,
        "customers",
        "input/customers.csv",
      );

      expect(exitCode).toBe(0);

      expect(output).toContain(
        "Read 3 customers from input/customers.csv into work/customers.jsonl.",
      );

      expect(output).toContain(
        'company from "Account Name", domain from "Website"',
      );

      expect(output).toContain("Columns not read: ARR");
      expect(output).toContain("industry: SaaS (2), Food (1)");
      expect(output).toContain("seniority: vp (2), director (1)");

      expect(readProjectRows(project, "work/customers.jsonl")[0]).toMatchObject(
        {
          company: "Globex, LLC",
          companyKey: "globex",
          domain: "globex.com",
          title: "VP of Customer Support",
        },
      );

      expect(
        JSON.parse(readFileSync(join(project, "icp.json"), "utf8")),
      ).toMatchObject({
        titles: [
          "VP of Customer Support",
          "Head of Support",
          "Director of Customer Support",
        ],
        seniority: ["director", "vp"],
        keywords: ["saas", "food"],
        locations: ["United States", "Canada"],
      });

      expect(runLeads(project, "score").output).toContain(
        "1 lead excluded by the profile or the customer list.",
      );

      expect(
        byName(readProjectRows<ScoredLead>(project, "work/scored.jsonl"))[
          "Grace Hopper"
        ],
      ).toMatchObject({
        grade: "skip",
        excluded: "Globex is already a customer",
      });
    });

    it("keeps a profile that is already written, and says when a list names no company", () => {
      const project = createProject({
        "icp.json": "icp.json",
        "customers.csv": "input/customers.csv",
      });

      expect(
        runLeads(project, "customers", "input/customers.csv").output,
      ).not.toContain("Drafted");

      expect(
        JSON.parse(readFileSync(join(project, "icp.json"), "utf8")).summary,
      ).toBe("Support leaders at B2B SaaS companies in the United States");

      writeProjectFile(
        project,
        "input/people.csv",
        "First Name,Email\nAda,ada@acme.com\n",
      );

      expect(runLeads(project, "customers", "input/people.csv")).toMatchObject({
        exitCode: 1,
        output: expect.stringContaining(
          "has no column naming a company or its website. Its columns: Email, First Name",
        ),
      });
    });

    it("exports a prospect list as a CRM-ready CSV and XLSX, without letting a cell run as a formula", () => {
      const project = createProject();

      writeProjectFile(
        project,
        "input/prospects.json",
        JSON.stringify(PROSPECT_LIST),
      );

      const { exitCode, output } = runLeads(
        project,
        "export",
        "input/prospects.json",
      );

      const csv = readFileSync(join(project, "out/prospects.csv"), "utf8");
      const sheet = readSheet(join(project, "out/prospects.xlsx"));

      expect(exitCode).toBe(0);

      expect(output).toContain(
        "Wrote 3 prospects to out/prospects.csv and out/prospects.xlsx.",
      );

      expect(output).toContain("No email address for 1 of them.");

      expect(
        csv
          .replace(/^\uFEFF/, "")
          .split("\r\n")
          .slice(0, 3),
      ).toEqual([
        "First Name,Last Name,Email,Email Status,Job Title,Company,Website,Phone,LinkedIn URL,Location,Lead Source,Notes",
        "Ada,Lovelace,ada@acme.com,valid,Head of Support,Acme,acme.com,+1 415 555 0100," +
          'https://www.linkedin.com/in/ada-lovelace,San Francisco,AgentJam sales agent,"\'=HYPERLINK(""http://evil.example"")"',
        "Cher,,,,'-5 years as CEO,,,,,,AgentJam sales agent,",
      ]);

      expect(sheet[0]).toEqual(
        csv
          .replace(/^\uFEFF/, "")
          .split("\r\n")[0]!
          .split(","),
      );

      expect(sheet[1]?.slice(0, 4)).toEqual([
        "Ada",
        "Lovelace",
        "ada@acme.com",
        "valid",
      ]);

      expect(sheet[1]?.at(-1)).toBe('=HYPERLINK("http://evil.example")');

      expect(sheet[3]?.slice(0, 3)).toEqual([
        "Grace",
        "Hopper",
        "grace@globex.com",
      ]);
    });

    it.skipIf(!HAS_OPENPYXL)(
      "writes a workbook openpyxl opens, with a bold frozen header and text cells",
      () => {
        const project = createProject();

        writeProjectFile(
          project,
          "input/prospects.json",
          JSON.stringify(PROSPECT_LIST),
        );

        runLeads(project, "export", "input/prospects.json");

        const code =
          "import json, sys, warnings, openpyxl; warnings.simplefilter('error'); " +
          "sheet = openpyxl.load_workbook(sys.argv[1]).active; " +
          "print(json.dumps([sheet.title, sheet.freeze_panes, sheet['A1'].font.b, sheet['L2'].data_type, sheet['L2'].value, sheet.max_row]))";

        const { stdout } = spawnSync(
          PYTHON,
          ["-c", code, join(project, "out/prospects.xlsx")],
          { encoding: "utf8" },
        );

        expect(JSON.parse(stdout)).toEqual([
          "Prospects",
          "A2",
          true,
          "s",
          '=HYPERLINK("http://evil.example")',
          4,
        ]);
      },
    );

    it("reads a customer list from the XLSX it writes", () => {
      const project = createProject();

      writeProjectFile(
        project,
        "input/prospects.json",
        JSON.stringify(PROSPECT_LIST),
      );

      runLeads(
        project,
        "export",
        "input/prospects.json",
        "--xlsx",
        "input/customers.xlsx",
      );

      expect(
        runLeads(project, "customers", "input/customers.xlsx").output,
      ).toContain("Read 1 customer from input/customers.xlsx");

      expect(readProjectRows(project, "work/customers.jsonl")).toEqual([
        {
          company: "Acme",
          companyKey: "acme",
          domain: "acme.com",
          location: "San Francisco",
          contact: "Ada Lovelace",
          title: "Head of Support",
          linkedinUrl: "https://www.linkedin.com/in/ada-lovelace",
        },
      ]);
    });

    it("shows how far the list has got", () => {
      const project = createProject(SEARCHES);
      const { output } = runLeads(project, "status");

      expect(output).toContain("2 searches in leads/:");

      expect(output).toContain(
        'leads/001-heads-of-support.jsonl: 4 rows for "heads of support at B2B SaaS"',
      );

      expect(output).toContain("icp.json: written");

      expect(output).toContain(
        "work/scored.jsonl: not made yet (`leads score`)",
      );
    });

    it("reports a file that isn't JSONL as one line", () => {
      const project = createProject({ "icp.json": "icp.json" });

      writeProjectFile(
        project,
        "work/deduped.jsonl",
        '{"name": "Ada"}\nnot json\n',
      );

      expect(runLeads(project, "score")).toEqual({
        exitCode: 1,
        output:
          "error: Line 2 of work/deduped.jsonl isn't JSON. Each line holds one JSON object\n",
      });
    });
  },
);

describe.skipIf(!HAS_DUCKDB)("the leads command, with DuckDB", () => {
  it("merges the people more than one search found, keeping the first value of each field", () => {
    const project = createProject(SEARCHES);
    const { exitCode, output } = runLeads(project, "dedupe");
    const deduped = readProjectRows(project, "work/deduped.jsonl");

    expect(exitCode).toBe(0);

    expect(output).toContain(
      "Read 9 rows from 2 files: 7 people in work/deduped.jsonl after merging 1 duplicate.",
    );

    expect(output).toContain(
      "Skipped 1 row without a name or a LinkedIn profile URL.",
    );

    expect(deduped).toEqual(readProjectRows(FIXTURES_DIR, "deduped.jsonl"));

    expect(deduped[0]).toMatchObject({
      key: "ada-lovelace",
      linkedinUrl: "https://www.linkedin.com/in/ada-lovelace",
      title: "Head of Support",
      company: "Acme, Inc.",
      hits: 2,
      queries: [
        "directors of customer support",
        "heads of support at B2B SaaS",
      ],
    });
  });

  it("names a profile the way the host does, whatever its URL looks like", () => {
    const project = createProject();

    const urls = [
      "https://www.linkedin.com/in/ada-lovelace",
      "https://uk.linkedin.com/in/Ada-Lovelace?trk=public",
      "http://linkedin.com/in/ada-lovelace/",
      "https://www.linkedin.com/in/jos%C3%A9-luis/",
      "https://www.linkedin.com/company/acme",
    ];

    writeProjectFile(
      project,
      "leads/001-urls.jsonl",
      urls
        .map((linkedinUrl, index) =>
          JSON.stringify({ name: `Person ${index}`, linkedinUrl }),
        )
        .join("\n"),
    );

    runLeads(project, "dedupe");

    expect(
      readProjectRows<{ key: string }>(project, "work/deduped.jsonl").map(
        ({ key }) => key,
      ),
    ).toEqual([
      ...new Set(urls.map(linkedinKey).filter((key) => key !== undefined)),
    ]);

    expect(urls.map(linkedinKey)).toEqual([
      "ada-lovelace",
      "ada-lovelace",
      "ada-lovelace",
      "josé-luis",
      undefined,
    ]);
  });

  it("selects the best leads that aren't excluded, capped per company, each with a rationale", () => {
    const project = createProject(SEARCHES);

    runLeads(project, "dedupe");
    runLeads(project, "score");

    const { exitCode, output } = runLeads(project, "select", "--limit", "5");

    const selected = readProjectRows<SelectedRow>(
      project,
      "out/prospects.jsonl",
    );

    expect(exitCode).toBe(0);
    expect(output).toContain("Wrote 3 prospects to out/prospects.jsonl.");
    expect(output).toContain("That is fewer than the 5 asked for.");

    expect(selected.map(({ name, score }) => [name, score])).toEqual([
      ["Ada Lovelace", 100],
      ["Alan Turing", 89],
      ["Grace Hopper", 62],
    ]);

    expect(selected[0]).toEqual({
      name: "Ada Lovelace",
      linkedinUrl: "https://www.linkedin.com/in/ada-lovelace",
      title: "Head of Support",
      company: "Acme, Inc.",
      companyDomain: "acme.com",
      location: "San Francisco, California, United States",
      score: 100,
      rationale:
        'Scored 100 of 100 against the profile: title matches "Head of Support" (exact); seniority vp; mentions saas, support; in United States.',
    });
  });

  it("holds a selection to its limit, its lowest score, its cap per company and a condition", () => {
    const project = createProject(SEARCHES);

    const names = (...args: string[]) => {
      runLeads(project, "select", ...args);

      return readProjectRows<SelectedRow>(project, "out/prospects.jsonl").map(
        ({ name }) => name,
      );
    };

    runLeads(project, "dedupe");
    runLeads(project, "score");

    expect(names("--limit", "1")).toEqual(["Ada Lovelace"]);

    expect(names("--limit", "5", "--per-company", "3")).toEqual([
      "Ada Lovelace",
      "Alan Turing",
      "Grace Hopper",
      "Katherine Johnson",
    ]);

    expect(names("--limit", "5", "--per-company", "1")).toEqual([
      "Ada Lovelace",
      "Grace Hopper",
    ]);

    expect(
      names("--limit", "5", "--min-score", "25", "--per-company", "1"),
    ).toEqual(["Ada Lovelace", "Grace Hopper", "Margaret Hamilton"]);

    expect(names("--limit", "5", "--where", "seniority = 'director'")).toEqual([
      "Alan Turing",
      "Katherine Johnson",
    ]);

    expect(names("--limit", "5", "--min-score", "0")).not.toContain(
      "Tim Berners-Lee",
    );
  });

  it("answers SQL over the tables, and reports a mistake as one line naming the tables", () => {
    const project = createProject(SEARCHES);

    runLeads(project, "dedupe");
    runLeads(project, "score");

    expect(
      runLeads(
        project,
        "sql",
        "select grade, count(*) n from scored group by all order by 1",
      ).output,
    ).toBe(
      ["grade  n", "A      2", "B      2", "C      1", "skip   2", ""].join(
        "\n",
      ),
    );

    expect(runLeads(project, "sql", "select nope from scored")).toEqual({
      exitCode: 1,
      output:
        'error: Binder Error: Referenced column "nope" not found in FROM clause!\nTables here: deduped, raw, scored\n',
    });

    runLeads(
      project,
      "sql",
      "select name from scored where grade = 'A'",
      "--output",
      "work/picked.jsonl",
    );

    expect(readProjectRows(project, "work/picked.jsonl")).toEqual([
      { name: "Ada Lovelace" },
      { name: "Alan Turing" },
    ]);
  });

  it("runs every query the lead-scoring skill gives", () => {
    const project = createProject({
      ...SEARCHES,
      "customers.csv": "input/customers.csv",
    });

    const guides = ["SKILL.md", "references/queries.md"].map((file) =>
      readFileSync(join(CRAFT_SKILLS_DIR, "lead-scoring", file), "utf8"),
    );

    const inline = [...guides.join("\n").matchAll(/leads sql "([^"]+)"/g)].map(
      ([, query]) => query!,
    );

    const queries = [...inline, ...guides.flatMap(sqlQueries)];

    runLeads(project, "customers", "input/customers.csv");
    runLeads(project, "dedupe");
    runLeads(project, "score");
    runLeads(project, "select", "--limit", "5");

    expect(queries.length).toBeGreaterThan(15);

    expect(
      queries.map((query) => [query, runLeads(project, "sql", query).exitCode]),
    ).toEqual(queries.map((query) => [query, 0]));
  });
});

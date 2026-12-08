import { SkillCommands } from "@agentjam/lib-harness";
import { testSkillFiles } from "@agentjam/lib-testing";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { CRAFT_SKILLS_DIR } from "../src/craft/constants.js";
import { FIRST_SKILLS } from "../src/kinds/constants.js";
import {
  fixture,
  fixtureSite,
  HAS_BROWSER,
  HAS_PYTHON,
  hasModule,
  pdfOf,
  resProject,
} from "./resFakes.js";
import type { ResProject } from "./types.js";

const SKILL_NAMES = [
  "academic-literature",
  "charts",
  "citation-and-quoting",
  "comparison-matrix",
  "data-analysis",
  "document-formats",
  "fact-checking",
  "failure-modes",
  "recent-events",
  "report-writing",
  "research-workflow",
  "search-craft",
  "source-evaluation",
];

const HAS_TABLES = hasModule("pandas");

const HAS_CHARTS = hasModule("matplotlib");

const HAS_WORKBOOKS = hasModule("openpyxl");

const HAS_PREVIEWS =
  HAS_WORKBOOKS &&
  hasModule("pymupdf") &&
  hasModule("docx") &&
  hasModule("pptx");

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

const BROWSER_TIMEOUT_MS = 60_000;

const STARTER_ADDRESS = "https://example.com/";

const ACME_CSV =
  "year,revenue_usd_m,headcount\n2023,3401,4020\n2024,3762,4100\n2025,4213,3936\n";

const PARSE_EACH =
  "import ast, sys\nfor path in sys.argv[1:]:\n    ast.parse(open(path, encoding='utf-8').read(), path)";

const skillFile = (path: string) => join(CRAFT_SKILLS_DIR, path);

const pythonFiles = () =>
  readdirSync(CRAFT_SKILLS_DIR, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".py"))
    .map(skillFile);

testSkillFiles(CRAFT_SKILLS_DIR);

describe("the research skills", () => {
  it("cover each part of the craft, under the names the prompts send a researcher to", async () => {
    const skills = await SkillCommands.load(CRAFT_SKILLS_DIR);

    expect(skills.map(({ name }) => name).toSorted()).toEqual(SKILL_NAMES);
  });

  it("hold the guide each kind of task tells its director to read first", () => {
    expect(SKILL_NAMES).toEqual(
      expect.arrayContaining(Object.values(FIRST_SKILLS)),
    );
  });
});

describe.skipIf(!HAS_PYTHON)("the skills' scripts", () => {
  let project: ResProject;

  beforeEach(() => {
    project = resProject();
    project.write("data/acme.csv", ACME_CSV);
  });

  it("are Python that parses", async () => {
    const files = pythonFiles();
    const run = await project.python(["-c", PARSE_EACH, ...files]);

    expect(files.length).toBeGreaterThan(0);
    expect(run).toMatchObject({ code: 0, stderr: "" });
  });

  it.skipIf(!HAS_TABLES)(
    "compute a table's change from year to year, and keep the result as a file",
    async () => {
      const run = await project.python([
        skillFile("data-analysis/starters/analysis.py"),
      ]);

      expect(run).toMatchObject({ code: 0, stderr: "" });
      expect(run.stdout).toContain("Wrote data/acme-growth.csv, 3 rows.");

      expect(project.read("data/acme-growth.csv")).toContain(
        "2025,4213,3936,12.0",
      );
    },
  );

  it.skipIf(!HAS_TABLES)(
    "refuse a table whose rows would make the result wrong",
    async () => {
      project.write("data/acme.csv", `${ACME_CSV}2024,3800,4100\n`);

      const run = await project.python([
        skillFile("data-analysis/starters/analysis.py"),
      ]);

      expect(run.code).toBe(1);
      expect(run.stderr).toContain("year repeats: 2024");
      expect(run.stderr).toContain("the rows aren't in order of year");
    },
  );

  it.skipIf(!HAS_CHARTS)(
    "draw a chart and name the picture to show",
    async () => {
      const run = await project.python([skillFile("charts/starters/chart.py")]);

      expect(run).toMatchObject({
        code: 0,
        stderr: "",
        stdout: "view: charts/acme-annotated.png\n",
      });

      expect(
        readFileSync(
          join(project.project, "charts/acme-annotated.png"),
        ).subarray(0, 4),
      ).toEqual(PNG_MAGIC);
    },
  );

  it.skipIf(!HAS_WORKBOOKS)(
    "add a total to an exported workbook as a formula, and say what it should come to",
    async () => {
      await project.res(["export", "--to", "xlsx"]);

      const run = await project.python([
        skillFile("document-formats/starters/workbook.py"),
      ]);

      expect(run).toMatchObject({ code: 0, stderr: "" });

      expect(run.stdout).toContain(
        "acme!B5 holds =SUM(B2:B4), which should come to 11,376.00",
      );
    },
  );

  it.skipIf(!HAS_PREVIEWS)(
    "outline an exported workbook, counting its formulas",
    async () => {
      await project.res(["export", "--to", "xlsx"]);

      await project.python([
        skillFile("document-formats/starters/workbook.py"),
      ]);

      const run = await project.python([
        skillFile("document-formats/scripts/preview.py"),
        "out/report.xlsx",
      ]);

      expect(run).toMatchObject({ code: 0, stderr: "" });
      expect(run.stdout).toContain("acme: 4 rows, 3 columns, 1 formulas");
      expect(run.stdout).toContain("year, revenue_usd_m, headcount");
    },
  );

  it.skipIf(!HAS_PREVIEWS)(
    "draw a PDF's pages as pictures to show",
    async () => {
      mkdirSync(join(project.project, "out"));

      writeFileSync(
        join(project.project, "out/report.pdf"),
        pdfOf([
          "Heat pump installations rose in 2025.",
          "Grid capacity limits growth.",
        ]),
      );

      const run = await project.python([
        skillFile("document-formats/scripts/preview.py"),
        "out/report.pdf",
        "--pages",
        "2",
      ]);

      expect(run).toMatchObject({ code: 0, stderr: "" });
      expect(run.stdout).toContain("view: out/preview/report-p2.png");

      expect(run.stdout).toContain(
        "out/report.pdf: 2 pages, 10 words. Showing page 2.",
      );

      expect(
        readFileSync(
          join(project.project, "out/preview/report-p2.png"),
        ).subarray(0, 4),
      ).toEqual(PNG_MAGIC);
    },
  );

  it.skipIf(!HAS_BROWSER)(
    "reach a page in a browser, save it as a source and show how it looked",
    { timeout: BROWSER_TIMEOUT_MS },
    async () => {
      const site = await fixtureSite({
        "/article.html": {
          type: "text/html; charset=utf-8",
          body: fixture("article.html"),
        },
      });

      const starter = readFileSync(
        skillFile("search-craft/starters/browse.py"),
        "utf8",
      );

      project.write(
        "browse.py",
        starter.replace(STARTER_ADDRESS, site.url("/article.html")),
      );

      const run = await project.res(["browse", "browse.py"]);

      await site.close();

      expect(starter).toContain(STARTER_ADDRESS);
      expect(run).toMatchObject({ code: 0, stderr: "" });
      expect(run.stdout).toContain("view: browse/reached.png");
      expect(project.read("sources/s1.md")).toContain("kind: browse");
    },
  );
});

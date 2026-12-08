import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  fixture,
  fixtureSite,
  HAS_BROWSER,
  HAS_PYTHON,
  hasCommand,
  hasModule,
  pdfOf,
  resProject,
} from "./resFakes.js";
import type { FixtureSite, ResProject } from "./types.js";

const HAS_PDF_READER = hasModule("pymupdf");

const HAS_CHARTS = hasModule("matplotlib");

const HAS_WORKBOOKS = hasModule("openpyxl");

const HAS_OFFICE_READER =
  hasModule("markitdown") && hasModule("pptx") && hasModule("mammoth");

const HAS_PANDOC = HAS_PYTHON && hasCommand("pandoc");

const HAS_TYPST = HAS_PANDOC && hasCommand("typst");

const LEAD =
  "Sales of air-source heat pumps reached 1.9 million units across the region in 2025";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

const ZIP_MAGIC = Buffer.from("PK");

const BROWSER_TIMEOUT_MS = 60_000;

const SALES_CSV =
  "year,heat pumps,gas boilers\n2023,1.1,2.4\n2024,1.5,2.0\n2025,1.9,1.7\n";

const REPORT =
  "# Heat pump sales in 2025\n\n## Summary\n\nHeat pumps outsold gas boilers for the first time.[^q1]\n\n" +
  "| Year | Units (millions) |\n|------|------------------|\n| 2023 | 1.1 |\n| 2025 | 1.9 |\n";

const dashboardSpec = (changes: object = {}) =>
  JSON.stringify({
    title: "Heat pump sales in 2025",
    summary: "Heat pumps outsold gas boilers for the first time.",
    figures: [
      {
        label: "Units sold",
        value: "1.9 million",
        note: "up on 2024",
        quote: "q1",
      },
      {
        label: "Lead over gas boilers",
        value: "0.2 million",
        from: "data/sales.csv",
      },
    ],
    charts: [
      {
        title: "Sales by year",
        kind: "bar",
        data: "data/sales.csv",
        x: "year",
        y: ["heat pumps", "gas boilers"],
        unit: "millions",
      },
      {
        title: "Heat pumps",
        kind: "line",
        data: "data/sales.csv",
        x: "year",
        y: ["heat pumps"],
      },
    ],
    tables: [{ title: "The figures", data: "data/sales.csv" }],
    ...changes,
  });

describe.skipIf(!HAS_PYTHON)("res tools", () => {
  let site: FixtureSite;
  let project: ResProject;

  const bytes = (path: string) => readFileSync(join(project.project, path));

  const exportDashboard = async (changes?: object) => {
    project.write("dashboard.json", dashboardSpec(changes));

    return project.res(["export", "--to", "dashboard"]);
  };

  beforeAll(async () => {
    site = await fixtureSite({});
  });

  afterAll(() => site.close());

  beforeEach(() => {
    project = resProject();
    site.pages.clear();

    site.pages.set("/article.html", {
      type: "text/html; charset=utf-8",
      body: fixture("article.html"),
    });

    site.pages.set("/app.html", {
      type: "text/html; charset=utf-8",
      body: fixture("app.html"),
    });

    site.pages.set("/report.pdf", {
      type: "application/pdf",
      body: pdfOf([
        "Heat pump installations rose to 1.9 million units in 2025.",
        "Grid capacity limits growth in dense urban areas.",
      ]),
    });
  });

  describe.skipIf(!HAS_PDF_READER)("pdf", () => {
    it("saves a PDF's text as a source, with a marker before each page", async () => {
      const run = await project.res(["pdf", site.url("/report.pdf")]);
      const saved = project.read("sources/s1.md");

      expect(run).toMatchObject({ code: 0, stderr: "" });
      expect(run.stdout).toContain("(pdf, ");

      expect(saved).toContain(
        "<!-- page 1 -->\n\nHeat pump installations rose to 1.9 million units in 2025.",
      );

      expect(saved).toContain(
        "<!-- page 2 -->\n\nGrid capacity limits growth in dense urban areas.",
      );
    });

    it("reads a PDF that `res fetch` is pointed at, and one that is a file, a page range at a time", async () => {
      writeFileSync(
        join(project.home, "attached.pdf"),
        pdfOf(["The first page.", "The second page of the attachment."]),
      );

      const fetched = await project.res(["fetch", site.url("/report.pdf")]);

      const file = await project.res([
        "pdf",
        "../attached.pdf",
        "--pages",
        "2",
      ]);

      const quoted = await project.res([
        "quote",
        "s1",
        "Heat pump installations rose to 1.9 million units",
      ]);

      expect(fetched.stdout).toContain("(pdf, ");
      expect(file.code).toBe(0);

      expect(project.read("sources/s2.md")).toContain(
        "The second page of the attachment.",
      );

      expect(project.read("sources/s2.md")).not.toContain("The first page.");
      expect(quoted.code).toBe(0);
    });

    it("refuses a page that isn't a PDF", async () => {
      const run = await project.res(["pdf", site.url("/article.html")]);

      expect(run.code).toBe(1);
      expect(run.stderr).toContain("isn't a PDF");
    });
  });

  describe.skipIf(!HAS_CHARTS)("chart", () => {
    it("draws a chart of a CSV file's columns and shows it", async () => {
      project.write("data/sales.csv", SALES_CSV);

      const run = await project.res([
        "chart",
        "data/sales.csv",
        "--x",
        "year",
        "--y",
        "heat pumps,gas boilers",
        "--title",
        "Heat pumps overtook gas boilers",
        "--note",
        "Source: Regional Heating Survey",
      ]);

      const bars = await project.res([
        "chart",
        "data/sales.csv",
        "--x",
        "year",
        "--y",
        "heat pumps",
        "--kind",
        "bar",
        "--name",
        "bars",
      ]);

      expect(run).toMatchObject({ code: 0, stderr: "" });
      expect(run.stdout).toContain("view: charts/sales.png");

      expect(run.stdout).toContain(
        "![Heat pumps overtook gas boilers](charts/sales.png)",
      );

      expect(bytes("charts/sales.png").subarray(0, 4)).toEqual(PNG_MAGIC);
      expect(bars.stdout).toContain("view: charts/bars.png");
    });

    it("names the columns a file has when one is missing, and the line of a cell that isn't a number", async () => {
      project.write("data/sales.csv", "year,units\n2023,1.1\n2024,about two\n");

      const missing = await project.res([
        "chart",
        "data/sales.csv",
        "--x",
        "year",
        "--y",
        "sales",
      ]);

      const text = await project.res([
        "chart",
        "data/sales.csv",
        "--x",
        "year",
        "--y",
        "units",
      ]);

      expect(missing.code).toBe(1);

      expect(missing.stderr).toContain(
        "has no column named sales. Its columns: year, units",
      );

      expect(text.code).toBe(1);
      expect(text.stderr).toContain("isn't a number on line 3");
    });
  });

  describe("export", () => {
    beforeEach(async () => {
      await project.res(["fetch", site.url("/article.html")]);
      await project.res(["quote", "s1", LEAD]);
      project.write("report.md", REPORT);
      project.write("data/sales.csv", SALES_CSV);
    });

    it("writes one CSV file out as a dataset, and refuses what isn't a table", async () => {
      project.write(
        "data/uneven.csv",
        "year,units,units\n2023,1.1\n2024,,1.5,2\n",
      );

      project.write("data/header.csv", "year,units\n");

      const [named, uneven, empty, unnamed] = await Promise.all(
        [
          ["data/sales.csv", "--name", "dataset"],
          ["data/uneven.csv"],
          ["data/header.csv"],
          [],
        ].map((args) => project.res(["export", "--to", "csv", ...args])),
      );

      expect(named).toMatchObject({ code: 0, stderr: "" });

      expect(named?.stdout).toContain(
        "Wrote out/dataset.csv, 1 KB: 3 rows of 3 columns.",
      );

      expect(project.read("out/dataset.csv")).toBe(SALES_CSV);
      expect(uneven?.stderr).toContain("The header names units more than once");

      expect(uneven?.stderr).toContain(
        "Row 2, 3 doesn't have the header's 3 cells",
      );

      expect(empty?.stderr).toContain(
        "data/header.csv holds no row of data under its header",
      );

      expect(unnamed?.stderr).toContain("A dataset is one CSV file");
    });

    describe("to a dashboard", () => {
      it("makes one HTML page of figures, charts and tables that loads nothing and runs no script", async () => {
        const run = await exportDashboard();
        const page = project.read("out/dashboard.html");

        expect(run).toMatchObject({ code: 0, stderr: "" });

        expect(run.stdout).toMatch(
          /Wrote out\/dashboard\.html, \d+ KB: 2 figures, 2 charts and 1 table, citing 1 quote\./,
        );

        expect(page).toContain("<h1>Heat pump sales in 2025</h1>");

        expect(page).toContain(
          '<p class="value">1.9 million<sup><a href="#q1">1</a></sup></p>',
        );

        expect(page).toContain("Computed from data/sales.csv");
        expect(page.match(/<svg /g)).toHaveLength(2);
        expect(page.match(/<rect /g)).toHaveLength(6);
        expect(page.match(/<circle /g)).toHaveLength(3);
        expect(page).toContain("<title>gas boilers, 2023: 2.4</title>");
        expect(page).toContain('<td class="num">1.9</td>');
        expect(page).not.toMatch(/<script|<link|<img|<iframe|@import|url\(/i);

        expect(
          [...page.matchAll(/(?:href|src)="([^"]*)"/g)].map(
            ([, address]) => address,
          ),
        ).toEqual(["#q1", site.url("/article.html")]);
      });

      it("lists each quote a figure cites with the source it was read from", async () => {
        await exportDashboard();

        expect(project.read("out/dashboard.html")).toContain(
          `<li id="q1">“${LEAD}” <a href="${site.url("/article.html")}">`,
        );
      });

      it("writes what the spec and the tables say as text, never as markup", async () => {
        project.write(
          "data/hostile.csv",
          'name,units\n"<img src=x onerror=alert(1)>",3\n',
        );

        await exportDashboard({
          title: "<script>alert(1)</script>",
          charts: [
            {
              title: "By name",
              data: "data/hostile.csv",
              x: "name",
              y: ["units"],
            },
          ],
          tables: [
            { title: '"><script>alert(2)</script>', data: "data/hostile.csv" },
          ],
        });

        const page = project.read("out/dashboard.html");

        expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
        expect(page).toContain("&lt;img src=x onerror=alert(1)&gt;");
        expect(page).not.toMatch(/<script|<img/i);
      });

      it("refuses a figure that rests on nothing, a quote that was never recorded, and a column its table lacks", async () => {
        const baseless = await exportDashboard({
          figures: [{ label: "Units sold", value: "1.9 million" }],
        });

        const unrecorded = await exportDashboard({
          figures: [{ label: "Units sold", value: "1.9 million", quote: "q9" }],
        });

        const columnless = await exportDashboard({
          charts: [
            {
              title: "Sales",
              data: "data/sales.csv",
              x: "year",
              y: ["oil boilers"],
            },
          ],
        });

        const wordy = await exportDashboard({
          charts: [
            {
              title: "Sales",
              data: "data/sales.csv",
              x: "heat pumps",
              y: ["year"],
              kind: "pie",
            },
          ],
        });

        expect(baseless.stderr).toContain(
          'The figure "Units sold" rests on nothing',
        );

        expect(unrecorded.stderr).toContain(
          "cites q9, which isn't a recorded quote",
        );

        expect(columnless.stderr).toContain(
          "names oil boilers, and its table's columns are year, heat pumps, gas boilers",
        );

        expect(wordy.stderr).toContain('has "kind": "pie"');

        expect([
          baseless.code,
          unrecorded.code,
          columnless.code,
          wordy.code,
        ]).toEqual([1, 1, 1, 1]);
      });

      it("shows how to write the spec when there is none", async () => {
        const run = await project.res(["export", "--to", "dashboard"]);

        expect(run.code).toBe(1);

        expect(run.stderr).toContain(
          "A dashboard is made from dashboard.json, which doesn't exist yet",
        );

        expect(run.stderr).toContain('"figures": [');
      });
    });

    it.skipIf(!HAS_WORKBOOKS)(
      "makes a workbook from CSV files, with the sources on a last sheet",
      async () => {
        const run = await project.res(["export", "--to", "xlsx"]);

        expect(run).toMatchObject({ code: 0, stderr: "" });
        expect(run.stdout).toContain("Wrote out/report.xlsx");
        expect(run.stdout).toContain("1 sheet of data and one of sources");
        expect(bytes("out/report.xlsx").subarray(0, 2)).toEqual(ZIP_MAGIC);
      },
    );

    it.skipIf(!HAS_WORKBOOKS || !HAS_OFFICE_READER)(
      "writes numbers as numbers and lists every source",
      async () => {
        await project.res([
          "export",
          "--to",
          "xlsx",
          "data/sales.csv",
          "--name",
          "sales",
        ]);

        await project.res(["read", "out/sales.xlsx"]);

        const read = project.read("sources/s2.md");

        expect(read).toContain("## sales");
        expect(read).toContain("| 2025 | 1.9 | 1.7 |");
        expect(read).toContain("## Sources");
        expect(read).toContain(site.url("/article.html"));
      },
    );

    it.skipIf(!HAS_PANDOC)(
      "makes a Word file and one HTML page from the report, citations as footnotes",
      async () => {
        const word = await project.res(["export", "--to", "docx"]);

        const page = await project.res([
          "export",
          "--to",
          "html",
          "--name",
          "findings",
        ]);

        const html = project.read("out/findings.html");

        expect(word).toMatchObject({ code: 0, stderr: "" });
        expect(bytes("out/report.docx").subarray(0, 2)).toEqual(ZIP_MAGIC);
        expect(page.code).toBe(0);
        expect(html).toContain("<title>Heat pump sales in 2025</title>");

        expect(html).toContain(
          "Sales of air-source heat pumps reached 1.9 million units across the region in 2025",
        );

        expect(html).toContain("<table");
        expect(html).not.toContain('rel="stylesheet"');
      },
    );

    it.skipIf(!HAS_PANDOC)(
      "makes slides from slides.md, and asks for it when it is missing",
      async () => {
        const missing = await project.res(["export", "--to", "pptx"]);

        project.write(
          "slides.md",
          "# Heat pump sales in 2025\n\n## Heat pumps overtook gas boilers\n\n- 1.9 million units in 2025[^q1]\n",
        );

        const run = await project.res(["export", "--to", "pptx"]);

        expect(missing.code).toBe(1);
        expect(missing.stderr).toContain("Slides are made from slides.md");
        expect(run.code).toBe(0);
        expect(bytes("out/slides.pptx").subarray(0, 2)).toEqual(ZIP_MAGIC);
      },
    );

    it.skipIf(!HAS_TYPST)("makes a PDF from the report", async () => {
      const run = await project.res(["export", "--to", "pdf"]);

      expect(run).toMatchObject({ code: 0, stderr: "" });
      expect(bytes("out/report.pdf").subarray(0, 5).toString()).toBe("%PDF-");
    });

    it.skipIf(!HAS_TYPST || !HAS_PDF_READER)(
      "carries the citations into the PDF",
      async () => {
        await project.res(["export", "--to", "pdf"]);
        await project.res(["pdf", "out/report.pdf"]);

        expect(project.read("sources/s2.md").replace(/\s+/g, " ")).toContain(
          "heat pumps reached 1.9 million units across the region in 2025",
        );
      },
    );
  });

  describe.skipIf(!HAS_BROWSER)("browse", () => {
    it(
      "runs a script against a browser and saves what it reaches",
      { timeout: BROWSER_TIMEOUT_MS },
      async () => {
        project.write(
          "pricing.py",
          `def run(page, res):\n    page.goto("${site.url("/app.html")}")\n    page.click("#more")\n` +
            '    page.wait_for_selector("#enterprise")\n    res.save(page)\n    res.shot(page, "pricing")\n',
        );

        const run = await project.res(["browse", "pricing.py"]);
        const saved = project.read("sources/s1.md");

        expect(run).toMatchObject({ code: 0, stderr: "" });
        expect(run.stdout).toContain("view: browse/pricing.png");
        expect(saved).toContain("kind: browse");

        expect(saved).toContain(
          "The Enterprise plan starts at $4,000 per month",
        );

        expect(bytes("browse/pricing.png").subarray(0, 4)).toEqual(PNG_MAGIC);
      },
    );

    it(
      "reads a page that builds itself with scripts",
      { timeout: BROWSER_TIMEOUT_MS },
      async () => {
        const run = await project.res([
          "fetch",
          "--browser",
          site.url("/app.html"),
        ]);

        expect(run.code).toBe(0);

        expect(project.read("sources/s1.md")).toContain(
          "The Team plan costs $49 per seat each month",
        );
      },
    );

    it(
      "names the script's own line when it fails, and shows the page as it stood",
      { timeout: BROWSER_TIMEOUT_MS },
      async () => {
        project.write(
          "broken.py",
          `def run(page, res):\n    page.goto("${site.url("/app.html")}")\n    page.click("#missing")\n`,
        );

        const run = await project.res([
          "browse",
          "broken.py",
          "--timeout",
          "1",
        ]);

        expect(run.code).toBe(1);
        expect(run.stderr).toContain('line 3: page.click("#missing")');
        expect(run.stderr).toContain("Timeout 1000ms exceeded");
        expect(run.stdout).toContain("view: browse/error.png");

        expect(existsSync(join(project.project, "sources/index.json"))).toBe(
          false,
        );
      },
    );
  });

  describe("browse scripts", () => {
    it("refuses a script that doesn't load or defines no run function, before any browser starts", async () => {
      project.write("syntax.py", "def run(page, res)\n    pass\n");
      project.write("empty.py", "pages = []\n");

      const syntax = await project.res(["browse", "syntax.py"]);
      const empty = await project.res(["browse", "empty.py"]);
      const missing = await project.res(["browse", "nowhere.py"]);

      expect(syntax.code).toBe(1);
      expect(syntax.stderr).toContain("syntax.py couldn't be loaded");
      expect(syntax.stderr).toContain("SyntaxError");
      expect(empty.stderr).toContain("empty.py must define `run(page, res)`");
      expect(missing.stderr).toContain("There is no script at nowhere.py");
    });
  });

  describe("without the template's packages", () => {
    it("says which package a command needs instead of crashing", async () => {
      project.write("data/sales.csv", SALES_CSV);

      const runs = await Promise.all([
        HAS_CHARTS
          ? undefined
          : project.res([
              "chart",
              "data/sales.csv",
              "--x",
              "year",
              "--y",
              "heat pumps",
            ]),
        HAS_PDF_READER
          ? undefined
          : project.res(["pdf", site.url("/report.pdf")]),
        HAS_WORKBOOKS ? undefined : project.res(["export", "--to", "xlsx"]),
        HAS_PANDOC
          ? undefined
          : project.res(["export", "--to", "docx", "data/sales.csv"]),
      ]);

      for (const run of runs.filter((result) => result !== undefined)) {
        expect(run.code).toBe(1);
        expect(run.stderr).toMatch(/^error: .* isn't installed here$/m);
      }
    });
  });
});

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SEARCH_LOG_FILE, WORKSPACE_DIR } from "../src/sandbox/constants.js";
import { billedSearches } from "../src/sandbox/utils.js";
import {
  fixture,
  fixtureSite,
  HAS_PYTHON,
  PYTHON,
  resProject,
} from "./resFakes.js";
import type { FixtureSite, ResProject } from "./types.js";

const LEAD =
  "Sales of air-source heat pumps reached 1.9 million units across the region in 2025";

const GRID =
  "Distribution networks sized for gas may limit electrification of heating in dense urban areas.";

const PASSAGES = [
  "overtaking gas boilers for the first time",
  "a combination of subsidies and falling unit prices",
  "Northern districts recorded growth of 42% year on year",
  "the south grew by only 8%",
  "Analysts caution that grid capacity, not demand",
  "The survey covered 14,200 households and 310 installers",
  "conducted between September and November 2025",
  "commissioned by the regional energy agency",
];

const SEARCH_LOG = relative(WORKSPACE_DIR, SEARCH_LOG_FILE);

const zipOf = (path: string, entries: Record<string, string>) =>
  execFileSync(PYTHON, [
    "-c",
    "import json, sys, zipfile\n" +
      "with zipfile.ZipFile(sys.argv[1], 'w') as archive:\n" +
      "    for name, text in json.loads(sys.argv[2]).items():\n" +
      "        archive.writestr(name, text)",
    path,
    JSON.stringify(entries),
  ]);

describe.skipIf(!HAS_PYTHON)("res", () => {
  let site: FixtureSite;
  let project: ResProject;

  const searchResults = () => ({
    requestId: "request-1",
    results: [
      {
        id: "a",
        title: "Heat pumps outsold gas boilers in 2025",
        url: site.url("/article.html"),
        publishedDate: "2026-01-14T00:00:00.000Z",
        text: `${LEAD}.`,
      },
      {
        id: "b",
        title: "Grid capacity report",
        url: "https://grid.example.org/capacity",
        text: GRID,
      },
      {
        id: "c",
        title: "A page with no text",
        url: "https://empty.example.org/",
      },
    ],
  });

  const search = (args: string[] = [], env: Record<string, string> = {}) =>
    project.res(["search", "heat pump sales 2025", ...args], {
      RES_SEARCH_URL: site.url("/search"),
      ...env,
    });

  const searchLog = () => readFileSync(join(project.home, SEARCH_LOG), "utf8");

  const index = () =>
    JSON.parse(project.read("sources/index.json")) as {
      sources: Array<Record<string, string>>;
    };

  const quotes = () =>
    JSON.parse(project.read("sources/quotes.json")) as {
      quotes: Array<{
        id: string;
        source: string;
        text: string;
        recorded: string;
      }>;
    };

  const extractor = (pattern = "reached") =>
    [
      "import json",
      "import re",
      "",
      "",
      "def extract(read):",
      `    page = read("${site.url("/article.html")}")`,
      `    api = json.loads(read.raw("${site.url("/works")}"))`,
      "",
      `    return {"units_millions": float(re.search(r"${pattern} ([0-9.]+) million", page).group(1)), "title": api["title"]}`,
      "",
    ].join("\n");

  beforeAll(async () => {
    site = await fixtureSite({});
  });

  afterAll(() => site.close());

  beforeEach(() => {
    project = resProject();
    site.seen.length = 0;
    site.pages.clear();

    site.pages.set("/article.html", {
      type: "text/html; charset=utf-8",
      body: fixture("article.html"),
    });

    site.pages.set("/search", {
      type: "application/json",
      body: JSON.stringify(searchResults()),
    });
  });

  describe("fetch", () => {
    it("saves a page's text as a markdown source and lists it in the index", async () => {
      const run = await project.res(["fetch", site.url("/article.html")]);
      const saved = project.read("sources/s1.md");

      expect(run).toMatchObject({ code: 0, stderr: "" });

      expect(run.stdout).toContain(
        "s1  Heat pumps outsold gas boilers in 2025",
      );

      expect(run.stdout).toContain("-> sources/s1.md");

      expect(saved).toMatch(
        /^---\nid: s1\nurl: http:\/\/127\.0\.0\.1:\d+\/article\.html\n/,
      );

      expect(saved).toContain("# Heat pumps outsold gas boilers in 2025");

      expect(saved).toContain(
        "[Regional Heating Survey](https://stats.example.org/heating-2025)",
      );

      expect(saved).toContain("| 2025 | 1.9 |");
      expect(saved).not.toContain("do not keep me");
      expect(saved).not.toContain("About the review");

      expect(index().sources).toMatchObject([
        {
          id: "s1",
          url: site.url("/article.html"),
          kind: "page",
          file: "sources/s1.md",
        },
      ]);
    });

    it("keeps one source per address, however often it is read", async () => {
      await project.res(["fetch", site.url("/article.html")]);

      await project.res([
        "fetch",
        `${site.url("/article.html")}#regional-differences`,
      ]);

      expect(index().sources).toHaveLength(1);
    });

    it("keeps a source as it was saved when a later read no longer holds what was quoted from it", async () => {
      await project.res(["fetch", site.url("/article.html")]);
      await project.res(["quote", "s1", LEAD]);

      site.pages.set("/article.html", {
        type: "text/html",
        body: "<html><body><p>This page has moved to a new address, and its earlier text is no longer here.</p></body></html>",
      });

      const run = await project.res(["fetch", site.url("/article.html")]);

      expect(run.code).toBe(0);

      expect(run.stdout).toContain(
        "Kept s1 as it was saved, since q1 quote text this read doesn't hold.",
      );

      expect(project.read("sources/s1.md")).toContain("1.9 million units");
    });

    it("says what went wrong instead of saving a source", async () => {
      const missing = await project.res(["fetch", site.url("/gone.html")]);
      const local = await project.res(["fetch", "file:///etc/passwd"]);

      expect(missing).toMatchObject({ code: 1, stdout: "" });
      expect(missing.stderr).toContain("answered 404");
      expect(local.code).toBe(1);
      expect(local.stderr).toContain("isn't a web address");

      expect(existsSync(join(project.project, "sources/index.json"))).toBe(
        false,
      );
    });

    it("saves what an API answers as it stands, at an address that holds a space", async () => {
      site.pages.set("/works", {
        type: "application/json; charset=utf-8",
        body: '{"results": [{"title": "Heat pump sales in 2025", "is_retracted": false}]}',
      });

      const run = await project.res([
        "fetch",
        site.url('/works?search=heat pump "sales"&per_page=5'),
      ]);

      expect(run).toMatchObject({ code: 0, stderr: "" });

      expect(run.stdout).toContain(
        "/works?search=heat%20pump%20%22sales%22&per_page=5",
      );

      expect(project.read("sources/s1.md")).toContain(
        '"title": "Heat pump sales in 2025"',
      );
    });

    it("points at the browser when a page holds little text", async () => {
      site.pages.set("/app.html", {
        type: "text/html",
        body: fixture("app.html"),
      });

      const run = await project.res(["fetch", site.url("/app.html")]);

      expect(run.code).toBe(0);

      expect(run.stdout).toContain(
        `res fetch --browser ${site.url("/app.html")}`,
      );
    });
  });

  describe("extract", () => {
    beforeEach(() => {
      site.pages.set("/works", {
        type: "application/json",
        body: '{"title": "Heat pump sales in 2025"}',
      });
    });

    it("runs a stored script and writes the values it returns, saving no source", async () => {
      project.write("extract.py", extractor());

      const run = await project.res(["extract", "extract.py"]);

      expect(run).toMatchObject({ code: 0, stderr: "" });

      expect(JSON.parse(project.read("values.json"))).toEqual({
        units_millions: 1.9,
        title: "Heat pump sales in 2025",
      });

      expect(run.stdout).toContain("Wrote values.json: 2 values.");

      expect(existsSync(join(project.project, "sources/index.json"))).toBe(
        false,
      );
    });

    it("gives the same values when the pages haven't changed, and other values once they have", async () => {
      project.write("extract.py", extractor());

      await project.res(["extract", "extract.py"]);
      await project.res(["extract", "extract.py", "--out", "again.json"]);

      site.pages.set("/article.html", {
        type: "text/html; charset=utf-8",
        body: fixture("article.html").replaceAll("1.9 million", "2.4 million"),
      });

      await project.res(["extract", "extract.py", "--out", "later.json"]);

      expect(project.read("again.json")).toBe(project.read("values.json"));

      expect(JSON.parse(project.read("later.json"))).toMatchObject({
        units_millions: 2.4,
      });
    });

    it("names the script's own line when it fails, and writes nothing", async () => {
      project.write("extract.py", extractor("sold"));

      const run = await project.res(["extract", "extract.py"]);

      expect(run.code).toBe(1);
      expect(run.stderr).toContain("extract.py failed:");
      expect(run.stderr).toContain("line 9: return {");
      expect(run.stderr).toContain("AttributeError");
      expect(existsSync(join(project.project, "values.json"))).toBe(false);
    });

    it("refuses what isn't a JSON object of values, and a value that came back empty", async () => {
      project.write("list.py", "def extract(read):\n    return [1, 2]\n");

      project.write(
        "set.py",
        'def extract(read):\n    return {"prices": {1.5, 2.5}}\n',
      );

      project.write(
        "empty.py",
        'def extract(read):\n    return {"price": None, "stock": "in stock"}\n',
      );

      project.write("none.py", "VALUES = {}\n");

      const [list, set, empty, none] = await Promise.all(
        ["list.py", "set.py", "empty.py", "none.py"].map((script) =>
          project.res(["extract", script]),
        ),
      );

      expect(list?.stderr).toContain("must return a JSON object");

      expect(set?.stderr).toContain(
        "The result.prices is a set, which JSON can't carry",
      );

      expect(empty).toMatchObject({ code: 1 });
      expect(empty?.stderr).toContain("empty.py returned nothing for price.");
      expect(existsSync(join(project.project, "values.json"))).toBe(false);
      expect(none?.stderr).toContain("none.py must define `extract(read)`");
    });
  });

  describe("search", () => {
    it("sends the search without a key, since the sandbox never holds one", async () => {
      const run = await search([
        "--num",
        "3",
        "--since",
        "2025-01-01",
        "--domain",
        "example.org",
      ]);

      const [request] = site.seen;

      expect(run.code).toBe(0);
      expect(request).toMatchObject({ method: "POST", path: "/search" });
      expect(Object.keys(request?.headers ?? {})).not.toContain("x-api-key");

      expect(Object.keys(request?.headers ?? {})).not.toContain(
        "authorization",
      );

      expect(JSON.parse(request?.body ?? "{}")).toEqual({
        query: "heat pump sales 2025",
        type: "auto",
        numResults: 3,
        contents: { text: { maxCharacters: 12000 } },
        includeDomains: ["example.org"],
        startPublishedDate: "2025-01-01T00:00:00.000Z",
      });
    });

    it("never reads a key from its environment", async () => {
      await search([], { EXA_API_KEY: "exa-secret", X_API_KEY: "exa-secret" });

      expect(JSON.stringify(site.seen)).not.toContain("exa-secret");
    });

    it("saves each result's text as a source and records the search", async () => {
      const run = await search();

      const record = JSON.parse(
        project.read("sources/searches/001-heat-pump-sales-2025.json"),
      ) as Record<string, unknown>;

      expect(run.stdout).toContain(
        "s1  Heat pumps outsold gas boilers in 2025",
      );

      expect(run.stdout).toContain("s2  Grid capacity report");

      expect(run.stdout).toContain(
        "no text came back: read it with `res fetch`",
      );

      expect(run.stdout).toContain(
        '2 sources from "heat pump sales 2025", recorded in sources/searches/001-heat-pump-sales-2025.json.',
      );

      expect(project.read("sources/s2.md")).toContain(GRID);

      expect(index().sources).toMatchObject([
        { id: "s1", kind: "search", published: "2026-01-14T00:00:00.000Z" },
        { id: "s2", kind: "search" },
      ]);

      expect(record).toMatchObject({
        query: "heat pump sales 2025",
        results: [
          { source: "s1", url: site.url("/article.html") },
          { source: "s2", url: "https://grid.example.org/capacity" },
        ],
      });
    });

    it("leaves a page that was read in full as it is, since a result is only an excerpt", async () => {
      await project.res(["fetch", site.url("/article.html")]);

      const run = await search();

      expect(run.stdout).toContain("Already saved as s1, which was kept");

      expect(project.read("sources/s1.md")).toContain(
        "The survey covered 14,200 households",
      );

      expect(index().sources.map(({ id, kind }) => `${id} ${kind}`)).toEqual([
        "s1 page",
        "s2 search",
      ]);
    });

    it("replaces a search excerpt with the whole page once it is fetched", async () => {
      await search();
      await project.res(["quote", "s1", LEAD]);
      await project.res(["fetch", site.url("/article.html")]);

      expect(project.read("sources/s1.md")).toContain(
        "The survey covered 14,200 households",
      );

      expect(index().sources.map(({ id, kind }) => `${id} ${kind}`)).toEqual([
        "s1 page",
        "s2 search",
      ]);
    });

    it("asks for no more results than the one price a search is billed at covers", async () => {
      await search(["--num", "25"]);

      expect(JSON.parse(site.seen[0]?.body ?? "{}")).toMatchObject({
        type: "auto",
        numResults: 10,
      });
    });

    it("logs each search outside the project, where the host counts what to bill and a packed project leaves it behind", async () => {
      await search();

      const run = await search();

      const entries = searchLog()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);

      expect(entries).toMatchObject([
        { search: 1, query: "heat pump sales 2025" },
        { search: 2, query: "heat pump sales 2025" },
      ]);

      expect(billedSearches(searchLog())).toBe(2);
      expect(run.stdout).toContain("18 of this task's 20 searches are left.");

      expect(relative(project.project, join(project.home, SEARCH_LOG))).toMatch(
        /^\.\./,
      );
    });

    it("takes a search the provider didn't answer back off what the task is billed for", async () => {
      site.pages.set("/search", {
        status: 500,
        type: "application/json",
        body: '{"error":"Try again"}',
      });

      const failed = await search([], { RES_MAX_SEARCHES: "1" });

      site.pages.set("/search", {
        type: "application/json",
        body: JSON.stringify(searchResults()),
      });

      const retried = await search([], { RES_MAX_SEARCHES: "1" });

      expect(failed.code).toBe(1);
      expect(retried).toMatchObject({ code: 0 });

      expect(retried.stdout).toContain(
        "That was the last of this task's 1 searches.",
      );

      expect(billedSearches(searchLog())).toBe(1);
    });

    it("refuses a search once the task's searches are used up, without sending it", async () => {
      await search([], { RES_MAX_SEARCHES: "1" });

      const refused = await search([], { RES_MAX_SEARCHES: "1" });

      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("This task's 1 searches are used up");
      expect(site.seen).toHaveLength(1);
      expect(billedSearches(searchLog())).toBe(1);
    });

    it("says a refused key can't be fixed from inside the sandbox", async () => {
      site.pages.set("/search", {
        status: 401,
        type: "application/json",
        body: '{"error":"Invalid API key"}',
      });

      const run = await search();

      expect(run.code).toBe(1);
      expect(run.stderr).toContain("Its key is added outside this sandbox");
    });
  });

  describe("quote", () => {
    beforeEach(async () => {
      await project.res(["fetch", site.url("/article.html")]);
    });

    it("records a span of a saved source and prints the id to cite", async () => {
      const run = await project.res(["quote", "s1", LEAD]);

      expect(run).toMatchObject({ code: 0, stderr: "" });
      expect(run.stdout).toContain(`q1  s1  "${LEAD}"`);
      expect(run.stdout).toContain("Cite it as [^q1]");

      expect(quotes().quotes).toMatchObject([
        { id: "q1", source: "s1", text: LEAD },
      ]);
    });

    it("sets aside case, spacing, quotation marks, dashes and markdown when matching", async () => {
      const run = await project.res([
        "quote",
        "s1",
        'driven by "a combination of   subsidies and FALLING unit prices" - a trend the survey\'s authors',
      ]);

      const linked = await project.res([
        "quote",
        "s1",
        "according to the Regional Heating Survey",
      ]);

      expect(run.code).toBe(0);

      expect(quotes().quotes[0]?.text).toBe(
        "driven by “a combination of subsidies and falling unit prices” — a trend the survey’s authors",
      );

      expect(linked.code).toBe(0);
    });

    it("gives a quote recorded twice the same id", async () => {
      await project.res(["quote", "s1", LEAD]);

      const again = await project.res(["quote", "s1", LEAD.toUpperCase()]);

      expect(again.stdout).toContain("q1  s1");
      expect(quotes().quotes).toHaveLength(1);
    });

    it("refuses text the source doesn't hold, and shows the nearest passage it does", async () => {
      const run = await project.res([
        "quote",
        "s1",
        "Sales of air-source heat pumps reached 2.9 million units across the region in 2025",
      ]);

      expect(run).toMatchObject({ code: 1, stdout: "" });
      expect(run.stderr).toContain("s1 doesn't hold that text");
      expect(run.stderr).toContain("reached 1.9 million units");

      expect(existsSync(join(project.project, "sources/quotes.json"))).toBe(
        false,
      );
    });

    it("refuses a quote too short to check, and a source that isn't saved", async () => {
      const short = await project.res(["quote", "s1", "1.9 million"]);
      const unknown = await project.res(["quote", "s7", LEAD]);

      expect(short.code).toBe(1);
      expect(short.stderr).toContain("too short to be checked");
      expect(unknown.code).toBe(1);

      expect(unknown.stderr).toContain(
        "There is no source named s7. Sources: s1.",
      );
    });

    it("refuses a source that was edited after it was saved", async () => {
      project.write(
        "sources/s1.md",
        project.read("sources/s1.md").replace("1.9 million", "2.9 million"),
      );

      const run = await project.res([
        "quote",
        "s1",
        "heat pumps reached 2.9 million units across the region",
      ]);

      expect(run.code).toBe(1);

      expect(run.stderr).toContain(
        "sources/s1.md was changed after it was saved",
      );
    });

    it("keeps every quote when researchers record them side by side", async () => {
      const runs = await Promise.all(
        PASSAGES.map((passage) => project.res(["quote", "s1", passage])),
      );

      expect(runs.map(({ code }) => code)).toEqual(PASSAGES.map(() => 0));

      expect(
        quotes()
          .quotes.map(({ id }) => id)
          .toSorted(),
      ).toEqual(PASSAGES.map((_, at) => `q${at + 1}`).toSorted());

      expect(new Set(quotes().quotes.map(({ text }) => text)).size).toBe(
        PASSAGES.length,
      );
    });
  });

  describe("cite", () => {
    beforeEach(async () => {
      await project.res(["fetch", site.url("/article.html")]);
      await project.res(["quote", "s1", LEAD]);
      await project.res(["quote", "s1", PASSAGES[0] ?? ""]);
    });

    it("passes a report whose every citation is a recorded quote", async () => {
      project.write(
        "report.md",
        `# Heat pumps\n\nSales reached 1.9 million units.[^q1] That was a first.[^q2] See ${site.url("/article.html")}.\n\n` +
          "```\n[^q99] and https://nowhere.example.com sit in code, which isn't checked\n```\n",
      );

      const run = await project.res(["cite", "check"]);

      expect(run).toMatchObject({ code: 0, stderr: "" });

      expect(run.stdout).toContain(
        "Citations hold in report.md: 2 citations of 2 quotes from 1 source.",
      );

      expect(JSON.parse(project.read("out/cite-check.json"))).toMatchObject({
        file: "report.md",
        ok: true,
        citations: 2,
        sources: ["s1"],
        problems: [],
      });
    });

    it("with --since, fails a report that cites only what was recorded before then, and passes one that cites nothing", async () => {
      project.write(
        "report.md",
        "# Heat pumps\n\nSales reached 1.9 million units.[^q1]\n",
      );

      project.write(
        "quiet.md",
        "# Heat pumps\n\nNothing changed since the last brief.\n",
      );

      const [stale, fresh, quiet, misdated] = await Promise.all(
        [
          ["report.md", "--since", "2999-01-01T00:00:00Z"],
          ["report.md", "--since", "2000-01-01T00:00:00Z"],
          ["quiet.md", "--allow-none", "--since", "2999-01-01T00:00:00Z"],
          ["report.md", "--since", "last week"],
        ].map((args) => project.res(["cite", "check", ...args])),
      );

      expect(stale?.code).toBe(1);

      expect(stale?.stdout).toContain(
        "Every citation is of a quote recorded before 2999-01-01T00:00:00Z, so nothing cited here was found since",
      );

      expect(fresh).toMatchObject({ code: 0, stderr: "" });
      expect(quiet).toMatchObject({ code: 0, stderr: "" });

      expect(misdated?.stderr).toContain(
        "--since takes a time as `res` writes it",
      );
    });

    it("fails on a citation that was never recorded, a footnote written by hand and an address that isn't a source", async () => {
      project.write(
        "report.md",
        "# Heat pumps\n\nSales reached 1.9 million units.[^q1] Prices fell by half.[^q9] So did costs.[^1]\n\n" +
          "See https://unsaved.example.com/page for more.\n\n[^1]: A made-up footnote.\n",
      );

      const run = await project.res(["cite", "check"]);

      expect(run.code).toBe(1);
      expect(run.stdout).toContain("4 citation problems in report.md:");
      expect(run.stdout).toContain("line 3: [^q9] isn't a recorded quote");
      expect(run.stdout).toContain("line 3: [^1] isn't a recorded quote");

      expect(run.stdout).toContain(
        "line 5: https://unsaved.example.com/page isn't a saved source",
      );

      expect(run.stdout).toContain("line 7: a footnote is written out by hand");

      expect(JSON.parse(project.read("out/cite-check.json"))).toMatchObject({
        ok: false,
      });
    });

    it("fails a report that cites nothing, unless the file may cite nothing", async () => {
      project.write(
        "report.md",
        "# Heat pumps\n\nSales reached 1.9 million units.\n",
      );

      project.write(
        "notes/a/notes.md",
        "Nothing was found on this question.\n",
      );

      const report = await project.res(["cite", "check"]);

      const notes = await project.res([
        "cite",
        "check",
        "notes/a/notes.md",
        "--allow-none",
      ]);

      expect(report.code).toBe(1);
      expect(report.stdout).toContain("Nothing is cited");
      expect(notes.code).toBe(0);
    });

    it("fails when a cited source no longer holds the quote or was changed after it was saved", async () => {
      project.write("report.md", "Sales reached 1.9 million units.[^q1]\n");

      project.write(
        "sources/s1.md",
        project.read("sources/s1.md").replace("1.9 million", "2.9 million"),
      );

      const run = await project.res(["cite", "check"]);

      expect(run.code).toBe(1);

      expect(run.stdout).toContain(
        "[^q1]: sources/s1.md was changed after it was saved",
      );
    });

    it("fails when there is no report to check", async () => {
      const run = await project.res(["cite", "check"]);

      expect(run.code).toBe(1);
      expect(run.stderr).toContain("report.md doesn't exist yet");
    });

    it("writes the report out with each quote as a footnote and the sources listed", async () => {
      project.write(
        "report.md",
        "# Heat pumps\n\nSales reached 1.9 million units.[^q1] Prices fell.[^q9]\n\n[^9]: By hand.\n",
      );

      const run = await project.res(["cite", "render"]);
      const rendered = project.read("out/report.md");

      expect(run.stdout).toContain(
        "Wrote out/report.md, marking 1 citation that didn't stand as unverified.",
      );

      expect(rendered).toContain(
        "Sales reached 1.9 million units.[^q1] Prices fell. [citation not verified]",
      );

      expect(rendered).toContain(
        `## Sources\n\n- [Heat pumps outsold gas boilers in 2025`,
      );

      expect(rendered).toMatch(
        /\[\^q1\]: “Sales of air-source heat pumps reached 1\.9 million units across the region in 2025” \(\[Heat pumps[^\]]*\]\(http:\/\/127\.0\.0\.1:\d+\/article\.html\)\)/,
      );

      expect(rendered).not.toContain("By hand");
      expect(rendered).not.toContain("[^q2]:");
    });

    it("prints a rendered file instead of writing it when asked", async () => {
      project.write(
        "notes/a/notes.md",
        "Sales reached 1.9 million units.[^q1]\n",
      );

      const run = await project.res([
        "cite",
        "render",
        "notes/a/notes.md",
        "--out",
        "-",
      ]);

      expect(run.stdout).toContain("[^q1]: “Sales of air-source heat pumps");
      expect(existsSync(join(project.project, "out/report.md"))).toBe(false);
    });
  });

  describe("pack", () => {
    beforeEach(async () => {
      await project.res(["fetch", site.url("/article.html")]);
      await project.res(["quote", "s1", LEAD]);

      project.write(
        "report.md",
        "# Heat pumps\n\nSales reached 1.9 million units.[^q1]\n",
      );

      project.write(
        "ledger.json",
        JSON.stringify({
          rows: [
            {
              id: "r1",
              text: "How many heat pumps were sold in 2025?",
              verdict: "pass",
              note: null,
            },
          ],
        }),
      );

      project.write(
        "notes/a/notes.md",
        "Sales reached 1.9 million units.[^q1]\n",
      );

      project.write(
        "out/report.pdf",
        "an export, which is made again from the report",
      );
    });

    it("packs the project so another task can pick the research up, citations intact", async () => {
      const packed = await project.res(["pack"]);
      const later = resProject();

      const unpacked = await later.res([
        "unpack",
        join(project.project, "out/research-project.zip"),
      ]);

      const check = await later.res(["cite", "check"]);

      expect(packed.stdout).toMatch(
        /Packed \d+ files into out\/research-project\.zip/,
      );

      expect(unpacked.code).toBe(0);
      expect(unpacked.stdout).toContain("Ledger: 1 row");

      expect(unpacked.stdout).toContain(
        "r1 [pass] How many heat pumps were sold in 2025?",
      );

      expect(unpacked.stdout).toContain("Sources: 1 saved, 1 quote recorded");
      expect(unpacked.stdout).toContain("Notes: notes/a/notes.md");
      expect(later.read("report.md")).toContain("[^q1]");
      expect(existsSync(join(later.project, "out/report.pdf"))).toBe(false);
      expect(check.code).toBe(0);
    });

    it("refuses a file it didn't pack, and one packed by another version", async () => {
      const other = join(project.home, "other.zip");
      const old = join(project.home, "old.zip");

      zipOf(other, { "report.md": "# Someone else's" });
      zipOf(old, { "research-project.json": JSON.stringify({ version: 0 }) });
      writeFileSync(join(project.home, "text.zip"), "not a zip");

      const runs = await Promise.all(
        [other, old, join(project.home, "text.zip")].map((path) =>
          resProject().res(["unpack", path]),
        ),
      );

      expect(runs.map(({ code }) => code)).toEqual([1, 1, 1]);
      expect(runs[0]?.stderr).toContain("isn't a project packed by `res pack`");
      expect(runs[1]?.stderr).toContain("packed by another version");
      expect(runs[2]?.stderr).toContain("isn't a project packed by `res pack`");
    });

    it("writes nothing from a pack that reaches outside the project", async () => {
      const later = resProject();
      const hostile = join(later.home, "hostile.zip");

      zipOf(hostile, {
        "research-project.json": JSON.stringify({ version: 1 }),
        "notes/a/notes.md": "fine",
        "../escaped.md": "outside",
        [join(later.home, "absolute.md")]: "outside",
      });

      const run = await later.res(["unpack", hostile]);

      expect(run.code).toBe(1);
      expect(run.stderr).toContain("holds a file outside itself");
      expect(existsSync(join(later.home, "escaped.md"))).toBe(false);
      expect(existsSync(join(later.home, "absolute.md"))).toBe(false);
      expect(existsSync(join(later.project, "notes/a/notes.md"))).toBe(false);
    });
  });

  describe("status", () => {
    it("says where the research stands", async () => {
      await project.res(["fetch", site.url("/article.html")]);
      await project.res(["quote", "s1", LEAD]);
      project.write("brief.md", "How many heat pumps were sold in 2025?\n");

      project.write(
        "ledger.json",
        JSON.stringify({
          rows: [
            {
              id: "r1",
              text: "Units sold in 2025",
              verdict: "fail",
              note: "Unsupported: no source",
            },
          ],
        }),
      );

      project.write("report.md", "Sales reached 1.9 million units.[^q1]\n");

      const run = await project.res(["status"]);
      const listed = await project.res(["sources", "--find", "households"]);

      expect(run.stdout).toContain("Brief: brief.md");

      expect(run.stdout).toContain(
        "r1 [fail] Units sold in 2025; note: Unsupported: no source",
      );

      expect(run.stdout).toContain("Sources: 1 saved, 1 quote recorded");
      expect(run.stdout).toContain("Report: report.md, 5 words, 1 citation");

      expect(listed.stdout).toContain(
        "s1  Heat pumps outsold gas boilers in 2025",
      );

      expect(listed.stdout).toContain("1 of 1 source.");
    });
  });
});

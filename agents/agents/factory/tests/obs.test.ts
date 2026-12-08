import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEPLOY_AT,
  ERROR_LINE,
  ERROR_ONSET,
  LATENCY_ONSET,
  STACK_TRACE,
  writeIncidentEvidence,
} from "./evidence.js";

const OBS = fileURLToPath(new URL("../template/obs/obs.py", import.meta.url));

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47];

const python = (args: string[], cwd?: string, input?: string) =>
  spawnSync("python3", args, {
    cwd,
    input,
    encoding: "utf8",
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });

const hasPython = python(["--version"]).status === 0;

const hasModule = (name: string) =>
  hasPython && python(["-c", `import ${name}`]).status === 0;

let directory: string;

const obs = (args: string[], input?: string) => {
  const { status, stdout, stderr } = python([OBS, ...args], directory, input);

  return { status, stdout, stderr };
};

const obsJson = (args: string[], input?: string) => {
  const { status, stdout, stderr } = obs([...args, "--json"], input);

  expect(stderr).toBe("");
  expect(status).toBe(0);

  return JSON.parse(stdout);
};

describe.skipIf(!hasPython)("obs", () => {
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "obs-"));

    await writeIncidentEvidence(directory);
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  describe("timeline", () => {
    it("merges logs, alerts, deploys and Sentry events, oldest first", () => {
      const { stdout } = obs([
        "timeline",
        "--from",
        "2026-11-18T05:17:00Z",
        "--to",
        "2026-11-18T05:25:00Z",
        "--bucket",
        "60",
      ]);

      const rows = stdout.trim().split("\n");
      const kinds = rows.map((row) => row.split(/\s+/)[1]);
      const deploy = rows.findIndex((row) => row.includes("checkout@4.2.1"));
      const firstError = rows.findIndex((row) => row.includes(ERROR_LINE));

      expect(rows[0]).toMatch(
        /^2026-11-18T05:17:00Z {2}logs {4}3 lines, 0 errors$/,
      );

      expect(new Set(kinds)).toEqual(
        new Set(["logs", "deploy", "errors", "alert"]),
      );

      expect(deploy).toBeGreaterThan(0);
      expect(firstError).toBeGreaterThan(deploy);
      expect(rows[firstError]).toContain("5 lines, 2 errors; most common:");

      expect(rows.map((row) => row.slice(0, 20))).toEqual(
        rows.map((row) => row.slice(0, 20)).toSorted(),
      );
    });

    it("lists the matching log lines themselves, and writes every row to a file", async () => {
      const { stdout } = obs([
        "timeline",
        "--lines",
        "--level",
        "error",
        "--limit",
        "2",
        "--json",
        "--out",
        "evidence/timeline.jsonl",
      ]);

      const [first, second, more, wrote] = stdout.trim().split("\n");

      expect(JSON.parse(first!)).toEqual({
        time: "2026-11-18T03:10:00Z",
        kind: "deploy",
        detail: "checkout@4.2.0 production",
      });

      expect(JSON.parse(second!).kind).toBe("deploy");
      expect(more).toMatch(/^\[\d+ more rows/);
      expect(wrote).toMatch(/^wrote \d+ rows to evidence\/timeline.jsonl$/);

      const written = await readFile(
        join(directory, "evidence/timeline.jsonl"),
        "utf8",
      );

      const logLines = written
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter(({ kind }) => kind === "log");

      expect(logLines[0]).toEqual({
        time: "2026-11-18T05:21:05Z",
        kind: "log",
        detail: `error checkout ${ERROR_LINE}`,
      });

      expect(logLines.every(({ detail }) => detail.startsWith("error"))).toBe(
        true,
      );
    });
  });

  describe("spike", () => {
    it("finds the point a metric changes level", () => {
      const [series] = obsJson([
        "spike",
        "--metric",
        "evidence/metrics/latency.csv",
      ]);

      expect(series).toMatchObject({
        series: "p99{service=checkout}",
        points: 40,
        onset: LATENCY_ONSET,
        changes: [{ at: LATENCY_ONSET, direction: "up" }],
      });

      expect(series.changes[0].before).toBeCloseTo(126, 0);
      expect(series.changes[0].after).toBeCloseTo(906, 0);
    });

    it("counts error lines against the quiet before them", () => {
      const [series] = obsJson(["spike", "--logs", "--level", "error"]);

      expect(series).toMatchObject({
        series: "log lines error",
        points: 40,
        onset: ERROR_ONSET,
      });

      expect(series.changes[0]).toMatchObject({
        at: ERROR_ONSET,
        before: 0,
        direction: "up",
      });
    });

    it("reports no change in a level that holds steady", () => {
      const { stdout } = obs(["spike", "--logs", "--level", "info"]);

      expect(stdout).toContain("no change point");
      expect(stdout).not.toContain("onset");
    });
  });

  describe("correlate", () => {
    it("matches the first Sentry event to the release deployed just before it", () => {
      const result = obsJson(["correlate"]);

      expect(result.onset).toBe("2026-11-18T05:21:00Z");

      expect(result.deploys).toEqual([
        {
          version: "checkout@4.2.1",
          environment: "production",
          deployedAt: "2026-11-18T05:18:00Z",
          minutesBefore: 3,
          url: null,
        },
      ]);

      expect(result.releases).toMatchObject([
        { release: "checkout@4.2.1", events: 19 },
      ]);

      expect(result.verdict).toBe(
        "Nearest deploy: checkout@4.2.1, 3 minutes before the onset, the only one in the window. " +
          "The first release with the error in Sentry, checkout@4.2.1, was deployed 3 minutes before the onset.",
      );
    });

    it("finds the onset in a metric, and widens the window to earlier deploys", () => {
      const result = obsJson([
        "correlate",
        "--metric",
        "evidence/metrics/latency.csv",
        "--window",
        "180",
      ]);

      expect(result.onset).toBe(LATENCY_ONSET);

      expect(
        result.deploys.map(({ version }: { version: string }) => version),
      ).toEqual(["checkout@4.2.1", "checkout@4.2.0"]);

      expect(new Date(result.deploys[0].deployedAt).toISOString()).toBe(
        DEPLOY_AT,
      );
    });

    it("says so when no deploy precedes the onset", () => {
      const { stdout } = obs([
        "correlate",
        "--onset",
        "2026-11-18T04:30:00Z",
        "--window",
        "30",
      ]);

      expect(stdout).toContain(
        "onset: 2026-11-18T04:30:00Z (given with --onset)",
      );

      expect(stdout).toContain("No deploy in the 30 minutes before the onset");
    });
  });

  describe("fingerprint", () => {
    it("gives one bug the same hash across releases, lines and libraries", () => {
      const first = obsJson(["fingerprint", "-"], STACK_TRACE);

      const second = obsJson(
        ["fingerprint", "-"],
        [
          "TypeError: Cannot read properties of undefined (reading 'promoCode')",
          "    at applyCoupon (/srv/build-7/src/checkout/coupons.js:57:9)",
          "    at async handleCheckout (/srv/build-7/src/checkout/handler.js:91:5)",
          "    at next (/srv/node_modules/express/lib/router/route.js:137:13)",
        ].join("\n"),
      );

      expect(first).toEqual({
        fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/),
        kind: "stack",
        type: "TypeError",
        frames: ["applyCoupon (coupons.js)", "handleCheckout (handler.js)"],
      });

      expect(second.fingerprint).toBe(first.fingerprint);
    });

    it("tells two bugs apart, and reads a trace from a file", async () => {
      await writeFile(
        join(directory, "trace.txt"),
        STACK_TRACE.replace("applyCoupon", "applyGiftCard"),
      );

      const other = obsJson(["fingerprint", "trace.txt"]);

      expect(other.frames[0]).toBe("applyGiftCard (coupons.js)");

      expect(other.fingerprint).not.toBe(
        obsJson(["fingerprint", "-"], STACK_TRACE).fingerprint,
      );
    });

    it("hashes the message when there is no frame, leaving out its ids and numbers", () => {
      const first = obsJson(
        ["fingerprint", "-"],
        "Payment 8841 for user 'alice@example.com' timed out after 30000ms",
      );

      const second = obsJson(
        ["fingerprint", "-"],
        "Payment 17 for user 'bob@example.com' timed out after 1200ms",
      );

      expect(first.kind).toBe("message");
      expect(second.fingerprint).toBe(first.fingerprint);
    });
  });

  describe.skipIf(!hasModule("drain3"))("cluster", () => {
    it("groups log lines by template, marking the ones new since a time", () => {
      const templates = obsJson(["cluster", "--since", DEPLOY_AT]);

      expect(templates).toMatchObject([
        {
          template: "GET /cart/<NUM> <NUM> in <NUM>",
          count: 120,
          new: false,
          first: "2026-11-18T05:00:00Z",
        },
        {
          template: ERROR_LINE,
          count: 59,
          new: true,
          first: "2026-11-18T05:21:05Z",
          levels: { error: 59 },
        },
      ]);
    });

    it("lists only the new templates when asked", () => {
      const { stdout } = obs(["cluster", "--since", DEPLOY_AT, "--new-only"]);

      expect(stdout).toContain("179 lines in 2 templates, 1 new since");
      expect(stdout).toContain(ERROR_LINE);
      expect(stdout).not.toContain("GET /cart");
    });
  });

  describe.skipIf(!hasModule("matplotlib"))("chart", () => {
    it("renders a metric with its deploys as a PNG the toolbox shows", async () => {
      const { stdout, status } = obs([
        "chart",
        "--metric",
        "evidence/metrics/latency.csv",
        "--deploys",
        "--alerts",
        "--mark",
        `${ERROR_ONSET}=first error`,
        "--title",
        "Checkout p99 latency",
      ]);

      expect(status).toBe(0);

      expect(stdout.trim()).toBe(
        "view: evidence/charts/checkout-p99-latency.png",
      );

      const png = await readFile(
        join(directory, "evidence/charts/checkout-p99-latency.png"),
      );

      expect([...png.subarray(0, 4)]).toEqual(PNG_SIGNATURE);
      expect(png.length).toBeGreaterThan(10_000);
    });
  });

  it("reports a problem as one line and exits with 2", () => {
    expect(obs(["spike"])).toEqual({
      status: 2,
      stdout: "",
      stderr: "obs: pick one of --metric FILE, --logs or --events\n",
    });

    expect(obs(["spike", "--metric", "evidence/metrics/missing.csv"])).toEqual({
      status: 2,
      stdout: "",
      stderr:
        "obs: evidence/metrics/missing.csv doesn't exist; pull the metric with queryMetric first\n",
    });

    expect(obs(["timeline", "--from", "yesterday"]).stderr).toBe(
      "obs: 'yesterday' isn't a time; write it as ISO 8601, such as 2026-11-18T05:12:30Z\n",
    );
  });
});

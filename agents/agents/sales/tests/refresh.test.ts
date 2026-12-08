import { artifactText } from "@agentjam/lib-testing";
import type { Artifact, Schedule } from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REFRESH_LIST_SKILL } from "../src/agent/constants.js";
import type { ListedPerson, RefreshReport } from "../src/refresh/types.js";
import { compareLists } from "../src/refresh/utils.js";
import type { SearchHit } from "../src/search/types.js";
import { linkedinHit, stubSearch } from "./fakes.js";
import { startNetwork } from "./network.js";
import type { SalesNetwork } from "./types.js";

const HOUR_MS = 60 * 60_000;
const INPUT = { query: "heads of support at B2B SaaS companies", limit: 5 };

const ADA = linkedinHit(
  "Ada Lovelace - Head of Support at Acme",
  "ada-lovelace",
);

const GRACE = linkedinHit(
  "Grace Hopper - Support Manager at Globex",
  "grace-hopper",
);

const ALAN = linkedinHit(
  "Alan Turing - Director of Support at Initech",
  "alan-turing",
);

const ADA_PROMOTED = {
  ...linkedinHit("Ada Lovelace - VP of Support at Acme", "ada-lovelace"),
  url: "https://uk.linkedin.com/in/Ada-Lovelace?trk=x",
};

const person = (
  name: string,
  slug: string,
  title?: string,
  company?: string,
): ListedPerson => ({
  name,
  linkedinUrl: `https://www.linkedin.com/in/${slug}`,
  ...(title === undefined ? {} : { title }),
  ...(company === undefined ? {} : { company }),
});

let network: SalesNetwork;
let hits: SearchHit[];
let schedules: Schedule[];

const reportOf = (artifacts: Artifact[]) =>
  JSON.parse(artifactText(artifacts, "refresh-list.json")) as RefreshReport;

const names = (people: { name: string }[]) => people.map(({ name }) => name);

const runsEveryHour = async () => {
  const schedule = await network.requester.schedule(
    "sales",
    "Keep my list fresh",
    {
      skill: REFRESH_LIST_SKILL,
      input: INPUT,
      cron: { expression: "0 * * * *" },
    },
  );

  const runs = schedule.runs()[Symbol.asyncIterator]();

  schedules.push(schedule);

  return async () => {
    const next = runs.next();

    await vi.advanceTimersByTimeAsync(HOUR_MS);

    const { value: run } = await next;

    return reportOf(await run.result());
  };
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });

  network = await startNetwork();
  hits = [ADA, GRACE];
  schedules = [];
  stubSearch(() => hits);
});

afterEach(async () => {
  await Promise.all(schedules.map((schedule) => schedule.end()));
  vi.useRealTimers();
  await network.close();
});

describe("refresh-list", () => {
  it("lists the people on a schedule's first run without marking anything as changed", async () => {
    const nextReport = await runsEveryHour();
    const report = await nextReport();

    expect(report).toMatchObject({
      query: INPUT.query,
      changed: false,
      added: [],
      removed: [],
      updated: [],
      previousCheckedAt: null,
    });

    expect(report.people).toEqual([
      {
        name: "Ada Lovelace",
        linkedinUrl: ADA.url,
        title: "Head of Support",
        company: "Acme",
        headline: "Head of Support at Acme",
      },
      {
        name: "Grace Hopper",
        linkedinUrl: GRACE.url,
        title: "Support Manager",
        company: "Globex",
        headline: "Support Manager at Globex",
      },
    ]);
  });

  it("reports who is new, who is gone and whose title changed since the schedule's previous run", async () => {
    const nextReport = await runsEveryHour();
    const first = await nextReport();

    hits = [ADA_PROMOTED, ALAN];

    const second = await nextReport();
    const third = await nextReport();

    expect(second.changed).toBe(true);
    expect(second.previousCheckedAt).toBe(first.checkedAt);
    expect(names(second.added)).toEqual(["Alan Turing"]);
    expect(names(second.removed)).toEqual(["Grace Hopper"]);

    expect(second.updated).toEqual([
      {
        name: "Ada Lovelace",
        linkedinUrl: ADA_PROMOTED.url,
        was: { title: "Head of Support", company: "Acme" },
        now: { title: "VP of Support", company: "Acme" },
      },
    ]);

    expect(third).toMatchObject({
      changed: false,
      added: [],
      removed: [],
      updated: [],
      previousCheckedAt: second.checkedAt,
    });

    expect(names(third.people)).toEqual(["Ada Lovelace", "Alan Turing"]);
  });

  it("answers a one-off task with the list and nothing marked as changed", async () => {
    const report = reportOf(await network.runTask(REFRESH_LIST_SKILL, INPUT));

    expect(report).toMatchObject({
      changed: false,
      added: [],
      previousCheckedAt: null,
    });

    expect(names(report.people)).toEqual(["Ada Lovelace", "Grace Hopper"]);
  });

  it("refuses a schedule that runs more often than hourly, and a trigger", async () => {
    const schedule = network.requester.schedule("sales", "Keep my list fresh", {
      skill: REFRESH_LIST_SKILL,
      input: INPUT,
      cron: { expression: "*/5 * * * *" },
    });

    await expect(schedule).rejects.toThrow(
      /"refresh-list" runs at most every 60 minutes, but "\*\/5 \* \* \* \*" runs more often/,
    );

    const triggered = network.requester.schedule(
      "sales",
      "Keep my list fresh",
      {
        skill: REFRESH_LIST_SKILL,
        input: INPUT,
        trigger: { name: "new_lead", config: {} },
      },
    );

    await expect(triggered).rejects.toThrow(
      'sales has no trigger named "new_lead" for this skill',
    );
  });
});

describe("comparing two runs of a list", () => {
  it("matches people by LinkedIn profile, whatever the URL looks like", () => {
    const before = [
      person("Ada Lovelace", "ada-lovelace", "Head of Support", "Acme"),
      person("Grace Hopper", "grace-hopper"),
    ];

    const after = [
      {
        ...person("Ada Lovelace", "ada-lovelace", "Head of Support", "Acme"),
        linkedinUrl: "https://uk.linkedin.com/in/Ada-Lovelace/",
      },
      person("Grace Hopper", "grace-hopper", "CTO", "Globex"),
      person("Alan Turing", "alan-turing"),
    ];

    expect(compareLists(before, after)).toEqual({
      added: [person("Alan Turing", "alan-turing")],
      removed: [],
      updated: [
        {
          name: "Grace Hopper",
          linkedinUrl: "https://www.linkedin.com/in/grace-hopper",
          was: { title: null, company: null },
          now: { title: "CTO", company: "Globex" },
        },
      ],
    });

    expect(compareLists(after, [])).toMatchObject({
      added: [],
      updated: [],
      removed: [{}, {}, {}],
    });
  });
});

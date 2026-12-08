import { useMemoryMongo } from "@agentjam/lib-testing";
import { describe, expect, it } from "vitest";
import { CasefileCommands } from "../src/casefiles/commands.js";
import { EVIDENCE_BUCKET_NAME } from "../src/casefiles/constants.js";
import { CasefileServices } from "../src/casefiles/services.js";
import { database } from "../src/database/models.js";
import { IncidentModel } from "../src/incidents/models.js";
import type { Evidence } from "../src/investigation/types.js";
import {
  EVIDENCE_QUERY_OUTPUT,
  EVIDENCE_SUMMARY,
  SUPPORTED_HYPOTHESIS,
} from "./fakes.js";

const PRINCIPAL = "guest:alice";

// INVARIANT: larger than GridFS's 255 KB chunk, so the archive spans more than one.
const ARCHIVE = Uint8Array.from({ length: 600_000 }, (_, index) => index % 251);

const EVIDENCE: Evidence = {
  summary: EVIDENCE_SUMMARY,
  rootCause: {
    statement: SUPPORTED_HYPOTHESIS.statement,
    query: SUPPORTED_HYPOTHESIS.query!,
    output: EVIDENCE_QUERY_OUTPUT,
  },
  hypotheses: [
    { ...SUPPORTED_HYPOTHESIS, output: EVIDENCE_QUERY_OUTPUT },
    {
      id: "h2",
      statement: "The database was slow.",
      status: "untested",
      query: null,
      rejection: "The output shows no latency.",
    },
  ],
  forced: false,
  reviewed: true,
  archive: ARCHIVE,
};

const seedIncident = () =>
  IncidentModel.create({
    principal: PRINCIPAL,
    repository: "acme/shop",
    source: "error",
    sourceKeys: ["sentry:acme/shop:4501"],
    title: "TypeError in applyCoupon",
    status: "fixed",
  });

const storedArchives = () =>
  database.connection
    .db!.collection(`${EVIDENCE_BUCKET_NAME}.files`)
    .countDocuments();

describe("casefiles", () => {
  useMemoryMongo(database, { clearAfterEach: true });

  it("keeps an investigation's findings and its evidence.zip with the incident, and loads them back", async () => {
    const incident = await seedIncident();

    await CasefileServices.keep(incident, EVIDENCE);

    await expect(CasefileServices.load(incident)).resolves.toEqual(EVIDENCE);
  });

  it("replaces an incident's casefile and its archive when it is investigated again", async () => {
    const incident = await seedIncident();

    await CasefileServices.keep(incident, EVIDENCE);

    await CasefileServices.keep(incident, {
      ...EVIDENCE,
      summary: "A second look.",
      rootCause: undefined,
      archive: new Uint8Array([1, 2, 3]),
    });

    await expect(CasefileServices.load(incident)).resolves.toMatchObject({
      summary: "A second look.",
      rootCause: undefined,
      archive: new Uint8Array([1, 2, 3]),
    });

    await expect(storedArchives()).resolves.toBe(1);
  });

  it("keeps the findings without an archive when the evidence couldn't be packed", async () => {
    const incident = await seedIncident();

    await CasefileServices.keep(incident, { ...EVIDENCE, archive: undefined });

    await expect(CasefileServices.load(incident)).resolves.toMatchObject({
      summary: EVIDENCE_SUMMARY,
      archive: undefined,
    });

    await expect(storedArchives()).resolves.toBe(0);
  });

  it("has nothing for an incident that was never investigated", async () => {
    const incident = await seedIncident();

    await CasefileServices.keep(incident, undefined);

    await expect(CasefileCommands.find(incident._id)).resolves.toBeNull();
    await expect(CasefileServices.load(incident)).resolves.toBeUndefined();
  });
});

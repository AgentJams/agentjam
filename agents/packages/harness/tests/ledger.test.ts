import { describe, expect, it } from "vitest";
import {
  acceptanceOf,
  amendRows,
  judgeRows,
  ledgerChanges,
  ledgerFromJson,
  ledgerJson,
  ledgerLines,
  openRows,
  reopenRows,
  unmetRows,
} from "../src/ledger/utils.js";

const rows = () =>
  openRows([
    "The login page loads in under a second",
    "Passwords are never logged",
  ]);

describe("requirement ledger", () => {
  it("opens one row per requirement, numbered in order", () => {
    expect(rows()).toEqual([
      {
        id: "r1",
        text: "The login page loads in under a second",
        verdict: "open",
        note: null,
      },
      {
        id: "r2",
        text: "Passwords are never logged",
        verdict: "open",
        note: null,
      },
    ]);
  });

  it("records a reviewer's findings, and counts every row that doesn't pass as unmet", () => {
    const judged = judgeRows(rows(), [
      { id: "r1", pass: true, note: " The trace shows 640 ms. " },
    ]);

    const failed = judgeRows(judged, [
      { id: "r2", pass: false, note: "auth.log holds a password." },
    ]);

    expect(judged[0]).toMatchObject({
      verdict: "pass",
      note: "The trace shows 640 ms.",
    });

    expect(unmetRows(judged).map(({ id }) => id)).toEqual(["r2"]);

    expect(unmetRows(failed)[0]).toMatchObject({
      verdict: "fail",
      note: "auth.log holds a password.",
    });
  });

  it("reopens the rows whose evidence changed, clearing what was noted of them", () => {
    const judged = judgeRows(rows(), [
      { id: "r1", pass: true, note: "Fast." },
      { id: "r2", pass: false, note: "Logged." },
    ]);

    expect(reopenRows(judged, ["r2"])).toEqual([
      judged[0],
      { ...judged[1], verdict: "open", note: null },
    ]);
  });

  it("amends a ledger, keeping the verdicts of the rows that stay and numbering new rows after the old", () => {
    const judged = judgeRows(rows(), [
      { id: "r2", pass: true, note: "Clean." },
    ]);

    const amended = amendRows(judged, {
      added: ["Sessions expire after a day"],
      retired: ["r1"],
    });

    expect(amended).toEqual([
      judged[1],
      {
        id: "r3",
        text: "Sessions expire after a day",
        verdict: "open",
        note: null,
      },
    ]);

    expect(ledgerChanges(judged, amended)).toEqual({
      added: [amended[1]],
      retired: [judged[0]],
    });
  });

  it("describes each row on a line for a model to read", () => {
    const judged = judgeRows(rows(), [
      { id: "r2", pass: false, note: "auth.log holds a password." },
    ]);

    expect(ledgerLines(judged)).toEqual([
      "r1 [open] The login page loads in under a second",
      "r2 [fail] Passwords are never logged; note: auth.log holds a password.",
    ]);
  });

  it("reads a ledger back from its file, and requirements another agent handed over", () => {
    const judged = judgeRows(rows(), [{ id: "r1", pass: true, note: "Fast." }]);

    expect(ledgerFromJson(ledgerJson(judged))).toEqual(judged);

    expect(
      ledgerFromJson(
        '{"rows": [{"id": "a1", "text": "The export has a header row"}]}',
      ),
    ).toEqual([
      {
        id: "a1",
        text: "The export has a header row",
        verdict: "open",
        note: null,
      },
    ]);

    expect(ledgerFromJson("not json")).toBeUndefined();
    expect(ledgerFromJson('{"rows": [{"id": 1}]}')).toBeUndefined();
  });

  it("reports how the work stood against each row", () => {
    const judged = judgeRows(rows(), [
      { id: "r1", pass: true, note: "The trace shows 640 ms." },
    ]);

    expect(acceptanceOf(judged)).toEqual({
      rows: [
        { id: "r1", met: true, reason: "The trace shows 640 ms." },
        { id: "r2", met: false, reason: "It was not judged." },
      ],
    });
  });
});

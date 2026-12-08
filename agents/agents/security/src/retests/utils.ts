import { createHash } from "node:crypto";
import type { RetestOutcome, RetestResult } from "./types.js";

export const bundleHash = (text: string) =>
  createHash("sha256").update(text).digest("hex");

const resultSection = ({
  id,
  title,
  severity,
  url,
  fix,
  exitCode,
  output,
}: RetestResult) =>
  [
    `### ${id}: ${title}`,
    `- Severity: ${severity}`,
    `- URL: ${url}`,
    `- Script's exit code: ${exitCode}`,
    `- Suggested fix: ${fix}`,
    "",
    "The script's output:",
    "",
    "```text",
    output.trim() || "(none)",
    "```",
  ].join("\n");

const resultSections = (results: RetestResult[], none: string) =>
  results.length === 0 ? none : results.map(resultSection).join("\n\n");

export const retestReport = (
  { origin, retestedAt, results }: RetestOutcome,
  originalTaskId: string,
) => {
  const still = results.filter(({ reproduced }) => reproduced);
  const gone = results.filter(({ reproduced }) => !reproduced);

  return [
    `# Retest of ${origin}`,
    "",
    `Each finding of test ${originalTaskId} was retested on ${retestedAt} by running the script that ` +
      "demonstrated it again, unchanged, from a sandbox that reaches only that origin. No new testing " +
      "was done, so this says nothing about weaknesses the original test didn't report.",
    "",
    "## Summary",
    "",
    `${still.length} of ${results.length} findings still reproduce.`,
    "",
    "## Still Reproduces",
    "",
    resultSections(still, "None of the findings still reproduces."),
    "",
    "## No Longer Reproduces",
    "",
    "A script that exits with anything but 0 no longer demonstrates its finding. Read its output: a " +
      "fix shows as the check failing, and a script that could no longer run, such as one that " +
      "couldn't sign in, shows as an error.",
    "",
    resultSections(gone, "Every finding still reproduces."),
    "",
  ].join("\n");
};

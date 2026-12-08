import { artifact } from "@agentjam/sdk";
import { stackFingerprint } from "../fingerprint/utils.js";
import type { LogRecord } from "../logs/types.js";
import {
  VERIFICATION_REPORT_KEY,
  VERIFICATION_REPORT_NAME,
} from "./constants.js";
import type { Verdict, Verification } from "./types.js";

export const verificationReport = (text: string) =>
  artifact(text, {
    name: VERIFICATION_REPORT_NAME,
    mimeType: "text/markdown",
    key: VERIFICATION_REPORT_KEY,
  });

export const hasFingerprint = (
  { message, attributes }: LogRecord,
  fingerprint: string,
) =>
  // INVARIANT: a log carries its stack trace in its message or in one text attribute, so each is
  // fingerprinted on its own. Joining them would hash frames of two fields as one trace.
  [message, ...Object.values(attributes)].some(
    (text) =>
      typeof text === "string" &&
      stackFingerprint(text)?.fingerprint === fingerprint,
  );

const VERDICT_HEADINGS: Record<Verdict, string> = {
  recurred: "Recurred after the fix",
  verified: "Verified",
  holding: "Holding so far",
  settling: "Merged, not yet in production",
  waiting: "Waiting for the merge",
  abandoned: "Pull request closed without merging",
  skipped: "Not verified",
};

const verdicts = Object.keys(VERDICT_HEADINGS) as Verdict[];

const section = (verdict: Verdict, verifications: Verification[]) => {
  const found = verifications.filter((one) => one.verdict === verdict);

  return found.length === 0
    ? []
    : [
        `## ${VERDICT_HEADINGS[verdict]}`,
        ...found.map(({ incident, notes }) =>
          [
            `### ${incident.title}`,
            ...(incident.pullRequestUrl === undefined
              ? []
              : [`- Fix: ${incident.pullRequestUrl}`]),
            `- Incident id: ${incident._id.toString()}`,
            ...notes.map((note) => `- ${note}`),
          ].join("\n"),
        ),
      ];
};

export const verificationMarkdown = (
  repository: string,
  verifications: Verification[],
  left: number,
) =>
  [
    `# Fix verification: ${repository}`,
    verifications.length === 0
      ? "The factory has no fix in this repository that is still being watched."
      : verdicts
          .flatMap((verdict) => {
            const count = verifications.filter(
              (one) => one.verdict === verdict,
            ).length;

            return count === 0
              ? []
              : [`${count} ${VERDICT_HEADINGS[verdict].toLowerCase()}`];
          })
          .join(", ") + ".",
    ...(left === 0
      ? []
      : [
          `${left} more ${left === 1 ? "fix is" : "fixes are"} being watched and will be checked by the next run.`,
        ]),
    ...verdicts.flatMap((verdict) => section(verdict, verifications)),
  ].join("\n\n") + "\n";

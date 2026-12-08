import { truncate } from "@agentjam/lib-utils";
import { artifact } from "@agentjam/sdk";
import type { Evidence, TestedHypothesis } from "../investigation/types.js";
import {
  MAX_GAP_CHARS,
  OBSERVABILITY_REPORT_KEY,
  OBSERVABILITY_REPORT_NAME,
} from "./constants.js";

export const observabilityReport = (text: string) =>
  artifact(text, {
    name: OBSERVABILITY_REPORT_NAME,
    mimeType: "text/markdown",
    key: OBSERVABILITY_REPORT_KEY,
  });

const undecided = ({
  id,
  statement,
  status,
  result,
  rejection,
}: TestedHypothesis) =>
  `- ${id} (${status}): ${statement}` +
  (rejection === undefined
    ? ""
    : ` The blind review rejected it: ${rejection}`) +
  (result ? ` ${result}` : "");

export const evidenceGap = (evidence: Evidence | undefined) =>
  evidence === undefined
    ? "Production's logs and telemetry were never investigated for this incident, so nothing shows what happened."
    : truncate(
        [
          evidence.summary,
          evidence.hypotheses.length === 0
            ? "The investigation could form no hypothesis from what it pulled."
            : [
                "No hypothesis was supported by the evidence:",
                ...evidence.hypotheses.map(undecided),
              ].join("\n"),
        ].join("\n\n"),
        MAX_GAP_CHARS,
      );

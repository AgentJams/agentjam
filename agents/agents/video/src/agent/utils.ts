import { artifact, reject, type TaskOutput, type Verdict } from "@agentjam/sdk";
import { ExplainerServices } from "../explainer/services.js";
import type { Explainer } from "../explainer/types.js";
import { PROJECT_FILE } from "../production/constants.js";

export const json = (value: unknown, name: string) =>
  artifact(JSON.stringify(value, null, 2), {
    name,
    mimeType: "application/json",
  });

export const jsonFile = (value: unknown, name: string) =>
  new File([JSON.stringify(value, null, 2)], name, {
    type: "application/json",
  });

export const explainerOutput = ({
  script,
  quality,
  project,
}: Explainer): TaskOutput => [
  json(script, "script.json"),
  json(quality, "qc.json"),
  jsonFile(project, PROJECT_FILE),
];

export const unavailableRejection = (): Verdict | undefined =>
  ExplainerServices.isConfigured()
    ? undefined
    : reject("The video agent can't make videos right now");

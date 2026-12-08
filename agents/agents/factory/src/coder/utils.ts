import type { Artifact } from "@agentjam/sdk";
import { CONFIDENCE_RANKS, PULL_REQUEST_URL_PATTERN } from "./constants.js";
import type { Confidence } from "./types.js";

export const isAtLeast = (confidence: Confidence, minimum: Confidence) =>
  CONFIDENCE_RANKS[confidence] >= CONFIDENCE_RANKS[minimum];

export const readArtifact = async (artifact: Artifact) =>
  artifact.type === "text" ? artifact.text : artifact.text();

export const artifactName = (artifact: Artifact) => artifact.name;

export const findPullRequestUrl = (report: string) => {
  const match = PULL_REQUEST_URL_PATTERN.exec(report);

  return match === null
    ? { url: undefined, number: undefined }
    : { url: match[0], number: Number(match[1]) };
};

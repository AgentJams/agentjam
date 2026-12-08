import { AccessRequiredError } from "@agentjam/sdk";

export const logPollFailure = (error: unknown) => {
  if (!(error instanceof AccessRequiredError)) console.error(error);
};

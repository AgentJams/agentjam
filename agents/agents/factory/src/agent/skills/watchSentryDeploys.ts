import { sentryOAuth } from "../../connections/constants.js";
import { DeployWatchServices } from "../../deploys/services.js";
import { sentryDeployWatchInputSchema } from "../../deploys/types.js";
import {
  DEPLOY_WATCH_PRICE,
  WATCH_SENTRY_DEPLOYS_SKILL_NAME,
} from "../constants.js";
import { defineSkill } from "../types.js";
import { pickErrorFixDelegates, watchDeploysDescription } from "../utils.js";

const description = () =>
  watchDeploysDescription(
    WATCH_SENTRY_DEPLOYS_SKILL_NAME,
    "the releases of the Sentry project the input names, each at its last deploy, or when it " +
      "was released",
    "the error events Sentry recorded for the project",
  );

export const watchSentryDeploys = defineSkill({
  name: WATCH_SENTRY_DEPLOYS_SKILL_NAME,
  description: description(),
  input: sentryDeployWatchInputSchema,
  connections: [sentryOAuth],
  price: DEPLOY_WATCH_PRICE,
  delegates: (proposal) => pickErrorFixDelegates(proposal),
  perform: (task, { modelFor, agent }) => {
    const { input } = task;

    return DeployWatchServices.watchSentry(
      modelFor(input.model),
      task,
      agent,
      input,
    );
  },
});

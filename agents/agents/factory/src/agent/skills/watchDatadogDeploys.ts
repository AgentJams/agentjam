import { datadogAlertsConnection } from "../../connections/constants.js";
import { DeployWatchServices } from "../../deploys/services.js";
import { datadogDeployWatchInputSchema } from "../../deploys/types.js";
import {
  DEPLOY_WATCH_PRICE,
  WATCH_DATADOG_DEPLOYS_SKILL_NAME,
} from "../constants.js";
import { defineSkill } from "../types.js";
import { pickErrorFixDelegates, watchDeploysDescription } from "../utils.js";

const description = () =>
  watchDeploysDescription(
    WATCH_DATADOG_DEPLOYS_SKILL_NAME,
    "the Datadog events its deployQuery finds, since each CI integration names its deploy " +
      "events its own way",
    "the Datadog metric query its errorMetric gives, summed over each window",
  );

export const watchDatadogDeploys = defineSkill({
  name: WATCH_DATADOG_DEPLOYS_SKILL_NAME,
  description: description(),
  input: datadogDeployWatchInputSchema,
  connections: [datadogAlertsConnection],
  price: DEPLOY_WATCH_PRICE,
  delegates: (proposal) => pickErrorFixDelegates(proposal),
  perform: (task, { modelFor, agent }) => {
    const { input } = task;

    return DeployWatchServices.watchDatadog(
      modelFor(input.model),
      task,
      agent,
      input,
    );
  },
});

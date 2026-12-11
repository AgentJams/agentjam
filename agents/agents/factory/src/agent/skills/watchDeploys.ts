import { githubOAuth } from "../../connections/constants.js";
import { DeployWatchServices } from "../../deploys/services.js";
import { githubDeployWatchInputSchema } from "../../deploys/types.js";
import { DEPLOY_WATCH_PRICE, WATCH_DEPLOYS_SKILL_NAME } from "../constants.js";
import { defineSkill } from "../types.js";
import { pickErrorFixDelegates, watchDeploysDescription } from "../utils.js";

const description = () =>
  watchDeploysDescription(
    WATCH_DEPLOYS_SKILL_NAME,
    "the repository's GitHub deployments, each once a status of it reports success, or its " +
      "published releases when it records no deployments",
    "the logs the input chooses, as the records its errorQuery finds, each window read with at " +
      "most a few Search Logs tasks. Without logs the deploys are listed and none is judged",
  );

export const watchDeploys = defineSkill({
  name: WATCH_DEPLOYS_SKILL_NAME,
  description: description(),
  input: githubDeployWatchInputSchema,
  connections: [githubOAuth],
  price: DEPLOY_WATCH_PRICE,
  delegates: (proposal) => pickErrorFixDelegates(proposal),
  perform: (task, { modelFor, agent }) => {
    const { input } = task;

    return DeployWatchServices.watchGitHub(
      modelFor(input.model),
      task,
      agent,
      input,
    );
  },
});

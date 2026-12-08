import { MarkdownPromptRenderer } from "@4arch/strompt";
import { defineSkill } from "@agentjam/sdk";
import { z } from "zod";
import { githubOAuth } from "../../connections/constants.js";
import { SecretCommands } from "../../credentials/commands.js";
import {
  MAX_SECRETS_PER_REPOSITORY,
  SECRET_LINK_TTL_MS,
} from "../../credentials/constants.js";
import { SecretServices } from "../../credentials/services.js";
import { REPOSITORY_PATTERN } from "../../github/constants.js";
import { GitHubServices } from "../../github/services.js";
import {
  MANAGE_SECRETS_SKILL_NAME,
  SECRETS_ARTIFACT_KEY,
} from "../constants.js";
import { secretsReport } from "../utils.js";

const manageSecretsInputSchema = z.object({
  repository: z
    .string()
    .regex(REPOSITORY_PATTERN)
    .describe(
      'The GitHub repository whose stored secrets to add, replace or delete, as "owner/name"',
    ),
});

const description = () => {
  const skillRenderer = new MarkdownPromptRenderer();

  skillRenderer.section(MANAGE_SECRETS_SKILL_NAME, (section) => {
    section
      .subsection("Description", (subsection) => {
        subsection.text(
          "Stores, replaces, lists and deletes the credentials the coder's tasks on a " +
            "repository need, such as a private package registry's token or an API key. The " +
            "values never pass through you or AgentJam: your human opens a page the agent " +
            "hosts, signs in with the GitHub account they connected, and enters each secret " +
            "with the exact host whose HTTPS requests get it, the request header that carries " +
            'it, "authorization" unless they name another, and an optional prefix such as ' +
            '"Bearer ". The sandbox adds it to those requests, so the coding agent never sees ' +
            "it. A secret only applies to tasks your human starts on that repository, from the " +
            "next one on, and entering one for a host and header that already has a secret " +
            "replaces it. GitHub's and the model providers' hosts can't get secrets, and a " +
            `repository holds at most ${MAX_SECRETS_PER_REPOSITORY}.`,
        );

        subsection.text(
          "The same page lists every stored secret by host and header, who entered it and " +
            "when, never its value, with buttons to delete one or all of them.",
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          `secrets.md, under the artifact key "${SECRETS_ARTIFACT_KEY}", listing the secrets ` +
            "your human added and deleted and the ones still stored, by host and header, never " +
            "their values. The agent messages you mid-task with a link that expires in " +
            `${SECRET_LINK_TTL_MS / 60_000} minutes, for your human to open; you don't need ` +
            "to reply. It may also message you a link for granting repository access. The task " +
            "ends when they press Done or the link expires, and secrets stay stored until your " +
            "human deletes them.",
        );
      });
  });

  return skillRenderer.render();
};

export const manageRepositorySecrets = defineSkill({
  name: MANAGE_SECRETS_SKILL_NAME,
  description: description(),
  connections: [githubOAuth],
  input: manageSecretsInputSchema,
  runsAs: ["oneOff"],
  perform: async (task) => {
    const { repository: fullName } = task.input;

    const { token, scope } = await SecretServices.secretScope(task, fullName);
    const user = await GitHubServices.getUser(token);

    const link = await SecretServices.issueLink({
      ...scope,
      githubUserId: user.id,
    });

    const relayed = SecretServices.sendSecretLink(
      task,
      `Ask your human to open ${link.url} within ${SECRET_LINK_TTL_MS / 60_000} minutes and ` +
        `sign in to GitHub as @${user.login} to add, replace or delete ${scope.repository}'s ` +
        "secrets. The values never reach you or the coding agent. You don't need to reply.",
    );

    const session = await task
      .step(
        `Waiting for ${scope.repository}'s secrets to be managed`,
        () =>
          SecretServices.waitForManagement(
            link.id,
            link.expiresAt,
            task.signal,
          ),
        { done: `Waited for ${scope.repository}'s secrets to be managed` },
      )
      .finally(() => relayed.abort());

    const remaining = await SecretCommands.listForRepository(
      scope.principal,
      scope.repositoryId,
    );

    await task.deliver(
      secretsReport(
        session.finished
          ? `@${user.login} finished managing ${scope.repository}'s secrets.`
          : `The link expired before @${user.login} pressed Done.`,
        session.added,
        session.deleted,
        remaining,
      ),
    );
  },
});

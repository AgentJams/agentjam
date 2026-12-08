import { accept, reject, type Proposal, type Verdict } from "@agentjam/sdk";
import type { LanguageModel } from "ai";
import { BlackBoxServices } from "../blackbox/services.js";
import type { TestRequest } from "../blackbox/types.js";
import { accountsOf } from "../sandbox/utils.js";
import { readTestScope } from "../scope/utils.js";

const considerLogin = async (
  model: LanguageModel,
  { text, input: { url, instructions, login } }: Proposal<TestRequest, unknown>,
): Promise<Verdict> => {
  if (login !== undefined) {
    return accept();
  }

  const { requiresLogin, reason } =
    await BlackBoxServices.assessLoginRequirement(model, {
      url,
      text,
      instructions,
    });

  if (!requiresLogin) {
    return accept();
  }

  return reject(
    `Testing ${url} as requested needs a signed-in account: ${reason} Propose the task again with ` +
      'input.login set to a test account\'s {"username","password"}, plus "loginUrl" if the website ' +
      "doesn't link to its login page.",
  );
};

export const considerTest = async (
  model: LanguageModel,
  proposal: Proposal<TestRequest, unknown>,
): Promise<Verdict> => {
  const { url, login, secondLogin } = proposal.input;

  const { refusal } = readTestScope(
    url,
    login?.loginUrl,
    secondLogin?.loginUrl,
  );

  if (refusal !== undefined) {
    return reject(refusal);
  }

  accountsOf(login, secondLogin);

  return considerLogin(model, proposal);
};

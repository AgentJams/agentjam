import {
  CHAIN_FILES_NOTE,
  DEFAULT_UPLOAD_LIMITS,
  keptSandboxText,
  uploadLimitsText,
  UploadServices,
} from "@agentjam/lib-harness";
import { accept, reject } from "@agentjam/sdk";
import { z } from "zod";
import { ProspectingServices } from "../../prospecting/services.js";
import { RESEARCH_AGENT_NAME } from "../../research/constants.js";
import { CUSTOMER_LIST_FORMATS } from "../../selection/constants.js";
import {
  attachedCustomerList,
  customerListProblem,
  readCustomerList,
} from "../../selection/utils.js";
import {
  DEFAULT_PROSPECTS,
  MARKUP_BPS,
  MAX_PROSPECTS,
  PROSPECT_MIN_AUTHORIZED_CENTS,
  PROSPECT_REPORT_FORMAT,
  PROSPECT_SKILL,
} from "../constants.js";
import { defineSkill, researchModelSchema, shortTextSchema } from "../types.js";
import { describeSkill, resultArtifact, sandboxRejection } from "../utils.js";

const prospectInputSchema = z.object({
  request: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .optional()
    .describe(
      "Who to find, such as the ideal customers of a product or the decision makers at a company. Required " +
        "unless a customer list is attached, when it says what else to hold the search to, such as a region, " +
        "a product line or the roles to find",
    ),
  company: shortTextSchema.optional(),
  companyUrl: z.url().optional(),
  limit: z
    .int()
    .min(1)
    .max(MAX_PROSPECTS)
    .default(DEFAULT_PROSPECTS)
    .describe("The most people to return"),
  ...researchModelSchema.shape,
});

export const prospect = defineSkill({
  name: PROSPECT_SKILL,
  description: describeSkill({
    name: PROSPECT_SKILL,
    summary:
      "Researches the people who match a request, such as the ideal customers of a product " +
      "or the decision makers at a company, scores everyone its searches find against the " +
      "ideal customer profile it defines, then enriches the best of them like enrich-person. " +
      `It may ask ${RESEARCH_AGENT_NAME} to research a company's website in depth. To find lookalikes, ` +
      `attach a customer list as one ${CUSTOMER_LIST_FORMATS} file, with a column naming each customer's ` +
      "company or website, and any of industry, size, location, contact and title: it profiles the list, " +
      "searches for similar people at similar companies, and leaves out everyone who works at a listed customer. " +
      `Other attached files, such as notes on the product, are copied into its sandbox to read, ${uploadLimitsText(DEFAULT_UPLOAD_LIMITS)}, ` +
      `and go on to ${RESEARCH_AGENT_NAME} with any research it asks for. ${CHAIN_FILES_NOTE} ${keptSandboxText()}`,
    result: PROSPECT_REPORT_FORMAT,
  }),
  input: prospectInputSchema,
  price: {
    model: "cost_plus",
    markupBps: MARKUP_BPS,
    minAuthorizedCents: PROSPECT_MIN_AUTHORIZED_CENTS,
    currency: "usd",
  },
  consider: (proposal) => {
    const rejection = sandboxRejection(proposal);

    if (rejection) return rejection;

    if (
      proposal.input.request === undefined &&
      attachedCustomerList(proposal.attachments) === undefined
    ) {
      return reject(
        `"${PROSPECT_SKILL}" needs a request saying who to find, or an attached ${CUSTOMER_LIST_FORMATS} ` +
          "customer list to find lookalikes of.",
      );
    }

    const problem = customerListProblem(proposal.attachments);

    return problem === undefined ? accept() : reject(problem);
  },
  perform: async (task, context) => {
    const files = await UploadServices.chainFiles(task, context.agent);
    const list = attachedCustomerList(files);

    return resultArtifact(
      PROSPECT_SKILL,
      await ProspectingServices.prospect(
        {
          ...task.input,
          customers:
            list === undefined ? undefined : await readCustomerList(list),
          attachments: files.filter((file) => file !== list),
        },
        { ...context, task },
      ),
    );
  },
});

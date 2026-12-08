import { MarkdownPromptRenderer } from "@4arch/strompt";
import {
  CHAIN_FILES_NOTE,
  DEFAULT_UPLOAD_LIMITS,
  keptSandboxText,
  uploadLimitsText,
  UploadServices,
} from "@agentjam/lib-harness";
import { modelChoiceSchema } from "@agentjam/lib-models";
import { reject } from "@agentjam/sdk";
import { z } from "zod";
import { ApiSchemaServices } from "../../apischemas/services.js";
import { BlackBoxServices } from "../../blackbox/services.js";
import {
  instructionsSchema,
  loginSchema,
  secondLoginSchema,
} from "../../blackbox/types.js";
import { BLACK_BOX_SKILL_NAME } from "../constants.js";
import { defineSkill } from "../types.js";
import { considerTest } from "../utils.js";

const blackBoxInputSchema = z.object({
  url: z
    .url()
    .describe(
      "The website or API to test, which must be on the public internet, at the default port of http or " +
        "https when it has a hostname. The test stays on this URL's origin, whatever server an attached " +
        "schema names. A GraphQL API is tested at this URL's path, or at /graphql when it has none",
    ),
  instructions: instructionsSchema
    .optional()
    .describe(
      "What to test, such as the checkout form's input validation or whether one user can see another's " +
        "orders. Required unless an API schema is attached, when it says what to focus on beyond the " +
        "endpoints the schema describes, if anything",
    ),
  login: loginSchema
    .optional()
    .describe(
      "A test account, required when the instructions involve signing in or the endpoints to test need a " +
        "signed-in user. For an API, say in its notes how it takes its credentials, such as a login " +
        "endpoint that returns a bearer token",
    ),
  secondLogin: secondLoginSchema,
  ...modelChoiceSchema(undefined, "The model that tests the website").shape,
});

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(BLACK_BOX_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Black-box tests a website or an API you're authorized to test, using it from the outside the way " +
            "its users and attackers would, over HTTP and through a real browser, and reports the bugs and " +
            "security vulnerabilities it finds. Tests stay on the target's origin and are non-destructive.",
        );
      })
      .subsection("API schema", (subsection) => {
        subsection.unorderedList(
          "To test an API from its schema, attach the schema as one file of at most 2 MiB, in one of these " +
            "forms, and the endpoints it describes are added to the test's map beside the ones found by reading the API",
          (forms) => {
            forms
              .bullet("An OpenAPI 3 or Swagger 2 document, as JSON or YAML")
              .bullet(
                "A GraphQL schema, as its schema definition language or as the JSON result of an introspection query",
              );
          },
        );
      })
      .subsection("Attached files", (subsection) => {
        subsection.text(
          "Other attached files, such as a HAR capture, an API collection or notes on the website, are copied " +
            `into the test's sandbox to read, ${uploadLimitsText(DEFAULT_UPLOAD_LIMITS)}. A HAR capture or an API ` +
            "collection can hold live session tokens and passwords, so attach only one recorded with a test account. " +
            `${CHAIN_FILES_NOTE} ${keptSandboxText(" that tests the same origin the same way")} The test account is ` +
            "deleted from the sandbox before it's kept, and the follow-up's own is written in.",
        );
      })
      .subsection("Scope", (subsection) => {
        subsection.text(
          "The test runs in a sandbox whose network reaches only the target's origin, through a proxy " +
            "that refuses every other host, caps the request rate and never sends DELETE. A schema only " +
            "adds paths to test on that origin, and a server it names is never contacted.",
        );
      })
      .subsection("Login", (subsection) => {
        subsection.text(
          "Proposals whose instructions need a signed-in account are rejected until they include login, " +
            "so pass a test account up front when the test involves signing in. With a second test " +
            "account as well, the test compares what the two are shown at the same address, which " +
            "shows directly whether one user can read another's data.",
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          "A security-report.md with a summary, each finding's severity, steps to reproduce, " +
            "evidence and suggested fix, and what couldn't be tested, for each category of the OWASP Web " +
            "Security Testing Guide. Every finding in it was demonstrated again by its script and " +
            "confirmed by a reviewer who saw only its evidence. It comes with security-report.sarif, " +
            "findings.json, coverage-ledger.json, retest-bundle.json and traffic.jsonl, the record of " +
            "every request the test made.",
        );
      });
  });

  return renderer.render();
};

export const blackBoxTest = defineSkill({
  name: BLACK_BOX_SKILL_NAME,
  description: description(),
  input: blackBoxInputSchema,
  runsAs: ["oneOff"],
  price: {
    model: "cost_plus",
    currency: "usd",
    markupBps: 500,
  },
  consider: async (proposal, { loginCheckModel, agent }) => {
    if (
      proposal.input.instructions === undefined &&
      (await ApiSchemaServices.found(
        await UploadServices.chainFiles(proposal, agent),
      )) === undefined
    ) {
      return reject(
        `"${BLACK_BOX_SKILL_NAME}" needs instructions saying what to test, or an attached API schema: an ` +
          "OpenAPI or Swagger document as JSON or YAML, or a GraphQL schema as its schema language or an " +
          "introspection result, of at most 2 MiB.",
      );
    }

    return considerTest(loginCheckModel, proposal);
  },
  perform: async (task, { modelFor, agent }) => {
    const { url, instructions, login, secondLogin, model } = task.input;
    const files = await UploadServices.chainFiles(task, agent);
    const found = await ApiSchemaServices.found(files);

    await BlackBoxServices.runBlackBoxTest(modelFor(model), task, {
      url,
      instructions,
      login,
      secondLogin,
      schema: found?.schema,
      attachments: files.filter((file) => file !== found?.source),
    });
  },
});

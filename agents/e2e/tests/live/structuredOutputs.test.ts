import { MarkdownPromptRenderer } from "@4arch/strompt";
import { reviewSchema as ledgerReviewSchema } from "@agentjam/lib-harness";
import {
  ModelServices,
  SUPPORTED_MODELS,
  type SupportedModel,
} from "@agentjam/lib-models";
import { generateText, Output } from "ai";
import { describe, it } from "vitest";
import { backlogClassificationSchema } from "../../../agents/factory/src/backlog/types.js";
import { duplicateCheckSchema } from "../../../agents/factory/src/incidents/types.js";
import {
  calendarEventsSchema,
  invoicesSchema,
} from "../../../agents/mail/src/extract/types.js";
import { amendmentSchema as followUpAmendmentSchema } from "../../../agents/research/src/followUp/types.js";
import { kindChoiceSchema } from "../../../agents/research/src/kinds/types.js";
import { reportDraftSchema } from "../../../agents/research/src/monitors/types.js";
import { planSchema } from "../../../agents/research/src/research/types.js";
import { loginRequirementSchema } from "../../../agents/security/src/blackbox/types.js";
import { fixAssessmentSchema } from "../../../agents/security/src/fixes/types.js";
import {
  amendmentSchema,
  briefSchema,
} from "../../../agents/video/src/brief/types.js";
import { replySchema } from "../../../agents/video/src/checkpoint/types.js";
import { projectChangesSchema } from "../../../agents/video/src/editing/types.js";
import { reviewSchema } from "../../../agents/video/src/quality/types.js";
import { reviewSchema as editReviewSchema } from "../../../agents/video/src/review/types.js";
import { draftScriptSchema } from "../../../agents/video/src/script/types.js";
import {
  candidatesSchema,
  stillScoresSchema,
} from "../../../agents/video/src/style/types.js";

// INVARIANT: this lists every schema an agent passes to Output.object on any model.
const STRUCTURED_OUTPUTS = {
  duplicateCheckSchema,
  loginRequirementSchema,
  fixAssessmentSchema,
  draftScriptSchema,
  projectChangesSchema,
  candidatesSchema,
  stillScoresSchema,
  replySchema,
  reviewSchema,
};

// INVARIANT: this lists the schemas agents pass to Output.object only when ModelServices.objectOutput says
// "structured", since the other providers' models write them as JSON text.
const PROVIDER_OUTPUTS = {
  briefSchema,
  amendmentSchema,
  editReviewSchema,
  reportDraftSchema,
  invoicesSchema,
  calendarEventsSchema,
  backlogClassificationSchema,
  planSchema,
  kindChoiceSchema,
  followUpAmendmentSchema,
  ledgerReviewSchema,
};

const schemasFor = (model: SupportedModel) =>
  Object.entries(
    ModelServices.objectOutput(model) === "structured"
      ? { ...STRUCTURED_OUTPUTS, ...PROVIDER_OUTPUTS }
      : STRUCTURED_OUTPUTS,
  );

const schemaPrompt = (name: string) => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section("task", (section) => {
    section.subsection("Instructions", (subsection) => {
      subsection.text(
        `This request checks that the ${name} structured output compiles. Answer with a short, ` +
          "plausible example that fits the schema, keeping every list to one or two items.",
      );
    });
  });

  return renderer.render();
};

describe.each(SUPPORTED_MODELS)("%s", (model) => {
  it.concurrent.for(schemasFor(model))(
    "answers with %s",
    async ([name, schema], { expect }) => {
      const { output } = await generateText({
        model: ModelServices.languageModel(model),
        prompt: schemaPrompt(name),
        output: Output.object({ schema }),
      });

      expect(output).toBeDefined();
    },
  );
});

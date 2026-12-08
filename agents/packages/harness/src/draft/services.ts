import { MarkdownPromptRenderer } from "@4arch/strompt";
import { generateText, Output, type ModelMessage } from "ai";
import { spend } from "../clock/utils.js";
import { DRAFT_NAME } from "./constants.js";
import type { DraftRequest } from "./types.js";
import { objectFromText } from "./utils.js";

class Services {
  /**
   * Has a model write an object, sending back whatever is wrong with it for the model to fix, for
   * up to `maxDrafts` drafts.
   *
   * Postcondition: every model call has been added to the request's task, and to its clock when it has one.
   *
   * @param request The model, what the object must match, and what the model is told and shown.
   * @return The first draft that matches the schema and has no problems.
   * @throws {Error} If no draft does.
   */
  public async object<Value>(request: DraftRequest<Value>): Promise<Value> {
    const {
      name = DRAFT_NAME,
      model,
      output,
      schema,
      noun,
      instructions,
      prompt,
      maxDrafts,
      problems,
      signal,
      task,
      clock,
    } = request;

    const messages: ModelMessage[] = [{ role: "user", content: prompt }];

    for (let draft = 1; ; draft++) {
      const result = await generateText({
        model,
        instructions,
        messages,
        output:
          output === "structured" ? Output.object({ schema }) : Output.text(),
        abortSignal: signal,
        telemetry: { functionId: name },
        onStepEnd: (step) => spend(model, step.usage, task, clock),
      });

      const { value, issues } =
        typeof result.output === "string"
          ? objectFromText(schema, result.output, noun)
          : { value: result.output, issues: [] };

      const wrong = value === undefined ? issues : problems(value);

      if (value !== undefined && wrong.length === 0) return value;

      if (draft === maxDrafts) {
        throw new Error(
          `The ${noun} couldn't be read after ${maxDrafts} drafts: ${wrong.join("; ")}`,
        );
      }

      messages.push(...result.response.messages, {
        role: "user",
        content: this.revision(noun, wrong),
      });
    }
  }

  private revision(noun: string, wrong: string[]) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("revision", (revisionSection) => {
      revisionSection.subsection("Problems", (subsection) => {
        subsection.unorderedList(
          `The ${noun} couldn't be read. Write it again in full, fixing`,
          (list) => {
            wrong.forEach((problem) => list.bullet(problem));
          },
        );
      });
    });

    return renderer.render();
  }
}

export const DraftServices = new Services();

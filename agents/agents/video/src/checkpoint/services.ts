import { MarkdownPromptRenderer } from "@4arch/strompt";
import { computeUsageCostCents } from "@agentjam/lib-costs";
import { generateText, Output } from "ai";
import {
  CHECKPOINT_TIMEOUT_MS,
  MAX_REVISIONS_PER_CHECKPOINT,
} from "./constants.js";
import {
  replySchema,
  type CheckpointAnswer,
  type CheckpointContext,
  type CheckpointKey,
  type CheckpointLoop,
  type CheckpointOption,
  type CheckpointOutcome,
  type CheckpointPresentation,
  type CheckpointRecord,
} from "./types.js";
import { toDecision } from "./utils.js";

class Services {
  /**
   * Runs a checkpoint: shows the requester an intermediate result, and applies what they ask for
   * until they approve it, pick an option, or have asked for `MAX_REVISIONS_PER_CHECKPOINT` rounds
   * of changes, after which the last revision stands.
   *
   * Postcondition: every reply's parsing has been billed to the context's task.
   *
   * @param loop The checkpoint's key, the state to show, how to show it, and how to apply a decision.
   * @param context The task to ask through, the model that reads replies, and how to wait.
   * @return The final state, and a record of every round.
   */
  public async run<T>(
    loop: CheckpointLoop<T>,
    context: CheckpointContext,
  ): Promise<CheckpointOutcome<T>> {
    const records: CheckpointRecord[] = [];
    let state = loop.state;

    for (let round = 1; ; round++) {
      const presentation = loop.present(state);
      const answer = await this.ask(loop.key, presentation, context);

      records.push({
        key: loop.key,
        round,
        ...answer,
        alternatives:
          answer.reply === null ? presentation.options.map(({ id }) => id) : [],
      });

      const { decision } = answer;

      switch (decision.action) {
        case "approve":
          return { state, records };

        case "choose":
          return { state: await loop.apply(state, decision), records };

        case "revise":
          state = await loop.apply(state, decision);

          if (round === MAX_REVISIONS_PER_CHECKPOINT) return { state, records };
          break;

        default: {
          const unhandled: never = decision;

          throw new Error(
            `Unhandled checkpoint decision: ${JSON.stringify(unhandled)}`,
          );
        }
      }
    }
  }

  /**
   * Delivers a checkpoint's artifacts under stable keys, asks the requester the question, and reads
   * their free-text reply into a decision. A requester who doesn't answer within
   * `CHECKPOINT_TIMEOUT_MS`, whose session is gone, or who takes no messages approves by default.
   *
   * @param key The checkpoint, named in the update and in the prompt that reads the reply.
   * @param presentation The artifacts to deliver, the question to ask, and the options it offers.
   * @param context The task the reply's parsing is billed to, the model that reads the reply, and, when a
   * sandbox is open, how to pause it while the requester answers.
   * @return The decision, and the requester's reply verbatim, or null when they didn't answer.
   */
  private async ask(
    key: CheckpointKey,
    { artifacts, question, options }: CheckpointPresentation,
    { task, model, pause }: CheckpointContext,
  ): Promise<CheckpointAnswer> {
    for (const source of artifacts) await task.deliver(source);

    const wait = () =>
      task.sendWithDefault(
        this.message(question, options),
        CHECKPOINT_TIMEOUT_MS,
        undefined,
      );

    const reply = await task.step(
      `Waiting for your reply on the ${key}`,
      async (update) => {
        const answer = await (pause ? pause(wait) : wait());

        if (answer === undefined) {
          await update.complete(
            `No reply came on the ${key}, so it stands as it is`,
          );
        }

        return answer;
      },
      { done: `Got your reply on the ${key}` },
    );

    if (reply === undefined) {
      return { decision: { action: "approve" }, reply: null };
    }

    const result = await generateText({
      model,
      instructions: this.parseInstructions(),
      prompt: this.parsePrompt(key, question, options, reply.text),
      output: Output.object({ schema: replySchema }),
      abortSignal: task.signal,
    });

    task.incrementCost(computeUsageCostCents(model, result.usage));

    return {
      decision: toDecision(result.output, reply.text, options),
      reply: reply.text,
    };
  }

  private message(question: string, options: CheckpointOption[]) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("checkpoint", (checkpointSection) => {
      checkpointSection.subsection("Question", (subsection) => {
        subsection.text(question);
      });

      if (options.length) {
        checkpointSection.subsection("Options", (subsection) => {
          subsection.unorderedList(
            "You can pick one of these by id:",
            (list) => {
              options.forEach(({ id, description }) =>
                list.bullet(`${id}: ${description}`),
              );
            },
          );
        });
      }

      checkpointSection.subsection("How To Reply", (subsection) => {
        subsection.text(
          `Reply "approve" to go on as is${options.length ? ", name an option to pick it" : ""}, ` +
            "or describe what to change. Without a reply within " +
            `${CHECKPOINT_TIMEOUT_MS / 60_000} minutes, I'll go on as is.`,
        );
      });
    });

    return renderer.render();
  }

  private parseInstructions() {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("task", (taskSection) => {
      taskSection
        .subsection("Introduction", (subsection) => {
          subsection.text(
            "The AgentJam video agent paused to show its requester an intermediate result and " +
              "asked them a question. Read their reply and say what they decided.",
          );
        })
        .subsection("Reading The Reply", (subsection) => {
          subsection.unorderedList("Decide:", (rules) => {
            rules
              .bullet(
                'approve when they\'re happy to go on, such as "looks good" or "approve"',
              )
              .bullet(
                "choose when they picked one of the offered options, giving its exact id",
              )
              .bullet(
                "revise when they asked for any change, restating every change in notes so the " +
                  "agent can act on it without the reply",
              )
              .bullet(
                "When a reply both picks an option and asks for changes, choose revise",
              );
          });
        });
    });

    return renderer.render();
  }

  private parsePrompt(
    key: CheckpointKey,
    question: string,
    options: CheckpointOption[],
    reply: string,
  ) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("checkpoint", (checkpointSection) => {
      checkpointSection
        .subsection("Checkpoint", (subsection) => {
          subsection.text(`The ${key} checkpoint asked: ${question}`);
        })
        .subsection("Options", (subsection) => {
          if (options.length === 0) {
            subsection.text("It offered no options to pick from.");

            return;
          }

          subsection.unorderedList("It offered these options:", (list) => {
            options.forEach(({ id, description }) =>
              list.bullet(`${id}: ${description}`),
            );
          });
        })
        .subsection("Reply", (subsection) => {
          subsection.text(reply);
        });
    });

    return renderer.render();
  }
}

export const CheckpointServices = new Services();

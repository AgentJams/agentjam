import { MarkdownPromptRenderer } from "@4arch/strompt";
import { ledgerLines } from "@agentjam/lib-harness";
import { truncate } from "@agentjam/lib-utils";
import { FollowUpServices } from "../followUp/services.js";
import { ResearchCommands } from "../research/commands.js";
import type { Session } from "../research/types.js";
import { SandboxServices } from "../sandbox/services.js";
import { ASK_TIMEOUT_MS, MAX_ANSWER_CHARS, NO_ANSWER } from "./constants.js";
import { clarification, clarifiedBrief } from "./utils.js";

class Services {
  public offered({ context, earlier }: Pick<Session, "context" | "earlier">) {
    // INVARIANT: only a task that starts from nothing may ask, since a schedule's run has nobody
    // waiting to answer, and a task that goes on from an earlier project or conversation starts with
    // text that came from the web in front of its director.
    return (
      context.task.scheduleId === undefined &&
      earlier === undefined &&
      context.restored === undefined
    );
  }

  /**
   * Asks the requester one question about a brief that can be read in more than one way, and waits
   * for the answer with the sandbox paused and the task's clock stopped.
   *
   * Precondition: `offered(session)` holds.
   *
   * Postcondition: when an answer came, `brief.md` and the session's brief hold the question and the
   * answer, and the ledger is amended to what the answer changes.
   *
   * @param session The research task, whose director asks.
   * @param question The question, in the director's words.
   * @return What the director is told: the answer and the ledger as it now stands, or why no question was sent.
   */
  public async ask(session: Session, question: string): Promise<string> {
    const { context, director } = session;
    const { task, workspace, clock } = context;

    if (session.asked)
      return "You have asked your one question. Go on, and say in the report which reading of the brief you took.";

    // INVARIANT: the question is worded before the director has seen any tool's result, so nothing
    // read from the web or from a file can put words in it.
    if (director.steps.used > 1) {
      return "ask only works as the first thing you do, before anything is read. Go on with the most likely reading of the brief, and say in the report which reading you took.";
    }

    session.asked = true;

    const startedAt = Date.now();

    const reply = await task.step(
      "Asking the requester a question",
      () =>
        SandboxServices.whilePaused(workspace, task.signal, () =>
          task.sendWithDefault(question, ASK_TIMEOUT_MS, undefined),
        ),
      { done: "Asked the requester a question" },
    );

    clock.pausedMs += Date.now() - startedAt;
    task.signal.throwIfAborted();

    const text = reply?.text.trim() ?? "";

    if (text === "") return NO_ANSWER;

    const answer = truncate(text, MAX_ANSWER_CHARS);

    session.brief = clarifiedBrief(session.brief, question, answer, new Date());
    await ResearchCommands.writeBrief(workspace, session.brief);

    session.ledger = await FollowUpServices.amended(
      session.ledger,
      context,
      clarification(question, answer),
    ).catch(() => session.ledger);

    await ResearchCommands.writeLedger(workspace, session.ledger);

    return this.answered(session, answer);
  }

  private answered({ ledger }: Session, answer: string) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("answer", (answerSection) => {
      answerSection
        .subsection("Requester", (subsection) => {
          subsection
            .text("The requester answered, in their own words:")
            .text(answer);
        })
        .subsection("Ledger", (subsection) => {
          subsection
            .text(
              "brief.md now holds your question and this answer, and the ledger was amended to what the answer changes.",
            )
            .unorderedList("The rows the report must answer", (list) => {
              ledgerLines(ledger).forEach((line) => list.bullet(line));
            });
        });
    });

    return renderer.render();
  }
}

export const ClarifyServices = new Services();

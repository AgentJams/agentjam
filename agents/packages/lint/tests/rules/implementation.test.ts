import { implementation } from "../../src/rules/implementation.ts";
import { tester } from "../tester.ts";

tester.run("no-implementation-docs", implementation, {
  valid: [
    `
export const bookFlight = {
  name: BOOK_SKILL,
  perform: async (task) => {
    // WARNING: The airline may confirm after the request times out
    return book(task);
  },
} satisfies AgentSkill;
`,
    `
export const bookFlight = defineSkill({
  name: BOOK_SKILL,
  perform: async (task) => {
    // WARNING: The airline may confirm after the request times out
    return book(task);
  },
});
`,
    `
export const settings = {
  /** How long a task may run. */
  timeoutMs: 60_000,
};
`,
    `
export type AgentSkill = Skill & {
  /** Runs one of the skill's tasks. */
  perform: (task: IncomingTask) => Promise<TaskOutput>;
};
`,
  ],
  invalid: [
    {
      code: `
export const bookFlight = {
  name: BOOK_SKILL,
  /**
   * Books the offer.
   *
   * @param task A Book Flight task.
   */
  perform: async (task) => book(task),
  /** Accepts every proposal. */
  consider: () => accept(),
} satisfies AgentSkill;
`,
      errors: [
        { messageId: "implementation", line: 4 },
        { messageId: "implementation", line: 10 },
      ],
    },
    {
      code: `
const handlers = {
  /** Answers every proposal. */
  onProposal: (proposal) => consider(proposal),
} satisfies AgentHandlers;
`,
      errors: [{ messageId: "implementation", line: 3 }],
    },
    {
      code: `
export const bookFlight = defineSkill({
  name: BOOK_SKILL,
  /** Books the offer. */
  perform: async (task) => book(task),
});
`,
      errors: [{ messageId: "implementation", line: 4 }],
    },
    {
      code: `
const newEmail = defineTrigger({
  /** Watches the inbox. */
  onScheduleActive: (schedule) => watch(schedule),
});
`,
      errors: [{ messageId: "implementation", line: 3 }],
    },
  ],
});

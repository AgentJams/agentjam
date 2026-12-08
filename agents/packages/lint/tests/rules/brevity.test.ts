import { brevity } from "../../src/rules/brevity.ts";
import { tester } from "../tester.ts";
import { longBody, shortBody } from "../utils.ts";

const jsdoc = (indentation = "") =>
  [
    "/**",
    " * Settles a task's payment.",
    " *",
    " * @param task The task to settle.",
    " */",
  ]
    .map((line) => `${indentation}${line}`)
    .join("\n");

tester.run("no-short-function-docs", brevity, {
  valid: [
    `
const start = (task: Task) => run(task);
`,
    `
const start = (task: Task) => {
  // WARNING: Starting twice duplicates the task
  return run(task);
};
`,
    `
${jsdoc()}
const settleTask = async (task: Task) => {
${longBody()}
};
`,
    `
class TaskService {
${jsdoc("  ")}
  public async settleTask(task: Task) {
${longBody("    ")}
  }
}
`,
    `
interface Store {
  /**
   * Loads a task.
   *
   * @param id The task's id.
   * @returns The task.
   */
  load(id: string): Promise<Task>;
}
`,
    `
/**
 * The tasks every agent starts with.
 */
const defaultTasks = ["onboard"];
`,
  ],
  invalid: [
    {
      code: `
/**
 * Starts a task.
 *
 * @param task The task to start.
 * @returns The run.
 */
const start = (task: Task) => run(task);
`,
      errors: [{ messageId: "short", line: 2 }],
    },
    {
      code: `
${jsdoc()}
export async function settleTask(task: Task) {
${shortBody()}
}
`,
      errors: [{ messageId: "short", line: 2 }],
    },
    {
      code: `
${jsdoc()}
const settleTask = async (task: Task) => {
  // WARNING: A payment may settle twice when two sweeps race
${shortBody()}
  // INVARIANT: Only found payments settle
};
`,
      errors: [{ messageId: "short", line: 2 }],
    },
    {
      code: `
class TaskService {
${jsdoc("  ")}
  public countTasks(agent: string) {
    return this.store.count(agent);
  }
}
`,
      errors: [{ messageId: "short", line: 3 }],
    },
    {
      code: `
const skill = {
${jsdoc("  ")}
  perform: (task: Task) => run(task),
};
`,
      errors: [{ messageId: "short", line: 3 }],
    },
  ],
});

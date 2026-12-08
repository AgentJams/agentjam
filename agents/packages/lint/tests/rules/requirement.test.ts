import { requirement } from "../../src/rules/requirement.ts";
import { tester } from "../tester.ts";
import { longBody, shortBody } from "../utils.ts";

const JSDOC = `/**
 * Settles a task's payment.
 *
 * @param task The task to settle.
 */`;

tester.run("require-function-docs", requirement, {
  valid: [
    `
export const settleTask = async (task: Task) => {
${shortBody()}
};
`,
    `
${JSDOC}
export const settleTask = async (task: Task) => {
${longBody()}
};
`,
    `
const settleTask = async (task: Task) => {
${longBody()}
};
`,
    `
class TaskService {
  private async settleTask(task: Task) {
${longBody("    ")}
  }

  protected async refundTask(task: Task) {
${longBody("    ")}
  }

  async #closeTask(task: Task) {
${longBody("    ")}
  }

  constructor(task: Task) {
${longBody("    ")}
  }
}
`,
    `
export const skill = {
  perform: async (task: Task) => {
${longBody("    ")}
  },
};
`,
  ],
  invalid: [
    {
      code: `
export const settleTask = async (task: Task) => {
${longBody()}
};
`,
      errors: [{ messageId: "missing", line: 2 }],
    },
    {
      code: `
// Settles a task.
export async function settleTask(task: Task) {
${longBody()}
}
`,
      errors: [{ messageId: "missing", line: 3 }],
    },
    {
      code: `
export default function settleTask(task: Task) {
${longBody()}
}
`,
      errors: [{ messageId: "missing", line: 2 }],
    },
    {
      code: `
class TaskService {
  public async settleTask(task: Task) {
${longBody("    ")}
  }

  async refundTask(task: Task) {
${longBody("    ")}
  }

  closeTask = async (task: Task) => {
${longBody("    ")}
  };
}
`,
      errors: [
        { messageId: "missing", line: 3 },
        { messageId: "missing", line: 36 },
        { messageId: "missing", line: 69 },
      ],
    },
  ],
});

import { indentation } from "../../src/rules/indentation.ts";
import { tester } from "../tester.ts";

tester.run("no-padding-before-indented", indentation, {
  valid: [
    `
const tasks = await TaskCommands.list();

const open = tasks
  .filter(isOpen)
  .map(render);
`,
    `
const script = \`
  local count = 0

    return count\`;

await run(script);
`,
    `
/**
 * Lists open tasks.
 */

export const list = () => tasks;
`,
    `
const settings = {
  first: 1,

  second: 2,
};
`,
  ],
  invalid: [
    {
      code: `
const open = tasks

  .filter(isOpen)
  .map(render);
`,
      output: `
const open = tasks
  .filter(isOpen)
  .map(render);
`,
      errors: [{ messageId: "indented", line: 4 }],
    },
    {
      code: `
if (ready) {
  // Waits for the first run

    start();
}
`,
      output: `
if (ready) {
  // Waits for the first run
    start();
}
`,
      errors: [{ messageId: "indented", line: 5 }],
    },
    {
      code: `
const total =

  first + second;
`,
      output: `
const total =
  first + second;
`,
      errors: [{ messageId: "indented" }],
    },
  ],
});

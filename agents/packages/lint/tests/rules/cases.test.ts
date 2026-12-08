import { cases } from "../../src/rules/cases.ts";
import { tester } from "../tester.ts";

tester.run("padding-between-cases", cases, {
  valid: [
    `
switch (state) {
  case "ready":
  case "waiting":
    return start();

  case "done":
    return stop();

  default: {
    const unknown: never = state;
    throw new Error(String(unknown));
  }
}
`,
    `
switch (state) {
  case "ready": return start();

  default:
}
`,
  ],
  invalid: [
    {
      code: `
switch (state) {
  case "ready":
    return start();
  case "done":
    return stop();
}
`,
      output: `
switch (state) {
  case "ready":
    return start();

  case "done":
    return stop();
}
`,
      errors: [{ messageId: "separate", line: 5 }],
    },
    {
      code: `
switch (state) {
  case "ready":
    return start(); // Starts immediately
  // Finished runs stop
  default:
    return stop();
}
`,
      output: `
switch (state) {
  case "ready":
    return start(); // Starts immediately

  // Finished runs stop
  default:
    return stop();
}
`,
      errors: [{ messageId: "separate" }],
    },
    {
      code: `
switch (state) {
  case "ready":

  case "waiting":
    return start();
}
`,
      output: `
switch (state) {
  case "ready":
  case "waiting":
    return start();
}
`,
      errors: [{ messageId: "stacked", line: 5 }],
    },
  ],
});

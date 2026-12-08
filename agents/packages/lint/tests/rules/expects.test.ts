import { expects } from "../../src/rules/expects.ts";
import { tester } from "../tester.ts";

tester.run("padding-around-expect-groups", expects, {
  valid: [
    `
it("runs a delegated task end to end", async () => {
  const alice = await connect({ name: "alice", network });

  const task = await alice.propose("bob", "the report");
  const events = await collect(task.events());

  await expect(task.result()).resolves.toMatchObject([{ text: "Done" }]);
  expect(events.map((event) => event.type)).toEqual(["update", "artifact"]);

  await alice.close();
});
`,
    `
it("starts", () => {
  expect(first).toBe(1);
  expect(second).toBe(2);
});
`,
    `
expect(first).toBe(1);

expect(second).toBe(2);
`,
    `
start();
await vi.waitFor(() => expect(first).toBe(1));
stop();
`,
    `
switch (state) {
  case "ready":
    expect(first).toBe(1);
}
`,
  ],
  invalid: [
    {
      code: `
start();
expect(first).toBe(1);
expect(second).not.toBe(2);
stop();
`,
      output: `
start();

expect(first).toBe(1);
expect(second).not.toBe(2);

stop();
`,
      errors: [
        { messageId: "group", line: 3 },
        { messageId: "group", line: 5 },
      ],
    },
    {
      code: `
const events = await collect(task.events());
await expect(task.result()).resolves.toMatchObject([{ text: "Done" }]);
`,
      output: `
const events = await collect(task.events());

await expect(task.result()).resolves.toMatchObject([{ text: "Done" }]);
`,
      errors: [{ messageId: "group" }],
    },
    {
      code: `
const value = read();
// Soft assertions keep the test running
expect.soft(value).toBe(1);
`,
      output: `
const value = read();

// Soft assertions keep the test running
expect.soft(value).toBe(1);
`,
      errors: [{ messageId: "group" }],
    },
    {
      code: `
switch (state) {
  case "ready":
    start();
    expect(first).toBe(1);
}
`,
      output: `
switch (state) {
  case "ready":
    start();

    expect(first).toBe(1);
}
`,
      errors: [{ messageId: "group" }],
    },
  ],
});

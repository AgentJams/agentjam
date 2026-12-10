import { expects } from "../../src/rules/expects.ts";
import { tester } from "../tester.ts";

tester.run("padding-around-expect-groups", expects, {
  valid: [
    `
it("keeps a renewed lease from expiring", async () => {
  const lease = { replyId: randomUUID() };

  await leases.hold(lease, SHORT_TTL_MS);
  await sleep(SHORT_TTL_MS * 2);

  await expect(rival.claimExpired(100)).resolves.toEqual([]);
  expect(lease.replyId).toBeDefined();

  await leases.release(lease);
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
await leases.renew([lease], LONG_TTL_MS);
await expect(rival.claimExpired(100)).resolves.toEqual([]);
`,
      output: `
await leases.renew([lease], LONG_TTL_MS);

await expect(rival.claimExpired(100)).resolves.toEqual([]);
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

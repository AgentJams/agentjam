import { describe, expect, it } from "vitest";
import type { InputIssue, InputSchema } from "../src/index.js";
import { parseValue } from "../src/inputs.js";

const refusing = (...issues: InputIssue[]): InputSchema => ({
  "~standard": {
    version: 1,
    vendor: "test",
    validate: async () => ({ issues }),
    jsonSchema: { input: () => ({ type: "object" }) },
  },
});

describe("parseValue()", () => {
  it("names each issue by its path, whether segments are keys or objects holding them", async () => {
    const schema = refusing(
      { message: "Too long", path: [{ key: "items" }, 0, "name"] },
      { message: "Missing an end" },
    );

    await expect(parseValue("book", "input", schema, {})).resolves.toEqual({
      problem: `Input for the "book" skill doesn't match its schema: input/items/0/name: Too long; input: Missing an end`,
    });
  });

  it("names output issues by their path under output", async () => {
    const schema = refusing({ message: "Too big", path: ["score"] });

    await expect(parseValue("rank", "output", schema, {})).resolves.toEqual({
      problem: `Output for the "rank" skill doesn't match its schema: output/score: Too big`,
    });
  });
});

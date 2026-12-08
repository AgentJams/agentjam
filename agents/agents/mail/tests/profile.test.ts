import { testDescriptionLengths } from "@agentjam/lib-testing";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AgentServices } from "../src/agent/services.js";
import { accountChoice } from "../src/agent/utils.js";

vi.mock("../src/connections/constants.js", async () => ({
  emailConnection: (await import("./fakes.js")).fakeEmailConnection,
}));

testDescriptionLengths(AgentServices.profile());

describe("the account every skill takes", () => {
  it("takes an address or a provider, and every skill says how to name it", () => {
    const { skills = [] } = AgentServices.profile();

    expect(skills.length).toBeGreaterThan(0);

    for (const { description, input } of skills) {
      expect(description).toContain(accountChoice());

      expect(z.toJSONSchema(input as z.ZodType)).toMatchObject({
        properties: {
          account: {
            type: "string",
            description: expect.stringContaining("`gmail` or `outlook`"),
          },
        },
      });
    }
  });
});

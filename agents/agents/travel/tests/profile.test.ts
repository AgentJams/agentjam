import { testDescriptionLengths } from "@agentjam/lib-testing";
import { describe, expect, it } from "vitest";
import { AgentServices } from "../src/agent/services.js";

testDescriptionLengths(AgentServices.profile());

describe("The travel agent's profile", () => {
  it("stays private", () => {
    expect(AgentServices.profile().visibility).toBe("private");
  });
});

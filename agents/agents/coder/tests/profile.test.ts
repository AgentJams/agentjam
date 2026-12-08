import { testDescriptionLengths } from "@agentjam/lib-testing";
import { describe, expect, it } from "vitest";
import {
  IMPLEMENT_CHANGE_SKILL_NAME,
  OPEN_PULL_REQUEST_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";

testDescriptionLengths(AgentServices.profile());

describe("The coder's profile", () => {
  it("advertises Implement Change, and no longer its old name, Open Pull Request", () => {
    const names = AgentServices.profile().skills?.map(({ name }) => name);

    expect(names).toContain(IMPLEMENT_CHANGE_SKILL_NAME);
    expect(names).not.toContain(OPEN_PULL_REQUEST_SKILL_NAME);
  });
});

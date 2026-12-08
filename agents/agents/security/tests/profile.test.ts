import { testDescriptionLengths } from "@agentjam/lib-testing";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BLACK_BOX_SKILL_NAME,
  MONITOR_SKILL_NAME,
  RETEST_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";

testDescriptionLengths(AgentServices.profile());

const schemas = (AgentServices.profile().skills ?? []).map(
  ({ name, input }) =>
    [name, JSON.stringify(z.toJSONSchema(input as z.ZodType))] as const,
);

const websiteSchemas = schemas.filter(([, schema]) => schema.includes('"url"'));

const accountSchemas = schemas.filter(([, schema]) =>
  schema.includes('"secondLogin"'),
);

describe("the published input schemas", () => {
  it.each(websiteSchemas)(
    "%s says which websites its proposal check accepts",
    (_name, schema) => {
      expect(schema).toContain("must be on the public internet");
      expect(schema).toContain("default port of http or https");
    },
  );

  it.each(accountSchemas.filter(([name]) => name !== RETEST_SKILL_NAME))(
    "%s takes a second test account, and says it needs the first",
    (_name, schema) => {
      expect(schema).toContain("It needs login to be set as well");

      expect(schema).toContain(
        "must not be able to see the first account's data",
      );
    },
  );

  it("takes a second test account wherever it takes a first", () => {
    const takingAnAccount = schemas.filter(([, schema]) =>
      schema.includes('"login"'),
    );

    expect(accountSchemas).toEqual(takingAnAccount);
    expect(accountSchemas.map(([name]) => name)).toContain(RETEST_SKILL_NAME);
  });

  it("takes no model for the two skills that run scripts alone", () => {
    const modelFree = schemas
      .filter(([, schema]) => !schema.includes('"model"'))
      .map(([name]) => name);

    expect(modelFree).toEqual([RETEST_SKILL_NAME, MONITOR_SKILL_NAME]);
  });

  it("says a login page must be on the website's origin", () => {
    const [, schema] = schemas.find(([name]) => name === BLACK_BOX_SKILL_NAME)!;

    expect(schema).toContain("It must be on the website's origin");
  });
});

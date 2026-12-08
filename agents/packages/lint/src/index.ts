import { definePlugin } from "@oxlint/plugins";
import { brevity } from "./rules/brevity.ts";
import { cases } from "./rules/cases.ts";
import { docs } from "./rules/docs.ts";
import { expects } from "./rules/expects.ts";
import { implementation } from "./rules/implementation.ts";
import { indentation } from "./rules/indentation.ts";
import { requirement } from "./rules/requirement.ts";
import { statements } from "./rules/statements.ts";

export default definePlugin({
  meta: { name: "agentjam" },
  rules: {
    "padding-between-statements": statements,
    "padding-between-cases": cases,
    "padding-around-expect-groups": expects,
    "no-padding-before-indented": indentation,
    "complete-function-docs": docs,
    "no-short-function-docs": brevity,
    "require-function-docs": requirement,
    "no-implementation-docs": implementation,
  },
});

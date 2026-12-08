import { defineRule } from "@oxlint/plugins";
import {
  enforcePadding,
  forbidBlankLine,
  requireBlankLine,
} from "../padding.ts";

export const cases = defineRule({
  meta: {
    type: "layout",
    fixable: "whitespace",
    docs: {
      description:
        "Separates each case body from the next case with a blank line, keeping stacked labels together.",
    },
    messages: {
      separate: "Separate a case body from the next case with a blank line.",
      stacked: "Keep stacked case labels together without blank lines.",
    },
  },
  create: (context) => ({
    SwitchStatement: (node) =>
      enforcePadding(context, node.cases, (previous) =>
        previous.consequent.length > 0
          ? requireBlankLine("separate")
          : forbidBlankLine("stacked"),
      ),
  }),
});

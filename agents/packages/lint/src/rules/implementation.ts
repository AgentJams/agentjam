import type { ESTree } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { findLeadingComments } from "../comments.ts";
import { isJSDoc } from "../jsdoc.ts";

const DEFINERS = new Set(["defineSkill", "defineTrigger"]);

export const implementation = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallows JSDoc on the properties of an object literal checked with `satisfies` or passed to `defineSkill` or `defineTrigger`, since the type it takes documents them.",
    },
    messages: {
      implementation:
        "Remove the JSDoc from a property of an object checked with `satisfies` or passed to `defineSkill` or `defineTrigger`, whose type documents it, moving any WARNING or INVARIANT above the line it applies to.",
    },
  },
  create(context) {
    const check = (node: ESTree.ObjectExpression) => {
      for (const property of node.properties) {
        for (const comment of findLeadingComments(context, property)) {
          if (isJSDoc(comment)) {
            context.report({ node: comment, messageId: "implementation" });
          }
        }
      }
    };

    return {
      TSSatisfiesExpression(node) {
        if (node.expression.type === "ObjectExpression") check(node.expression);
      },
      CallExpression(node) {
        const [definition] = node.arguments;

        if (
          node.callee.type === "Identifier" &&
          DEFINERS.has(node.callee.name) &&
          definition?.type === "ObjectExpression"
        ) {
          check(definition);
        }
      },
    };
  },
});

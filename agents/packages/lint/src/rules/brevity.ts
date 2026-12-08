import type { ESTree } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { findLeadingComments } from "../comments.ts";
import { MIN_DOCUMENTED_LINES } from "../constants.ts";
import { countBodyLines, findDocumentedNode } from "../functions.ts";
import { isJSDoc } from "../jsdoc.ts";

export const brevity = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: `Disallows JSDoc above functions whose body spans fewer than ${MIN_DOCUMENTED_LINES} lines, not counting comment-only lines.`,
    },
    messages: {
      short: `Remove the JSDoc from a function whose body spans fewer than ${MIN_DOCUMENTED_LINES} lines, moving any WARNING or INVARIANT above the line it applies to.`,
    },
  },
  create(context) {
    const check = (node: ESTree.Function | ESTree.ArrowFunctionExpression) => {
      const documented = findDocumentedNode(node);

      if (!node.body || !documented) return;

      if (countBodyLines(context, node.body) >= MIN_DOCUMENTED_LINES) return;

      for (const comment of findLeadingComments(context, documented)) {
        if (isJSDoc(comment)) {
          context.report({ node: comment, messageId: "short" });
        }
      }
    };

    return {
      FunctionDeclaration: check,
      FunctionExpression: check,
      ArrowFunctionExpression: check,
    };
  },
});

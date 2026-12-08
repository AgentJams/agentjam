import type { ESTree } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { findLeadingComments } from "../comments.ts";
import { MIN_DOCUMENTED_LINES } from "../constants.ts";
import { countBodyLines, findDocumentedNode, isExposed } from "../functions.ts";
import { isJSDoc } from "../jsdoc.ts";

export const requirement = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: `Requires JSDoc above exported functions and non-private methods whose body spans at least ${MIN_DOCUMENTED_LINES} lines, not counting comment-only lines.`,
    },
    messages: {
      missing: `Document an exported function or non-private method whose body spans ${MIN_DOCUMENTED_LINES} or more lines with a JSDoc block.`,
    },
  },
  create(context) {
    const check = (node: ESTree.Function | ESTree.ArrowFunctionExpression) => {
      const documented = findDocumentedNode(node);

      if (!node.body || !documented || !isExposed(documented)) return;

      if (countBodyLines(context, node.body) < MIN_DOCUMENTED_LINES) return;

      if (findLeadingComments(context, documented).some(isJSDoc)) return;

      context.report({ node: documented, messageId: "missing" });
    };

    return {
      FunctionDeclaration: check,
      FunctionExpression: check,
      ArrowFunctionExpression: check,
    };
  },
});

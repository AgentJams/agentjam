import type { Span } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { hasBlankLine, pairAdjacent, removeBlankLines } from "../padding.ts";

export const indentation = defineRule({
  meta: {
    type: "layout",
    fixable: "whitespace",
    docs: {
      description:
        "Disallows blank lines before a line that is indented deeper than the line above it.",
    },
    messages: {
      indented:
        "Remove the blank line before a line that is indented deeper than the line above it.",
    },
  },
  create(context) {
    const { sourceCode } = context;

    const measureIndentation = (span: Span) => {
      let first = span;
      let before = sourceCode.getTokenBefore(first, { includeComments: true });

      while (before?.loc.end.line === first.loc.start.line) {
        first = before;
        before = sourceCode.getTokenBefore(first, { includeComments: true });
      }

      return first.loc.start.column;
    };

    return {
      Program(program) {
        const spans = sourceCode.getTokens(program, { includeComments: true });

        for (const pair of pairAdjacent(spans)) {
          const [before, after] = pair;

          if (!hasBlankLine(pair)) continue;
          if (after.loc.start.column <= measureIndentation(before)) continue;

          context.report({
            node: after,
            messageId: "indented",
            fix: removeBlankLines(sourceCode, [pair]),
          });
        }
      },
    };
  },
});

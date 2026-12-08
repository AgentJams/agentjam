import type { Context, ESTree } from "@oxlint/plugins";

const directivePattern = /^\s*(?:(?:eslint|oxlint)-(?:disable|enable)|@ts-)/;

export const findLeadingComments = (context: Context, node: ESTree.Node) => {
  const { sourceCode } = context;

  return sourceCode.getCommentsBefore(node).filter((comment) => {
    const line = sourceCode.lines[comment.loc.start.line - 1]!;

    return (
      line.slice(0, comment.loc.start.column).trim() === "" &&
      !directivePattern.test(comment.value)
    );
  });
};

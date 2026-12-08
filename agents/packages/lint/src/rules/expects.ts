import type { ESTree } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { enforcePadding, requireBlankLine } from "../padding.ts";

type Item = ESTree.Directive | ESTree.Statement;

const findChainRoot = (node: ESTree.Node): ESTree.Node => {
  if (node.type === "CallExpression") return findChainRoot(node.callee);

  if (node.type === "MemberExpression") return findChainRoot(node.object);

  return node;
};

const isExpect = (item: Item) => {
  if (item.type !== "ExpressionStatement") return false;

  const { expression } = item;

  const call =
    expression.type === "AwaitExpression" ? expression.argument : expression;

  const root = findChainRoot(call);

  return (
    call.type === "CallExpression" &&
    root.type === "Identifier" &&
    root.name === "expect"
  );
};

const choosePadding = (previous: Item, next: Item) =>
  isExpect(previous) !== isExpect(next) ? requireBlankLine("group") : null;

export const expects = defineRule({
  meta: {
    type: "layout",
    fixable: "whitespace",
    docs: {
      description:
        "Pads each group of consecutive expect assertions with blank lines.",
    },
    messages: {
      group:
        "Separate a group of expect assertions from the surrounding statements with a blank line.",
    },
  },
  create(context) {
    const check = (items: readonly Item[]) =>
      enforcePadding(context, items, choosePadding);

    return {
      Program: (node) => check(node.body),
      BlockStatement: (node) => check(node.body),
      SwitchCase: (node) => check(node.consequent),
    };
  },
});

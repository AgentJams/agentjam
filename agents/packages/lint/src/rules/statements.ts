import type { ESTree } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import type { Padding } from "../padding.ts";
import {
  enforcePadding,
  forbidBlankLine,
  isMultiline,
  requireBlankLine,
} from "../padding.ts";

type Item = ESTree.Directive | ESTree.Statement | ESTree.ClassElement;

const functionTypes = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassDeclaration",
  "ClassExpression",
]);

const unwrapExport = (item: Item) =>
  item.type === "ExportNamedDeclaration" ||
  item.type === "ExportDefaultDeclaration"
    ? item.declaration
    : item;

const isImport = (item: Item) => item.type === "ImportDeclaration";

const isReexport = (item: Item) =>
  item.type === "ExportAllDeclaration" ||
  (item.type === "ExportNamedDeclaration" && item.source !== null);

const isOverload = (node: ESTree.Node | null) =>
  (node?.type === "TSDeclareFunction" && !node.declare) ||
  (node?.type === "MethodDefinition" && node.value.body === null);

const definesFunction = (node: ESTree.Node | null): boolean => {
  if (node?.type === "VariableDeclaration") {
    return node.declarations.some(({ init }) => definesFunction(init));
  }

  if (node?.type === "PropertyDefinition") return definesFunction(node.value);

  if (node?.type === "MethodDefinition") return node.value.body !== null;

  return node !== null && functionTypes.has(node.type);
};

const isGrouped = (previous: Item, next: Item) =>
  (isImport(previous) && isImport(next)) ||
  (isReexport(previous) && isReexport(next));

const isReturn = (item: Item) =>
  item.type === "ReturnStatement" ||
  (item.type === "IfStatement" && item.consequent.type === "ReturnStatement");

const choosePadding = (previous: Item, next: Item): Padding | null => {
  if (isGrouped(previous, next)) return forbidBlankLine("grouped");

  if (isImport(previous)) return requireBlankLine("imports");

  if (isOverload(unwrapExport(previous))) return null;

  if (isMultiline(previous) || isMultiline(next)) {
    return requireBlankLine("multiline");
  }

  if (
    definesFunction(unwrapExport(previous)) ||
    definesFunction(unwrapExport(next))
  ) {
    return requireBlankLine("function");
  }

  if (isReturn(next)) return requireBlankLine("return");

  return null;
};

export const statements = defineRule({
  meta: {
    type: "layout",
    fixable: "whitespace",
    docs: {
      description:
        "Pads multiline statements, functions, classes, returns and return guards with blank lines, and keeps import and re-export groups contiguous.",
    },
    messages: {
      grouped: "Keep grouped imports and re-exports contiguous.",
      imports: "Follow the imports with a blank line.",
      multiline:
        "Separate a statement that spans multiple lines from its neighbors with a blank line.",
      function:
        "Separate a function or class from its neighbors with a blank line.",
      return:
        "Precede a return or return guard with a blank line unless it opens its block.",
    },
  },
  create(context) {
    const check = (items: readonly Item[]) =>
      enforcePadding(context, items, choosePadding);

    return {
      Program: (node) => check(node.body),
      BlockStatement: (node) => check(node.body),
      StaticBlock: (node) => check(node.body),
      SwitchCase: (node) => check(node.consequent),
      TSModuleBlock: (node) => check(node.body),
      ClassBody: (node) => check(node.body),
    };
  },
});

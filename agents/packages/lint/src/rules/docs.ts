import type { Context, ESTree } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { findLeadingComments } from "../comments.ts";
import type { FunctionNode } from "../functions.ts";
import {
  findDocumentedNode,
  findEnclosingFunction,
  getParameterNames,
  isReturnRequired,
} from "../functions.ts";
import type { JSDoc, Tag } from "../jsdoc.ts";
import { isJSDoc, parseJSDoc } from "../jsdoc.ts";

const reportStrayComments = (
  context: Context,
  comments: readonly ESTree.Comment[],
) => {
  const [jsdoc, ...extras] = comments.filter(isJSDoc);
  const strays = comments.filter((comment) => !isJSDoc(comment));

  for (const comment of strays) {
    context.report({ node: comment, messageId: "comment" });
  }

  for (const comment of extras) {
    context.report({ node: comment, messageId: "single" });
  }

  return jsdoc;
};

const hasDocumentedParameters = (node: FunctionNode, tags: readonly Tag[]) => {
  const names = getParameterNames(node);

  return (
    names.length === tags.length &&
    names.every((name, index) => {
      const tag = tags[index]!;

      return (name ?? tag.name) === tag.name && tag.description !== "";
    })
  );
};

const listProblems = (
  jsdoc: JSDoc,
  node: FunctionNode,
  returnsValue: boolean,
) => {
  const parameters = jsdoc.tags.filter(
    ({ kind, name }) => kind === "param" && !name.includes("."),
  );

  const returns = jsdoc.tags.filter(({ kind }) => kind === "returns");

  const problems = {
    multiline: !jsdoc.isMultiline,
    description: jsdoc.description === "",
    order: !jsdoc.isOrdered,
    parameters: !hasDocumentedParameters(node, parameters),
    returns:
      isReturnRequired(node, returnsValue) &&
      !returns.some(({ description }) => description !== ""),
  };

  return Object.entries(problems)
    .filter(([, isProblem]) => isProblem)
    .map(([messageId]) => messageId);
};

const isInherited = ({ value }: ESTree.Comment) =>
  /^\*\s*\{@inheritDoc\s+[^}]+\}\s*$/.test(value);

const checkDocs = (
  context: Context,
  node: FunctionNode,
  returnsValue: boolean,
) => {
  const documented = findDocumentedNode(node);

  if (!documented) return;

  const comments = findLeadingComments(context, documented);
  const jsdoc = reportStrayComments(context, comments);

  if (!jsdoc || isInherited(jsdoc)) return;

  for (const messageId of listProblems(parseJSDoc(jsdoc), node, returnsValue)) {
    context.report({ node: jsdoc, messageId });
  }
};

export const docs = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Requires every comment above a function to be a single complete JSDoc block documenting its parameters and return value.",
    },
    messages: {
      comment:
        "Document a function with a JSDoc block instead of a line or block comment, or move the comment inside its body above the line it applies to.",
      single: "Merge a function's comments into a single JSDoc block.",
      multiline:
        "Open and close a function's JSDoc on their own lines instead of writing it on one line.",
      description: "Start a function's JSDoc with a description.",
      order:
        "Order a function's JSDoc as description, WARNING, INVARIANT, Precondition, Postcondition, then tags, separating each section with a blank line.",
      parameters:
        "Document each of the function's parameters, in order, with a described @param tag.",
      returns:
        "Document the function's return value with a described @return tag, or annotate a void return type.",
    },
  },
  create(context) {
    const valueReturns = new WeakSet<ESTree.Node>();

    const check = (node: FunctionNode) =>
      checkDocs(context, node, valueReturns.has(node));

    return {
      ReturnStatement(node) {
        const owner = findEnclosingFunction(node);

        if (owner && node.argument) valueReturns.add(owner);
      },
      "FunctionDeclaration:exit": check,
      "FunctionExpression:exit": check,
      "ArrowFunctionExpression:exit": check,
      TSDeclareFunction: check,
      TSEmptyBodyFunctionExpression: check,
      TSMethodSignature: check,
    };
  },
});

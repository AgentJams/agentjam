import type { Context, ESTree, Span } from "@oxlint/plugins";

export type FunctionNode =
  ESTree.Function | ESTree.ArrowFunctionExpression | ESTree.TSMethodSignature;

const functionTypes = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "TSDeclareFunction",
  "TSEmptyBodyFunctionExpression",
]);

const memberTypes = new Set([
  "MethodDefinition",
  "TSAbstractMethodDefinition",
  "PropertyDefinition",
  "Property",
]);

const exportTypes = new Set([
  "ExportNamedDeclaration",
  "ExportDefaultDeclaration",
]);

const voidTypes = new Set([
  "TSVoidKeyword",
  "TSUndefinedKeyword",
  "TSNeverKeyword",
]);

const unwrapExport = (node: ESTree.Node) =>
  node.parent && exportTypes.has(node.parent.type) ? node.parent : node;

export const findEnclosingFunction = (node: ESTree.Node) => {
  let ancestor = node.parent;

  while (ancestor && !functionTypes.has(ancestor.type)) {
    ancestor = ancestor.parent;
  }

  return ancestor;
};

export const findDocumentedNode = (node: FunctionNode): ESTree.Node | null => {
  const { parent } = node;

  if (node.type === "TSMethodSignature") return node;

  if (
    node.type === "FunctionDeclaration" ||
    node.type === "TSDeclareFunction"
  ) {
    return unwrapExport(node);
  }

  if (parent.type === "VariableDeclarator" && parent.init === node) {
    const declaration = parent.parent;

    return declaration.type === "VariableDeclaration" &&
      declaration.declarations.length === 1
      ? unwrapExport(declaration)
      : null;
  }

  if (memberTypes.has(parent.type) && "value" in parent) {
    return parent.value === node ? parent : null;
  }

  return parent.type === "ExportDefaultDeclaration" ? parent : null;
};

const isPublic = ({
  key,
  accessibility,
}: ESTree.MethodDefinition | ESTree.PropertyDefinition) =>
  key.type !== "PrivateIdentifier" &&
  accessibility !== "private" &&
  accessibility !== "protected";

export const isExposed = (documented: ESTree.Node) => {
  if (exportTypes.has(documented.type)) return true;

  if (documented.type === "MethodDefinition") {
    return documented.kind !== "constructor" && isPublic(documented);
  }

  return documented.type === "PropertyDefinition" && isPublic(documented);
};

const listLines = ({ loc }: Span) =>
  Array.from(
    { length: loc.end.line - loc.start.line + 1 },
    (_, offset) => loc.start.line + offset,
  );

export const countBodyLines = (context: Context, body: ESTree.Node) => {
  const { sourceCode } = context;
  const tokens = sourceCode.getTokens(body);
  const code = body.type === "BlockStatement" ? tokens.slice(1, -1) : tokens;
  const [first, last] = [code[0], code.at(-1)];

  if (!first || !last) return 0;

  const codeLines = new Set(code.flatMap(listLines));

  const commentLines = new Set(
    sourceCode
      .getCommentsInside(body)
      .flatMap(listLines)
      .filter(
        (line) =>
          !codeLines.has(line) &&
          line >= first.loc.start.line &&
          line <= last.loc.end.line,
      ),
  );

  return last.loc.end.line - first.loc.start.line + 1 - commentLines.size;
};

const getParameterName = (parameter: ESTree.ParamPattern) => {
  const pattern =
    parameter.type === "TSParameterProperty"
      ? parameter.parameter
      : parameter.type === "RestElement"
        ? parameter.argument
        : parameter;

  const binding = pattern.type === "AssignmentPattern" ? pattern.left : pattern;

  return binding.type === "Identifier" ? binding.name : null;
};

export const getParameterNames = (node: FunctionNode) =>
  node.params.map(getParameterName).filter((name) => name !== "this");

const isVoidType = (type: ESTree.TSType): boolean => {
  if (voidTypes.has(type.type)) return true;

  if (
    type.type !== "TSTypeReference" ||
    type.typeName.type !== "Identifier" ||
    type.typeName.name !== "Promise"
  ) {
    return false;
  }

  const [resolved] = type.typeArguments?.params ?? [];

  return resolved !== undefined && isVoidType(resolved);
};

const isAccessorWithoutResult = (node: FunctionNode) => {
  const owner = node.type === "TSMethodSignature" ? node : node.parent;

  return (
    (owner.type === "MethodDefinition" ||
      owner.type === "TSAbstractMethodDefinition" ||
      owner.type === "TSMethodSignature") &&
    (owner.kind === "constructor" || owner.kind === "set")
  );
};

export const isReturnRequired = (node: FunctionNode, returnsValue: boolean) => {
  if (isAccessorWithoutResult(node)) return false;

  const annotation = node.returnType?.typeAnnotation;

  if (annotation?.type === "TSTypePredicate") return !annotation.asserts;

  if (annotation) return !isVoidType(annotation);

  if (node.type === "TSMethodSignature") return false;

  if (node.generator) return true;

  if (node.type === "ArrowFunctionExpression" && node.expression) {
    return (
      node.body.type !== "UnaryExpression" || node.body.operator !== "void"
    );
  }

  return returnsValue;
};

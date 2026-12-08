import type { Context, Fixer, SourceCode, Span } from "@oxlint/plugins";

type Pair = readonly [Span, Span];

export interface Padding {
  messageId: string;
  blankLine: boolean;
}

export const requireBlankLine = (messageId: string): Padding => ({
  messageId,
  blankLine: true,
});

export const forbidBlankLine = (messageId: string): Padding => ({
  messageId,
  blankLine: false,
});

export const pairAdjacent = <Item>(items: readonly Item[]) =>
  items.slice(1).map((next, index) => [items[index]!, next] as const);

export const isMultiline = (span: Span) =>
  span.loc.start.line !== span.loc.end.line;

export const hasBlankLine = ([before, after]: Pair) =>
  after.loc.start.line - before.loc.end.line > 1;

const findBlankGaps = (sourceCode: SourceCode, previous: Span, next: Span) => {
  const between = sourceCode.getTokensBetween(previous, next, {
    includeComments: true,
  });

  return pairAdjacent([previous, ...between, next]).filter(hasBlankLine);
};

export const removeBlankLines =
  (sourceCode: SourceCode, gaps: readonly Pair[]) => (fixer: Fixer) =>
    gaps.map(([before, after]) => {
      const line = sourceCode.lines[after.loc.start.line - 1]!;
      const indentation = line.slice(0, after.loc.start.column);

      return fixer.replaceTextRange(
        [before.range[1], after.range[0]],
        `\n${indentation}`,
      );
    });

const insertBlankLine =
  (sourceCode: SourceCode, previous: Span, next: Span) => (fixer: Fixer) => {
    const trailing = sourceCode
      .getTokensBetween(previous, next, { includeComments: true })
      .filter((span) => span.loc.start.line === previous.loc.end.line);

    const anchor = trailing.at(-1) ?? previous;
    const sameLine = next.loc.start.line === anchor.loc.end.line;

    return fixer.insertTextAfter(anchor, sameLine ? "\n\n" : "\n");
  };

export const enforcePadding = <Item extends Span>(
  context: Context,
  items: readonly Item[],
  choosePadding: (previous: Item, next: Item) => Padding | null,
) => {
  const { sourceCode } = context;

  for (const [previous, next] of pairAdjacent(items)) {
    const expected = choosePadding(previous, next);

    if (!expected) continue;

    const gaps = findBlankGaps(sourceCode, previous, next);

    if (expected.blankLine && gaps.length > 0) continue;
    if (!expected.blankLine && gaps.length === 0) continue;

    context.report({
      node: next,
      messageId: expected.messageId,
      fix: expected.blankLine
        ? insertBlankLine(sourceCode, previous, next)
        : removeBlankLines(sourceCode, gaps),
    });
  }
};

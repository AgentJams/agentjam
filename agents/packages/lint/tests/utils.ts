import { MIN_DOCUMENTED_LINES } from "../src/constants.ts";

export const statementLines = (count: number, indentation = "  ") =>
  Array.from(
    { length: count },
    (_, index) => `${indentation}step${index}(task);`,
  ).join("\n");

export const longBody = (indentation = "  ") =>
  statementLines(MIN_DOCUMENTED_LINES, indentation);

export const shortBody = (indentation = "  ") =>
  statementLines(MIN_DOCUMENTED_LINES - 1, indentation);

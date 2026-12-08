import { DEFAULT_CLOSING_TOOL } from "./constants.js";
import type { FinishGate } from "./types.js";

export const refusalsNote = ({
  refusals,
  maxRefusals,
  closingTool = DEFAULT_CLOSING_TOOL,
}: FinishGate) => {
  const left = maxRefusals - refusals;

  return left > 0
    ? `${closingTool} can be refused ${left} more ${left === 1 ? "time" : "times"} before the work is delivered as it stands.`
    : `The next ${closingTool} delivers the work as it stands.`;
};

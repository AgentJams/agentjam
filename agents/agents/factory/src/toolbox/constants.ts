import type { ToolboxWording } from "@agentjam/lib-harness";

// INVARIANT: `obs chart` prints the chart it saves as a `view: <path>` line, which is how the
// toolbox knows to show it, and skills/log-analysis holds the file `skillFile` names.
export const TOOLBOX_WORDING: ToolboxWording = {
  bash:
    "The sandbox is offline and holds only the evidence your tools pulled into it. Charts that obs chart " +
    "makes are shown to you with the output.",
  view: "Shows you an image in the sandbox, such as a chart, or returns a text file's contents",
  slowCommands: "Queries over large log files need more",
  missingImage: "Make a chart with obs chart.",
  skillFile: "references/duckdb-recipes.md",
};

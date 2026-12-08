import type { ToolboxWording } from "@agentjam/lib-harness";

// INVARIANT: `res chart` and a browse script's `res.shot` print each image they make as a
// `view: <path>` line, which is how the toolbox knows to show it.
export const TOOLBOX_WORDING: ToolboxWording = {
  bash:
    "The sandbox reaches the web over HTTP and HTTPS. `res` finds and saves sources, records quotes, checks " +
    "citations, draws charts and exports the report: run `res --help`. Charts that res chart draws and " +
    "screenshots a browse script takes are shown to you with the output.",
  view: "Shows you an image in the sandbox, such as a chart or a screenshot, or returns a text file's contents",
  slowCommands:
    "A browse script, a large download or a long analysis needs more",
  missingImage:
    "Draw a chart with res chart, or take a screenshot in a browse script with res.shot(page, name).",
  skillFile: "references/operators.md",
};

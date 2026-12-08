import type { ToolboxWording } from "@agentjam/lib-harness";

export const TOOLBOX_WORDING: ToolboxWording = {
  bash:
    "The sandbox reaches only the website under test, through a proxy that refuses everything else " +
    "and records every request for the website's owner.",
  view: "Shows you an image in the sandbox, such as a screenshot a browser script took, or returns a text file's contents",
  slowCommands: "sec map, sec check scan and browser scripts can need more",
  missingImage: "Take a screenshot with a Playwright script and view its file.",
  skillFile: "references/evidence.md",
};

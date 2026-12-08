import type { ToolboxWording } from "@agentjam/lib-harness";

export const TOOLBOX_WORDING: ToolboxWording = {
  bash:
    "The sandbox is offline and holds Python 3.12, DuckDB, jq and the leads command. " +
    "Nothing here reaches the web: search with searchPeople and searchWeb instead.",
  view: "Returns a text file's contents from the sandbox, such as icp.json or a file of leads",
  slowCommands: "Nothing here should need more",
  missingImage: "This project holds no images.",
  skillFile: "references/rubric.md",
};

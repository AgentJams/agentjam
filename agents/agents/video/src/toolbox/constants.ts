import type { ToolboxWording } from "@agentjam/lib-harness";
import { WORKSPACE_DIR } from "../sandbox/constants.js";

// INVARIANT: these match PROJECT and SKILLS in template/studio/common.py.
export const PROJECT_DIR = `${WORKSPACE_DIR}/project`;
export const SKILLS_DIR = `${WORKSPACE_DIR}/skills`;

// INVARIANT: `vid snap` and `vid strip` print each sheet they make as a `view: <path>` line, which
// is how the toolbox knows to show it.
export const TOOLBOX_WORDING: ToolboxWording = {
  bash: "The sandbox is offline. Frame sheets that vid snap and vid strip make are shown to you with the output.",
  view: "Shows you an image in the sandbox, such as a frame sheet, or returns a text file's contents",
  slowCommands: "Renders and long ffmpeg jobs need more",
  missingImage: "Make a sheet with vid snap or vid strip.",
  skillFile: "references/easing.md",
};

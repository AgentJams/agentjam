import { Toolbox } from "@agentjam/lib-harness";
import { SandboxCommands } from "../sandbox/commands.js";
import { OUTPUTS_DIR, WORKSPACE_DIR } from "../sandbox/constants.js";
import { PROJECT_DIR, SKILLS_DIR, TOOLBOX_WORDING } from "./constants.js";

export const ToolboxServices = new Toolbox({
  layout: {
    root: WORKSPACE_DIR,
    project: PROJECT_DIR,
    skills: SKILLS_DIR,
    uploads: `${WORKSPACE_DIR}/uploads`,
    outputs: OUTPUTS_DIR,
  },
  commands: SandboxCommands,
  wording: TOOLBOX_WORDING,
});

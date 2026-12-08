import { Toolbox, WorkspaceCommands } from "@agentjam/lib-harness";
import { WORKSPACE_LAYOUT } from "../sandbox/constants.js";
import { TOOLBOX_WORDING } from "./constants.js";

export const ToolboxServices = new Toolbox({
  layout: WORKSPACE_LAYOUT,
  commands: WorkspaceCommands,
  wording: TOOLBOX_WORDING,
});

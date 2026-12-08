import {
  Toolbox,
  WorkspaceCommands,
  type ToolboxContext,
} from "@agentjam/lib-harness";
import type { ToolSet } from "ai";
import { workbench } from "../sandbox/services.js";
import { redacted } from "../sandbox/utils.js";
import { TOOLBOX_WORDING } from "./constants.js";

const toolbox = new Toolbox({
  layout: workbench.layout,
  commands: WorkspaceCommands,
  wording: TOOLBOX_WORDING,
});

class Services {
  public tools(
    context: ToolboxContext,
    secrets: string[],
    closing: ToolSet = {},
  ): ToolSet {
    // INVARIANT: no tool in the returned set hands the model text a secret is still in, whatever the
    // tool ran, read or was told by the sandbox, so a loop's own tools are passed in here rather than
    // beside the returned set.
    return toolbox.tools(
      { ...context, filter: (text) => redacted(text, secrets) },
      closing,
    );
  }
}

export const ToolboxServices = new Services();

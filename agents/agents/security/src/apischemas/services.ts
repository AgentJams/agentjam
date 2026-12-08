import type { Workspace } from "@agentjam/lib-harness";
import { AgentDeclinedError, type Attachment } from "@agentjam/sdk";
import { attachmentText } from "../attachments/utils.js";
import { workbench } from "../sandbox/services.js";
import {
  MAX_SCHEMA_BYTES,
  SCHEMA_COMMAND,
  SCHEMA_DIR,
  SCHEMA_MANIFEST,
  SCHEMA_TIMEOUT_MS,
} from "./constants.js";
import type { ApiSchema, FoundSchema } from "./types.js";
import { readApiSchema } from "./utils.js";

class Services {
  public async found(
    attachments: Attachment[],
  ): Promise<FoundSchema | undefined> {
    for (const file of attachments) {
      const text = await attachmentText(file, MAX_SCHEMA_BYTES);
      const schema = text === undefined ? undefined : readApiSchema(text);

      if (schema !== undefined) {
        return { schema, source: file };
      }
    }

    return undefined;
  }

  public async install(
    workspace: Workspace,
    { file, format, text }: ApiSchema,
    url: string,
    signal: AbortSignal,
  ) {
    await workbench.writeFile(workspace, `${SCHEMA_DIR}/${file}`, text);

    await workbench.writeFile(
      workspace,
      SCHEMA_MANIFEST,
      JSON.stringify({ file, format, endpoint: url }),
    );

    const { exitCode, output } = await workbench.run(
      workspace,
      SCHEMA_COMMAND,
      SCHEMA_TIMEOUT_MS,
      signal,
    );

    if (exitCode !== 0) {
      throw new AgentDeclinedError(
        `The attached schema couldn't be read, so nothing was tested: ${output.trim()}`,
      );
    }

    return output.trim();
  }
}

export const ApiSchemaServices = new Services();

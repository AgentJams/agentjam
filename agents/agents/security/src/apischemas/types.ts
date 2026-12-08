import type { Attachment } from "@agentjam/sdk";

export type ApiSchemaFormat = "openapi" | "graphql";

/** An API's schema as its requester attached it, which `template/sec/apischema.py` reads in the sandbox. */
export interface ApiSchema {
  format: ApiSchemaFormat;
  /** The name the schema is written under in the project's `schema/` directory. */
  file: string;
  text: string;
}

/** The API schema found among a task's files, and the file it was read from. */
export interface FoundSchema {
  schema: ApiSchema;
  source: Attachment;
}

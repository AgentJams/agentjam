import {
  GRAPHQL_INTROSPECTION_FILE,
  GRAPHQL_SDL_FILE,
  OPENAPI_JSON_FILE,
  OPENAPI_YAML_FILE,
} from "./constants.js";
import type { ApiSchema } from "./types.js";

const parsedJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const jsonSchema = (document: unknown, text: string): ApiSchema | undefined => {
  if (!isRecord(document)) {
    return undefined;
  }

  if (isRecord(document.paths)) {
    return { format: "openapi", file: OPENAPI_JSON_FILE, text };
  }

  const { __schema: schema } = isRecord(document.data)
    ? document.data
    : document;

  return isRecord(schema)
    ? { format: "graphql", file: GRAPHQL_INTROSPECTION_FILE, text }
    : undefined;
};

export const readApiSchema = (text: string): ApiSchema | undefined => {
  // INVARIANT: the host only tells the formats apart. The schema itself is parsed in the sandbox,
  // by `sec schema`.
  const document = parsedJson(text);

  if (document !== undefined) {
    return jsonSchema(document, text);
  }

  if (/^(openapi|swagger)\s*:/m.test(text) && /^paths\s*:/m.test(text)) {
    return { format: "openapi", file: OPENAPI_YAML_FILE, text };
  }

  return /\b(type\s+(Query|Mutation|Subscription)\b|schema\s*\{)/.test(text)
    ? { format: "graphql", file: GRAPHQL_SDL_FILE, text }
    : undefined;
};

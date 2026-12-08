import { AgentJamError } from "../errors.js";
import type { Delegate, JsonObject } from "../types.js";

type FieldType =
  "string" | "integer" | "number" | "boolean" | "array" | "object";

type PropertySchema = {
  type: FieldType | [FieldType, "null"];
  description: string;
  enum?: (string | null)[];
  items?: { type: "string"; enum?: string[] } | InputSchema;
  properties?: Record<string, PropertySchema>;
  required?: string[];
  additionalProperties?: false;
};

/** A JSON Schema compatible with OpenAI's strict mode: every field is required, and optional ones are nullable. */
export type InputSchema = {
  type: "object";
  properties: Record<string, PropertySchema>;
  required: string[];
  additionalProperties: false;
};

export type Input = Record<string, unknown>;

/**
 * A tool argument: a string described by the text, or a typed field. `values` lists the strings a string or array
 * field allows, `fields` makes an array field a list of objects, and an object, or each object of such a list, has
 * its `fields` and may leave its `optional` ones null.
 */
export type Field =
  | string
  | { type: "integer" | "number" | "boolean"; description: string }
  | {
      type: "string" | "array";
      description: string;
      values?: readonly string[];
    }
  | {
      type: "array" | "object";
      description: string;
      fields: Record<string, Field>;
      optional?: Record<string, Field>;
    };

const property = (field: Field, nullable: boolean): PropertySchema => {
  const typed =
    typeof field === "string"
      ? { type: "string" as const, description: field }
      : field;

  const { type, description } = typed;
  const values = "values" in typed ? typed.values : undefined;
  const choices = values && [...values];
  const schema: PropertySchema = {
    type: nullable ? [type, "null"] : type,
    description,
  };

  if (typed.type === "object") {
    const { properties, required } = objectSchema(typed.fields, typed.optional);

    return { ...schema, properties, required, additionalProperties: false };
  }

  if (type === "array") {
    const items =
      "fields" in typed
        ? objectSchema(typed.fields, typed.optional)
        : { type: "string" as const, ...(choices && { enum: choices }) };

    return { ...schema, items };
  }

  if (!choices) return schema;

  return { ...schema, enum: nullable ? [...choices, null] : choices };
};

const properties = (fields: Record<string, Field>, nullable: boolean) =>
  Object.entries(fields).map(
    ([name, field]) => [name, property(field, nullable)] as const,
  );

export const objectSchema = (
  required: Record<string, Field>,
  optional: Record<string, Field> = {},
): InputSchema => ({
  type: "object",
  properties: Object.fromEntries([
    ...properties(required, false),
    ...properties(optional, true),
  ]),
  required: [...Object.keys(required), ...Object.keys(optional)],
  additionalProperties: false,
});

export const required = (input: Input, field: string) => {
  const value = input[field];
  if (typeof value !== "string" || value === "") {
    throw new AgentJamError(`"${field}" must be a non-empty string`);
  }

  return value;
};

export const optional = (input: Input, field: string) => {
  const value = input[field] ?? undefined;
  if (value !== undefined && typeof value !== "string") {
    throw new AgentJamError(`"${field}" must be a string`);
  }

  return value;
};

export const integer = (input: Input, field: string) => {
  const value = input[field];
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new AgentJamError(`"${field}" must be a whole number`);
  }

  return value;
};

export const number = (input: Input, field: string) => {
  const value = input[field];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new AgentJamError(`"${field}" must be a number`);
  }

  return value;
};

export const optionalNumber = (input: Input, field: string) =>
  input[field] == null ? undefined : number(input, field);

export const optionalInteger = (input: Input, field: string) =>
  input[field] == null ? undefined : integer(input, field);

export const optionalDate = (input: Input, field: string) => {
  const text = optional(input, field);
  if (text === undefined) return undefined;

  const date = new Date(text);
  if (Number.isNaN(date.getTime())) {
    throw new AgentJamError(`"${field}" must be an ISO 8601 date and time`);
  }

  return date;
};

export const optionalBoolean = (input: Input, field: string) => {
  const value = input[field] ?? undefined;
  if (value !== undefined && typeof value !== "boolean") {
    throw new AgentJamError(`"${field}" must be true or false`);
  }

  return value;
};

export const list = (input: Input, field: string) => {
  const value: unknown = input[field];
  const isList =
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === "string" && item !== "");

  if (!isList) {
    throw new AgentJamError(`"${field}" must be a list of non-empty strings`);
  }

  return value as string[];
};

export const optionalList = (input: Input, field: string) =>
  input[field] == null ? undefined : list(input, field);

const readJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const delegateList = (input: Input, field: string): Delegate[] => {
  const value: unknown = input[field];
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every(isJsonObject)
  ) {
    throw new AgentJamError(
      `"${field}" must be a list of objects, each naming an agent and a skill`,
    );
  }

  return value.map((delegate) => ({
    agent: required(delegate, "agent"),
    skill: required(delegate, "skill"),
  }));
};

export type FileReference = { fileId: string; taskId: string | undefined };

export const optionalFileList = (
  input: Input,
  field: string,
): FileReference[] | undefined => {
  const value: unknown = input[field] ?? undefined;
  if (value === undefined) return undefined;

  if (!Array.isArray(value) || !value.every(isJsonObject)) {
    throw new AgentJamError(
      `"${field}" must be a list of objects, each naming a file`,
    );
  }

  return value.map((reference) => ({
    fileId: required(reference, "fileId"),
    taskId: optional(reference, "taskId"),
  }));
};

export const optionalObject = (input: Input, field: string) => {
  const value = input[field] ?? undefined;
  if (value === undefined) return undefined;

  const object = typeof value === "string" ? readJson(value) : value;
  if (isJsonObject(object)) return object;

  throw new AgentJamError(
    `"${field}" must be a JSON object, or a string holding one`,
  );
};

export const choice = <Value extends string>(
  value: string | undefined,
  field: string,
  values: readonly Value[],
) => {
  if (value === undefined || values.includes(value as Value)) {
    return value as Value | undefined;
  }

  throw new AgentJamError(`"${field}" must be one of ${values.join(", ")}`);
};

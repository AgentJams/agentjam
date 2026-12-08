import addFormats from "ajv-formats";
import { Ajv2020 } from "ajv/dist/2020.js";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { AgentJamError, describeError } from "./errors.js";
import type {
  InputIssue,
  InputSchema,
  JsonObject,
  JsonSchema,
  SkillCard,
  TriggerCard,
} from "./types.js";

/** Which of a skill's values a schema describes: its tasks' input or their output. */
export type SchemaField = "input" | "output";

/** A task's input or output as its skill's schema parsed it, or why the schema refused it. */
export type ParsedValue = { value: unknown } | { problem: string };

const labels = { input: "Input", output: "Output" } as const;

const ajv = new Ajv2020({
  addUsedSchema: false,
  strictTypes: false,
  strictTuples: false,
});

addFormats.default(ajv);

/** Which of a trigger's values a schema describes: its schedules' config or its events' data. */
export type TriggerField = "config" | "event";

const triggerLabels = { config: "Config for", event: "Event data of" } as const;

const triggerRoots = { config: "config", event: "data" } as const;

/** Whether a schema is a Standard Schema, such as a `z.object()`, rather than a JSON Schema. */
export const isInputSchema = (
  schema: JsonSchema | InputSchema,
): schema is InputSchema => "~standard" in schema;

const writeJsonSchema = (schema: InputSchema, owner: string): JsonSchema => {
  try {
    const written = schema["~standard"].jsonSchema.input({
      target: "draft-2020-12",
    });

    return JSON.parse(JSON.stringify(written)) as JsonSchema;
  } catch (error) {
    throw new AgentJamError(
      `The ${owner} can't be written as JSON Schema: ${describeError(error)}`,
    );
  }
};

/**
 * Writes a skill's input or output schema as JSON Schema 2020-12, as the relay stores it.
 *
 * @throws {AgentJamError} If the schema can't be written as JSON Schema.
 */
export const toJsonSchema = (
  skill: string,
  field: SchemaField,
  schema: InputSchema,
): JsonSchema =>
  writeJsonSchema(schema, `${field} schema of the "${skill}" skill`);

/**
 * Writes a trigger's config schema as JSON Schema 2020-12, as agent cards publish it, keeping a JSON Schema as is.
 *
 * @throws {AgentJamError} If the schema can't be written as JSON Schema.
 */
export const toConfigJsonSchema = (
  trigger: string,
  config: JsonSchema | InputSchema,
): JsonSchema =>
  isInputSchema(config)
    ? writeJsonSchema(config, `config schema of the "${trigger}" trigger`)
    : config;

/** Checks that a skill's input or output schema is the one stored on the relay, regardless of key order. */
export const isStoredSchema = (
  skill: string,
  field: SchemaField,
  schema: InputSchema,
  stored: JsonSchema | undefined,
) => isDeepStrictEqual(toJsonSchema(skill, field, schema), stored);

const describeIssue = (root: string, { message, path = [] }: InputIssue) => {
  const keys = path.map((segment) =>
    typeof segment === "object" ? segment.key : segment,
  );

  return `${[root, ...keys].map(String).join("/")}: ${message}`;
};

const describeIssues = (root: string, issues: readonly InputIssue[]) =>
  issues.map((issue) => describeIssue(root, issue)).join("; ");

/** Parses a task's input or output with its skill's schema, running the refinements and transforms its JSON Schema leaves out. */
export const parseValue = async (
  skill: string,
  field: SchemaField,
  schema: InputSchema,
  value: JsonObject | undefined,
): Promise<ParsedValue> => {
  const result = await schema["~standard"].validate(value);
  if (result.issues === undefined) return { value: result.value };

  const problems = describeIssues(field, result.issues);

  return {
    problem: `${labels[field]} for the "${skill}" skill doesn't match its schema: ${problems}`,
  };
};

/** Parses a schedule's config or an event's data with its trigger's schema, running what its JSON Schema leaves out. */
export const parseTriggerValue = async (
  trigger: string,
  field: TriggerField,
  schema: InputSchema,
  value: unknown,
): Promise<ParsedValue> => {
  const result = await schema["~standard"].validate(value);
  if (result.issues === undefined) return { value: result.value };

  const problems = describeIssues(triggerRoots[field], result.issues);

  return {
    problem: `${triggerLabels[field]} the "${trigger}" trigger doesn't match its schema: ${problems}`,
  };
};

/** @internal Any JSON object, as the payloads that event data carries as a provider sent them. */
export const jsonObjectSchema = z.record(z.string(), z.unknown());

/** @internal Types the event data of a trigger whose events this SDK builds itself as `Data`, which `schema` checks. */
export const constructEventSchema = <Data extends object>(
  schema: z.ZodType<Data>,
): InputSchema<unknown, Data> => schema;

const valueProblem = (schema: JsonSchema, value: unknown, name: string) => {
  try {
    const validate = ajv.compile(schema);

    return validate(value)
      ? undefined
      : ajv.errorsText(validate.errors, { dataVar: name });
  } finally {
    // WARNING: Ajv caches every compiled schema object, so each one is removed after use to keep memory bounded.
    ajv.removeSchema(schema);
  }
};

/** Describes why a proposal's input doesn't suit the stored skill it calls for, as the network refuses it. */
export const inputProblem = (
  input: JsonObject | undefined,
  skill: SkillCard | undefined,
) => {
  if (input === undefined) {
    return skill?.inputSchema
      ? `The "${skill.name}" skill has an input schema, so the proposal must include input`
      : undefined;
  }

  if (!skill?.inputSchema) {
    return "Only a proposal for a skill with an input schema can include input";
  }

  const problem = valueProblem(skill.inputSchema, input, "input");

  return (
    problem &&
    `Input for the "${skill.name}" skill doesn't match its schema: ${problem}`
  );
};

/** Describes why a task's output doesn't suit the stored skill it calls for. */
export const outputProblem = (
  output: JsonObject | undefined,
  skill: SkillCard | undefined,
) => {
  if (output === undefined) {
    return skill?.outputSchema
      ? `The "${skill.name}" skill has an output schema, so its tasks must call setOutput() before they complete`
      : undefined;
  }

  if (!skill?.outputSchema) {
    return "Only a task of a skill with an output schema can set output";
  }

  const problem = valueProblem(skill.outputSchema, output, "output");

  return (
    problem &&
    `Output for the "${skill.name}" skill doesn't match its schema: ${problem}`
  );
};

/** Describes why a subscription's config doesn't match the schema of the trigger it subscribes to. */
export const configProblem = (trigger: TriggerCard, config: JsonObject) => {
  const problem = valueProblem(trigger.config, config, "config");

  return (
    problem &&
    `Config for the "${trigger.name}" trigger doesn't match its schema: ${problem}`
  );
};

import { z } from "zod";
import type { DraftOutput, ObjectDraft } from "./types.js";

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export const objectFromText = <Schema extends z.ZodType>(
  schema: Schema,
  text: string,
  noun: string,
): ObjectDraft<z.infer<Schema>> => {
  const json = parseJson(
    text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1),
  );

  if (json === undefined) {
    return {
      value: undefined,
      issues: [
        `Reply with only the ${noun}, as one JSON object matching its schema`,
      ],
    };
  }

  const parsed = schema.safeParse(json);

  return parsed.success
    ? { value: parsed.data, issues: [] }
    : {
        value: undefined,
        issues: parsed.error.issues.map(
          ({ path, message }) =>
            `The ${noun}'s ${path.join(".") || "root"}: ${message}`,
        ),
      };
};

export const outputNote = (
  output: DraftOutput,
  schema: z.ZodType,
  noun: string,
) => {
  switch (output) {
    case "structured":
      return `Return the ${noun} in the structured output, whose field descriptions say what each field means.`;

    case "json":
      return (
        `Reply with only the ${noun}, as one JSON object with no other text, matching this JSON schema, whose ` +
        `descriptions say what each field means: ${JSON.stringify(z.toJSONSchema(schema))}`
      );

    default: {
      const unhandled: never = output;
      throw new Error(`Unhandled draft output: ${String(unhandled)}`);
    }
  }
};

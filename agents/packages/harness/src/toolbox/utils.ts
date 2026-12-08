import type { ToolSet } from "ai";
import { posix } from "node:path";
import { z } from "zod";
import {
  IMAGE_MEDIA_TYPES,
  MAX_SHELL_SECONDS,
  VIEW_LINE,
} from "./constants.js";
import type {
  BashInput,
  ReadSkillInput,
  ResultFilter,
  ToolboxWording,
  ToolOutput,
} from "./types.js";

export const resolvedPath = (path: string, project: string, root: string) => {
  const absolute = posix.resolve(project, path.trim());

  return absolute === root || absolute.startsWith(`${root}/`)
    ? absolute
    : undefined;
};

export const imageMediaType = (path: string) =>
  IMAGE_MEDIA_TYPES[posix.extname(path).slice(1).toLowerCase()];

export const viewedPaths = (output: string) =>
  [...output.matchAll(VIEW_LINE)].map(([, path]) => path!);

export const toModelContent = ({ message, images }: ToolOutput) => ({
  type: "content" as const,
  value: [
    { type: "text" as const, text: message },
    ...images.map(({ data, mediaType }) => ({
      type: "file" as const,
      data: { type: "data" as const, data },
      mediaType,
    })),
  ],
});

export const bashInputSchema = ({
  slowCommands,
}: ToolboxWording): z.ZodType<BashInput> =>
  z.object({
    command: z
      .string()
      .describe(
        "The shell command or script, run with bash in the project directory",
      ),
    timeoutSeconds: z
      .number()
      .int()
      .min(1)
      .max(MAX_SHELL_SECONDS)
      .nullable()
      .describe(
        `How long the command may run, or null for two minutes. ${slowCommands}`,
      ),
  });

export const readSkillInputSchema = ({
  skillFile,
}: ToolboxWording): z.ZodType<ReadSkillInput> =>
  z.object({
    name: z.string().describe("The name of the skill, as listed under Skills"),
    file: z
      .string()
      .nullable()
      .describe(
        `One of the skill's own files, such as ${skillFile}, or null for its guide`,
      ),
  });

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  Object.getPrototypeOf(value) === Object.prototype;

export const filteredValue = (
  value: unknown,
  filter: ResultFilter,
): unknown => {
  if (typeof value === "string") return filter(value);

  if (Array.isArray(value))
    return value.map((item) => filteredValue(item, filter));

  // INVARIANT: an image's bytes aren't a string, so they pass as they are, and a filter can't take
  // anything out of what an image shows.
  if (!isPlainObject(value)) return value;

  return Object.fromEntries(
    Object.entries(value).map(([key, held]) => [
      key,
      filteredValue(held, filter),
    ]),
  );
};

export const filteredTools = <Tools extends ToolSet>(
  tools: Tools,
  filter: ResultFilter,
): Tools =>
  Object.fromEntries(
    Object.entries(tools).map(([name, definition]) => {
      const { execute } = definition;

      if (execute === undefined) return [name, definition];

      const filtering: typeof execute = async (input, options) =>
        filteredValue(await execute(input, options), filter);

      return [name, { ...definition, execute: filtering }];
    }),
  ) as Tools;

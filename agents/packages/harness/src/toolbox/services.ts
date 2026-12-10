import { truncate } from "@agentjam/lib-utils";
import { tool, type ToolSet } from "ai";
import { posix } from "node:path";
import { clockNote, timeIsUp } from "../clock/utils.js";
import {
  DEFAULT_SHELL_SECONDS,
  MAX_IMAGE_BYTES,
  MAX_TEXT_FILE_CHARS,
  MAX_VIEWED_IMAGES,
} from "./constants.js";
import {
  editInputSchema,
  viewInputSchema,
  writeInputSchema,
  type BashInput,
  type EditInput,
  type LoopTools,
  type ReadSkillInput,
  type ToolboxContext,
  type ToolboxSettings,
  type ToolboxTools,
  type ToolOutput,
  type ViewedImage,
  type ViewInput,
  type WriteInput,
} from "./types.js";
import {
  bashInputSchema,
  filteredTools,
  imageMediaType,
  readSkillInputSchema,
  resolvedPath,
  toModelContent,
  viewedPaths,
} from "./utils.js";

/**
 * The tools a model works with in a sandbox. Each agent creates its one toolbox, saying where its
 * sandbox keeps the project and the skills, how the sandbox is reached, and what its tools say of it.
 */
export class Toolbox {
  constructor(private readonly settings: ToolboxSettings) {}

  public tools<Own extends ToolSet = ToolboxTools>(
    context: ToolboxContext,
    own?: Own,
  ): LoopTools<Own> {
    // INVARIANT: what the model writes runs only in the task's sandbox, never on the host.
    const tools = { ...this.sandboxTools(context), ...own } as LoopTools<Own>;

    // INVARIANT: when the context has a `filter`, no result of these tools, the loop's own included, reaches
    // the model without passing through it.
    return context.filter === undefined
      ? tools
      : filteredTools(tools, context.filter);
  }

  private sandboxTools(context: ToolboxContext): ToolboxTools {
    const { wording } = this.settings;

    return {
      bash: tool({
        description: `Runs a shell command in the project directory of the sandbox and returns its output. ${wording.bash}`,
        inputSchema: bashInputSchema(wording),
        execute: (input) =>
          this.guarded(context, () => this.bash(input, context)),
        toModelOutput: ({ output }) => toModelContent(output),
      }),
      write: tool({
        description:
          "Writes a whole file in the project or the outputs directory, creating its directories",
        inputSchema: writeInputSchema,
        execute: (input) =>
          this.guarded(context, () => this.write(input, context)),
        toModelOutput: ({ output }) => toModelContent(output),
      }),
      edit: tool({
        description:
          "Replaces exact text in a file of the project, for a change smaller than rewriting it",
        inputSchema: editInputSchema,
        execute: (input) =>
          this.guarded(context, () => this.edit(input, context)),
        toModelOutput: ({ output }) => toModelContent(output),
      }),
      view: tool({
        description: wording.view,
        inputSchema: viewInputSchema,
        execute: (input) =>
          this.guarded(context, () => this.view(input, context)),
        toModelOutput: ({ output }) => toModelContent(output),
      }),
      readSkill: tool({
        description:
          "Reads one of the skills listed under Skills: its guide, or one of the files beside it",
        inputSchema: readSkillInputSchema(wording),
        execute: (input) =>
          this.guarded(context, async () => this.readSkill(input, context)),
        toModelOutput: ({ output }) => toModelContent(output),
      }),
    };
  }

  private async guarded(
    context: ToolboxContext,
    work: () => Promise<ToolOutput>,
  ): Promise<ToolOutput> {
    const { clock, steps, closingTool } = context;

    if (timeIsUp(clock)) {
      return {
        message: `Time is up. Call ${closingTool} now with what you have.\n${clockNote(clock, steps)}`,
        images: [],
      };
    }

    const { message, images } = await work();

    return { message: `${message}\n${clockNote(clock, steps)}`, images };
  }

  private async bash(
    { command, timeoutSeconds }: BashInput,
    { workspace, signal }: ToolboxContext,
  ): Promise<ToolOutput> {
    const { commands, layout } = this.settings;

    const { exitCode, output } = await commands.shell(
      workspace.sandbox,
      command,
      layout.project,
      (timeoutSeconds ?? DEFAULT_SHELL_SECONDS) * 1000,
      signal,
    );

    const shown = viewedPaths(output).slice(-MAX_VIEWED_IMAGES);

    const images = await Promise.all(
      shown.map((path) => this.image(path, workspace)),
    );

    return {
      message: `${output || "(no output)"}${exitCode === 0 ? "" : `\n[exit code ${exitCode}]`}`,
      images: images.flatMap((image) => (image ? [image] : [])),
    };
  }

  private async image(
    path: string,
    { sandbox }: ToolboxContext["workspace"],
  ): Promise<ViewedImage | undefined> {
    const { commands } = this.settings;
    const absolute = this.readablePath(path);
    const mediaType = imageMediaType(path);

    if (absolute === undefined || mediaType === undefined) return undefined;

    try {
      if ((await commands.size(sandbox, absolute)) > MAX_IMAGE_BYTES)
        return undefined;

      return { data: await commands.readBytes(sandbox, absolute), mediaType };
    } catch {
      return undefined;
    }
  }

  private readablePath(path: string) {
    const { project, root } = this.settings.layout;

    return resolvedPath(path, project, root);
  }

  private writablePath(path: string, { scope }: ToolboxContext) {
    const { project, outputs } = this.settings.layout;

    if (scope !== undefined)
      return resolvedPath(path, project, `${project}/${scope}`);

    return (
      resolvedPath(path, project, project) ??
      resolvedPath(path, project, outputs)
    );
  }

  private projectRelative(absolute: string) {
    return posix.relative(this.settings.layout.project, absolute);
  }

  private outsideScope(path: string, { scope }: ToolboxContext): ToolOutput {
    const writable =
      scope === undefined
        ? `the project and ${this.settings.layout.outputs}/`
        : `${scope}/, the one directory you write in`;

    return {
      message: `${path} is outside ${writable}. Nothing was written.`,
      images: [],
    };
  }

  private async write(
    { path, content }: WriteInput,
    context: ToolboxContext,
  ): Promise<ToolOutput> {
    const absolute = this.writablePath(path, context);

    if (absolute === undefined) return this.outsideScope(path, context);

    await this.settings.commands.write(context.workspace.sandbox, [
      { path: absolute, data: content },
    ]);

    return {
      message: `Wrote ${this.projectRelative(absolute)}, ${content.split("\n").length} lines.`,
      images: [],
    };
  }

  private async edit(
    { path, oldText, newText, replaceAll }: EditInput,
    context: ToolboxContext,
  ): Promise<ToolOutput> {
    const { commands } = this.settings;
    const absolute = this.writablePath(path, context);

    if (absolute === undefined) return this.outsideScope(path, context);

    const { sandbox } = context.workspace;

    const text = await commands
      .readText(sandbox, absolute)
      .catch(() => undefined);

    if (text === undefined)
      return {
        message: `${path} doesn't exist. Write it with the write tool.`,
        images: [],
      };

    const found = oldText === "" ? 0 : text.split(oldText).length - 1;

    if (found === 0) {
      return {
        message: `The text to replace isn't in ${path}. Read the file again and copy the text exactly.`,
        images: [],
      };
    }

    if (found > 1 && !replaceAll) {
      return {
        message: `The text to replace is in ${path} ${found} times. Include more of what surrounds it, or set replaceAll.`,
        images: [],
      };
    }

    await commands.write(sandbox, [
      { path: absolute, data: text.replaceAll(oldText, () => newText) },
    ]);

    return {
      message: `Edited ${this.projectRelative(absolute)}, replacing ${found} ${found === 1 ? "place" : "places"}.`,
      images: [],
    };
  }

  private async view(
    { path }: ViewInput,
    { workspace }: ToolboxContext,
  ): Promise<ToolOutput> {
    const { commands, wording } = this.settings;
    const absolute = this.readablePath(path);

    if (absolute === undefined)
      return {
        message: `${path} is outside the sandbox's workspace.`,
        images: [],
      };

    if (imageMediaType(path) !== undefined) {
      const image = await this.image(path, workspace);

      return image
        ? { message: `${path}:`, images: [image] }
        : {
            message: `${path} doesn't exist, or is too large to show. ${wording.missingImage}`,
            images: [],
          };
    }

    const text = await commands
      .readText(workspace.sandbox, absolute)
      .catch(() => undefined);

    return {
      message:
        text === undefined
          ? `${path} doesn't exist.`
          : truncate(text, MAX_TEXT_FILE_CHARS),
      images: [],
    };
  }

  private readSkill(
    { name, file }: ReadSkillInput,
    { skills, read }: ToolboxContext,
  ): ToolOutput {
    const skill = skills.find((candidate) => candidate.name === name);

    if (!skill) {
      return {
        message: `No skill is named ${name}; the skills are ${skills.map((candidate) => candidate.name).join(", ")}`,
        images: [],
      };
    }

    if (!read.includes(name)) read.push(name);

    if (file === null) {
      const beside =
        skill.files.length === 0
          ? ""
          : `\n\nFiles beside this guide, read with readSkill's file or at ${this.settings.layout.skills}/${name}/ in the sandbox: ` +
            skill.files.map(({ path }) => path).join(", ");

      return { message: `${skill.body}${beside}`, images: [] };
    }

    const found = skill.files.find(({ path }) => path === file.trim());

    return {
      message:
        found?.text ??
        `${name} has no file ${file}; its files are ${skill.files.map(({ path }) => path).join(", ") || "none"}`,
      images: [],
    };
  }
}

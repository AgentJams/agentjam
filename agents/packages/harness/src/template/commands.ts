import { defaultBuildLogger, Template } from "e2b";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { isNotFound } from "../workspace/utils.js";
import { BUILT_TAG_FILE } from "./constants.js";
import type { SandboxTemplate } from "./types.js";

class Commands {
  public definition({ definition }: SandboxTemplate) {
    return Template.toJSON(definition, false);
  }

  public async isBuilt(name: string) {
    const [template, tag] = name.split(":");

    try {
      return (await Template.getTags(template!)).some(
        (built) => built.tag === tag,
      );
    } catch (error) {
      if (isNotFound(error)) return false;

      throw error;
    }
  }

  public async build(
    { definition, cpuCount, memoryMB }: SandboxTemplate,
    name: string,
  ) {
    await Template.build(definition, name, {
      cpuCount,
      memoryMB,
      onBuildLogs: defaultBuildLogger(),
    });
  }

  public async files(directory: string, paths: string[]) {
    const listed = await Promise.all(
      paths.map(async (path) => {
        const absolute = join(directory, path);

        if (!(await stat(absolute)).isDirectory()) return [absolute];

        const entries = await readdir(absolute, {
          recursive: true,
          withFileTypes: true,
        });

        return entries
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name));
      }),
    );

    return [
      ...new Set(
        listed
          .flat()
          .map((file) => relative(directory, file).split(sep).join("/")),
      ),
    ];
  }

  public read(directory: string, path: string) {
    return readFile(join(directory, path));
  }

  public async recordBuiltTag(directory: string, tag: string) {
    await writeFile(join(directory, BUILT_TAG_FILE), `${tag}\n`);
  }

  public async builtTag(directory: string) {
    const text = await readFile(join(directory, BUILT_TAG_FILE), "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;

        throw error;
      },
    );

    return text?.trim();
  }
}

export const TemplateCommands = new Commands();

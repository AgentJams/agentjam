import { createHash } from "node:crypto";
import { TemplateCommands } from "./commands.js";
import { TEMPLATE_TAG_LENGTH } from "./constants.js";
import type { BuiltTemplate, SandboxTemplate } from "./types.js";
import { copiedPaths, isCopied } from "./utils.js";

class Services {
  public async tag(template: SandboxTemplate) {
    const { cpuCount, memoryMB, directory } = template;
    const definition = await TemplateCommands.definition(template);

    const hash = createHash("sha256").update(
      JSON.stringify({ definition, cpuCount, memoryMB }),
    );

    // INVARIANT: every path the definition copies is a file or a directory of `template.directory`, rather than a glob.
    const files = (
      await TemplateCommands.files(directory, copiedPaths(definition))
    )
      .filter(isCopied)
      .toSorted();

    // WARNING: E2B's own hash of copied files covers their modes and sizes on the building machine, so the
    // files are hashed here by path and contents alone, which are the same on every machine.
    for (const file of files) {
      hash
        .update(`\0${file}\0`)
        .update(await TemplateCommands.read(directory, file));
    }

    return hash.digest("hex").slice(0, TEMPLATE_TAG_LENGTH);
  }

  public async name(template: SandboxTemplate) {
    return `${template.name}:${await this.tag(template)}`;
  }

  public async build(template: SandboxTemplate): Promise<BuiltTemplate> {
    const tag = await this.tag(template);
    const name = `${template.name}:${tag}`;
    const built = !(await TemplateCommands.isBuilt(name));

    if (built) await TemplateCommands.build(template, name);

    await TemplateCommands.recordBuiltTag(template.directory, tag);

    return { name, built };
  }
}

export const TemplateServices = new Services();

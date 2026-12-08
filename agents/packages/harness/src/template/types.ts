import type { TemplateClass } from "e2b";

/** An agent's sandbox template: what its build installs and copies, and the size of the sandboxes it starts. */
export interface SandboxTemplate {
  name: string;
  definition: TemplateClass;
  cpuCount: number;
  memoryMB: number;
  /** The agent's `template/` directory. INVARIANT: it is the definition's `fileContextPath`, so the files its steps copy are read from it. */
  directory: string;
  /** The command that builds the template, which a task names when the template isn't built. */
  buildCommand?: string;
}

export interface BuiltTemplate {
  name: string;
  built: boolean;
}

/** One step of a template's definition, as `Template.toJSON` writes it. */
export interface TemplateStep {
  type: string;
  args: string[];
}

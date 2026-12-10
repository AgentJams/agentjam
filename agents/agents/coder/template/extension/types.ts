/**
 * What an output file must hold beyond existing: `text` is anything but blank, `plan` a change
 * plan, and `acceptance` a verdict on every row of the task's ledger.
 */
export type OutputShape = "text" | "plan" | "acceptance";

/** What the host asks of one pi run before it may finish, passed as JSON in the gate's flag. */
export interface GateOptions {
  taskDirectory: string;
  questionFile: string;
  outputs: string[];
  shapes: Record<string, OutputShape>;
  ledger: boolean;
  checks: boolean;
  maxRefusals: number;
  memoryCgroup: string;
  targetMs: number;
  ceilingMs: number;
  maxCents: number;
  changesDirectory?: string;
  manifest?: ManifestRules;
  descriptions?: string[];
}

/** What a pull request manifest is held to, when the task may open more than one pull request. */
export interface ManifestRules {
  file: string;
  branchPrefix: string;
  descriptionsDirectory: string;
  maxPullRequests: number;
}

/** How long a run has gone and what it has spent, against what it may. */
export interface GateClock {
  startedAt: number;
  targetMs: number;
  ceilingMs: number;
  spentCents: number;
  maxCents: number;
}

export interface GateState {
  refusals: number;
  reminders: number;
  spentCents: number;
  callsPastCeiling: number;
  memoryKills: number | undefined;
}

/** What the gate leaves in the task directory for the host: how the run's last finish went. */
export interface GateOutcome {
  finished: boolean;
  forced: boolean;
  refusals: number;
  overridden: string[];
}

export interface ManifestEntry {
  id: string;
  branch: string;
  base: string;
  title: string;
  descriptionPath: string;
  rows: string[];
}

export interface LedgerRow {
  id: string;
  text: string;
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
  killed: boolean;
}

/**
 * One of the gate's checks: what it finds wrong, and, for a check that refuses at most once a
 * task and outside the refusals a finish may have, the task directory's file recording it did.
 */
export interface GateCheck {
  find: () => Promise<string | undefined>;
  onceMarker?: string;
}

/** A `dev` command the gate runs on a change, how long it may take, and what to tell pi when it fails. */
export interface DevCheck {
  command: string[];
  timeout: number;
  advice: string;
}

export interface TextContent {
  type: "text";
  text: string;
}

export interface CustomMessageEntry {
  type: "custom_message";
  customType: string;
  content: string;
  display: boolean;
}

export interface PiContext {
  cwd: string;
}

export interface MessageEndEvent {
  message: { role: string; usage?: { cost?: { total?: number } } };
}

export interface ToolCallEvent {
  toolName: string;
  input: Record<string, unknown>;
}

export interface ToolCallBlock {
  block: true;
  reason: string;
  terminate?: boolean;
}

export interface ToolResultEvent {
  toolName: string;
  content: unknown[];
}

export interface ToolResultPatch {
  content: unknown[];
}

export interface BeforeSettleEvent {
  outcome: string;
  entries: unknown[];
}

export type TurnEndEvent = BeforeSettleEvent;

export interface SettleProposal {
  entries: unknown[];
  continue: boolean;
}

/** The part of pi's extension API the gate uses, as `@earendil-works/pi-coding-agent` provides it. */
export interface PiApi {
  registerFlag(
    name: string,
    options: { description: string; type: "string"; default: string },
  ): void;
  getFlag(name: string): string | boolean | undefined;
  exec(
    command: string,
    args: string[],
    options?: { cwd?: string; timeout?: number },
  ): Promise<CommandResult>;
  on(
    event: "message_end",
    handler: (event: MessageEndEvent, context: PiContext) => Promise<void>,
  ): void;
  on(
    event: "tool_call",
    handler: (
      event: ToolCallEvent,
      context: PiContext,
    ) => Promise<ToolCallBlock | undefined>,
  ): void;
  on(
    event: "tool_result",
    handler: (
      event: ToolResultEvent,
      context: PiContext,
    ) => Promise<ToolResultPatch | undefined>,
  ): void;
  on(
    event: "turn_end",
    handler: (
      event: TurnEndEvent,
      context: PiContext,
    ) => Promise<SettleProposal | undefined>,
  ): void;
  on(
    event: "agent_before_settle",
    handler: (
      event: BeforeSettleEvent,
      context: PiContext,
    ) => Promise<SettleProposal | undefined>,
  ): void;
}

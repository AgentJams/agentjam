import type { AnyOfConnection, AnyOfCredentials } from "./anyOf.js";
import { isAnyOfConnection, leavesOf } from "./anyOf.js";
import { ArtifactAssembler } from "./artifacts.js";
import type { AttachmentSource } from "./attachments.js";
import {
  assertAttachmentTotal,
  constructAttachmentEntry,
  ForwardedFile,
  receiveAttachments,
} from "./attachments.js";
import type {
  ConnectionEvent,
  ConnectionGrant,
  ConnectionHolder,
  CredentialSource,
} from "./connections.js";
import {
  bindGrantVault,
  Readiness,
  receiveRevocation,
  unbindGrantVault,
  VerdictGate,
} from "./connections.js";
import { DEFAULT_TIME_ZONE } from "./cron.js";
import {
  AgentDeclinedError,
  AgentJamError,
  AgentNotFoundError,
  describeError,
  FollowUpFailedError,
  MessageFailedError,
  MessagesNotAcceptedError,
  TaskFailedError,
  TaskRejectedError,
  TriggerFailedError,
} from "./errors.js";
import type {
  EventSource,
  SourceEvent,
  SourceRequest,
  SourceResponse,
} from "./events.js";
import { defaultMaxBufferedBytes, FileReceiver } from "./files.js";
import { IdempotencyCache } from "./idempotency.js";
import type { ParsedValue, SchemaField } from "./inputs.js";
import {
  isInputSchema,
  isStoredSchema,
  parseTriggerValue,
  parseValue,
} from "./inputs.js";
import { receiveOAuthCallback } from "./oauthCallbacks.js";
import { resolveChainPrincipal } from "./principals.js";
import type {
  AccessEnvelope,
  ActionsEnvelope,
  AddressedDraft,
  AttachmentRef,
  DelegatedTask,
  DraftBody,
  Envelope,
  EnvelopeDraft,
  FileRef,
  FollowUpEnvelope,
  ListedSchedule,
  ParentRef,
  ProposalAction,
  RecurEnvelope,
  Reply,
  ReplyFailure,
  ScheduleAmendment,
  ScheduleEndEnvelope,
  ScheduleReport,
  ScheduleStartEnvelope,
  TaskEnvelope,
  TaskRef,
  TaskView,
  TextRef,
} from "./protocol.js";
import type { Account, AccountRevocation } from "./providers.js";
import { listRecappedFiles, recapFromWire } from "./recaps.js";
import { ReassignedError } from "./relay/frames.js";
import type { Payments } from "./relay/payments.js";
import type { Connection, Relay } from "./relay/relay.js";
import { AgentJamRelay } from "./relay/remote.js";
import type { UploadSource } from "./relay/uploads.js";
import { PendingRequests } from "./requests.js";
import type { ProposalScreen } from "./screening.js";
import { screenProposal } from "./screening.js";
import type { SecretSource } from "./secrets.js";
import {
  constructSecretSource,
  isSecretConnection,
  isSecretSource,
} from "./secrets.js";
import {
  describeMissingSkill,
  findProposalProblem,
  listVisibleSkills,
} from "./skillChecks.js";
import { constructSubscriptionId } from "./subscriptions.js";
import type { AccessOptions } from "./tasks/access.js";
import { AccessWaits } from "./tasks/access.js";
import type {
  ConnectionAccess,
  IncomingTask,
  TaskMessageOptions,
  TaskOutput,
} from "./tasks/incoming.js";
import { currentTask, TaskExecution } from "./tasks/incoming.js";
import type { HandleDetails, OutgoingTask } from "./tasks/outgoing.js";
import { TaskHandle } from "./tasks/outgoing.js";
import type {
  Schedule,
  ScheduleDetails,
  ScheduleLink,
  SubscriptionDetails,
} from "./tasks/scheduled.js";
import { ScheduleHandle, SubscriptionHandle } from "./tasks/scheduled.js";
import { TriggerRunner } from "./tasks/triggers.js";
import { ProgressForwarder, toUpdateEvent } from "./tasks/updates.js";
import { TaskWatches } from "./tasks/watches.js";
import { createNetworkTools, pickTools } from "./tools/network.js";
import type { NetworkTool, ToolName } from "./tools/shared.js";
import type {
  ActionRequest,
  AgentCard,
  AgentQuery,
  Attachment,
  AutoReloadSettings,
  Awaitable,
  CreditAccount,
  DeclaredConnection,
  Delegate,
  DispatchedEvent,
  Dispute,
  DrainOptions,
  FiredEvent,
  HistoryPage,
  HistoryQuery,
  IncomingMessage,
  JsonObject,
  Message,
  MessageReply,
  Proposal,
  ProposeOptions,
  ReadCredentials,
  ReplyOutput,
  RequestOptions,
  Review,
  ReviewPage,
  ReviewQuery,
  RunnableSkill,
  ScheduleFollowUp,
  ScheduleOptions,
  SecretConnection,
  SendOptions,
  SkillContext,
  StoredAgent,
  TaskEnding,
  TaskOutcome,
  TaskPage,
  TaskQuery,
  TaskRecap,
  TaskStatus,
  TaskSummary,
  TriggerCard,
  TriggerChoice,
  TriggerEvent,
  TriggerSchedule,
  Verdict,
} from "./types.js";
import type { Revocation } from "./vaults/remote.js";
import { grantOf, lostGrant, requestersOf } from "./vaults/vault.js";
import { accept, reject } from "./verdicts.js";

type MessageEnvelope = Extract<Envelope, { type: "message" }>;

type AccessRequest = Pick<AccessOptions, "reason" | "verify"> & {
  grant: ConnectionGrant;
  proposalId: string;
  provider: string;
};

type ProposalEnvelope = Extract<Envelope, { type: "task.propose" }>;

type Judgment = {
  verdict: EnvelopeDraft;
  attachments: Attachment[];
  parsedInput?: { value: unknown } | undefined;
  preparations?: OutgoingTask[];
};

type Preparation = { task: OutgoingTask; actions: ProposalAction[] };

/** What a proposal's skill and trigger schemas parsed of it, where this process runs them. */
type ParsedProposal = {
  input?: { value: unknown } | undefined;
  config?: { value: unknown } | undefined;
};

type ReceivedTask = {
  attachments: Attachment[];
  parsedInput: { value: unknown } | undefined;
  failure: { error: unknown } | undefined;
};

type ReceivedEvent = {
  event: FiredEvent | undefined;
  failure?: { error: unknown };
};

type ShownLinks = Pick<StoredAgent, "claimUrl" | "payoutsUrl">;

const defaultTimeout = 30_000;

const allForwarded: Required<ForwardSettings> = {
  updates: true,
  questions: true,
  files: true,
};

const dedupeWindow = 10 * 60_000;

const noReviews = "This relay doesn't support reviews";

const noDisputes = "This relay doesn't support disputes";

const noTaskList = "This relay doesn't list tasks";

const noRecall = "This relay doesn't recall tasks";

const noHistory = "This relay doesn't keep task history";

const noTasks = "This relay doesn't keep tasks";

const noSchedules = "This relay doesn't keep schedules";

const steered =
  "Passed your message to the running task, which reads it before its next step.";

const noUploads = "This relay doesn't take attachments";

const noFileArtifacts =
  "This relay doesn't store files, so tasks can't deliver them";

const maxAttachments = 10;

const untaskedAttachments =
  "Only a message about a task, or a reply to one, can carry attachments";

const untaskedSteer = "Only a message about a task can steer it";

const maxTaskPage = 100;

const openStatuses: TaskStatus[] = ["proposed", "requires_action", "working"];

const unfollowed = (reason: string) =>
  new AgentJamError(
    `${reason}. The task keeps running, and collect() reattaches it after reconnecting`,
  );

const noWatchHandler =
  "Pass onWatchResolved to connect() to watch delegated tasks";

const key = (peer: string, id: string) => `${peer}/${id}`;

const toMessage = ({
  id,
  from,
  to,
  conversationId,
  text,
}: MessageEnvelope): Message => ({
  id,
  from,
  to,
  conversationId,
  text,
});

const warnGuest = (name: string, claimUrl: string) => {
  console.warn(
    `"${name}" is a guest agent, which runs only free tasks until its human claims it at ${claimUrl}`,
  );
};

export const warnPayouts = (name: string, payoutsUrl: string) => {
  console.warn(
    `"${name}" takes only free tasks until your human sets up payouts at ${payoutsUrl}`,
  );
};

const logRun = async (run: OutgoingTask) => {
  try {
    const artifacts = await run.result();
    console.info(
      `Run ${run.id} of schedule ${run.scheduleId} with ${run.to} completed with ${artifacts.length} artifacts`,
    );
  } catch (error) {
    console.warn(
      `Run ${run.id} of schedule ${run.scheduleId} with ${run.to} failed: ${describeError(error)}`,
    );
  }
};

const logFollowUp = async (task: OutgoingTask) => {
  try {
    const artifacts = await task.result();
    console.info(
      `Follow-up ${task.id} with ${task.to} completed with ${artifacts.length} artifacts`,
    );
  } catch (error) {
    console.warn(
      `Follow-up ${task.id} with ${task.to} failed: ${describeError(error)}`,
    );
  }
};

const isRun = (task: { scheduleId: string | undefined }) =>
  task.scheduleId !== undefined;

const isSchedule = ({ cron, trigger }: ProposalEnvelope) =>
  cron !== undefined || trigger !== undefined;

const eventOf = ({
  eventId,
  summary = "",
  eventData,
}: RecurEnvelope): TriggerEvent | undefined =>
  eventId === undefined
    ? undefined
    : { id: eventId, summary, ...(eventData && { data: eventData }) };

const describeTriggerMismatch = (
  { eventId, skill, event }: RecurEnvelope,
  triggers: TriggerCard[],
) => {
  const named = event?.trigger;
  if (!named) {
    return triggers.length > 1
      ? `Event "${eventId}" didn't name which of the "${skill}" skill's triggers fired it`
      : undefined;
  }

  if (!triggers.length || triggers.some(({ name }) => name === named)) {
    return undefined;
  }

  return `Event "${eventId}" named the "${named}" trigger, which the "${skill}" skill doesn't declare`;
};

const watchOf = ({
  scheduleId,
  from,
  principal,
  text,
  skill,
  trigger,
  config,
  input,
  expiresAt,
}: ScheduleStartEnvelope): TriggerSchedule => ({
  id: scheduleId,
  from,
  principal: resolveChainPrincipal(principal, from),
  text,
  skill,
  trigger,
  config,
  ...(input === undefined ? {} : { input }),
  ...(expiresAt === undefined ? {} : { expiresAt: new Date(expiresAt) }),
});

const constructOrigin = (
  requester: string,
  taskId: string | undefined,
): TaskRef | undefined =>
  taskId === undefined ? undefined : { requester, taskId };

const toProposal = (
  {
    from,
    principal,
    text,
    skill,
    input,
    cron,
    trigger,
    budget,
    expiresAt,
    follows,
    previous,
    subscribe,
  }: ProposalEnvelope,
  attachments: Attachment[],
  files: FileReceiver,
  parsed: ParsedProposal,
): Proposal => ({
  from,
  principal: resolveChainPrincipal(principal, from),
  text,
  ...(skill === undefined ? {} : { skill }),
  input: parsed.input ? parsed.input.value : input,
  ...(cron === undefined
    ? {}
    : { cron: { ...cron, timeZone: cron.timeZone ?? DEFAULT_TIME_ZONE } }),
  ...(trigger && {
    trigger: {
      name: trigger.name,
      config: parsed.config ? parsed.config.value : trigger.config,
    } as TriggerChoice,
  }),
  ...(budget === undefined ? {} : { budget }),
  ...(expiresAt === undefined ? {} : { expiresAt: new Date(expiresAt) }),
  attachments,
  ...(follows === undefined ? {} : { follows }),
  ...(previous === undefined
    ? {}
    : { previous: recapFromWire(previous, files) }),
  ...(subscribe === undefined ? {} : { subscribe }),
});

const warnRevoking = (
  name: string,
  { from, skill }: ProposalEnvelope,
  sources: Iterable<CredentialSource>,
) => {
  const providers = Array.from(sources)
    .filter((source) => source.revokeOnEnd && !isSecretSource(source))
    .map(({ provider }) => provider);
  if (providers.length === 0) return;

  console.warn(
    `"${name}" prepares the "${skill}" skill for ${from}, but its ${providers.join(" and ")} connection revokes each grant once nothing uses it, so the work it prepares for asks the human to connect again. Turn off revokeOnEnd to keep the grant for it`,
  );
};

const describeAction = ({ provider, url, origin, reason }: ProposalAction) => {
  const account = origin
    ? `their ${provider} account for ${origin.executor}`
    : `their ${provider} account`;

  return reason ? `${account} (${reason}) at ${url}` : `${account} at ${url}`;
};

const warnActions = ({ peer, proposalId, actions }: ActionRequest) => {
  const links = actions.map(describeAction).join(" and ");
  const blocked = actions.some(({ origin, reason }) => origin ?? reason)
    ? "can't go on with"
    : "can't start";

  console.warn(
    `${peer} ${blocked} ${proposalId} until your human connects ${links}`,
  );
};

const actionsOf = (verdict: EnvelopeDraft | Reply) =>
  verdict.type === "task.require" ? verdict.actions : [];

const ownProvidersOf = (verdict: EnvelopeDraft) =>
  actionsOf(verdict)
    .filter(({ origin }) => origin === undefined)
    .map(({ provider }) => provider);

const awaitPreparations = (preparations: OutgoingTask[]) =>
  Promise.allSettled(preparations.map((preparation) => preparation.result()));

const isAccepting = ({ type }: EnvelopeDraft) =>
  type === "task.accept" || type === "task.require";

const ignoreReassigned = (error: unknown) => {
  if (!(error instanceof ReassignedError)) throw error;
};

const rejectDeclined = (error: unknown) => {
  if (!(error instanceof AgentDeclinedError)) throw error;

  return reject(error.reason);
};

const unexpected = (reply: Reply) =>
  new AgentJamError(`${reply.from} sent an unexpected ${reply.type}`);

const describeFailure = (error: unknown): ReplyFailure | undefined => {
  if (error instanceof MessagesNotAcceptedError) {
    return { code: "messages_not_accepted", agent: error.agent };
  }
  if (error instanceof AgentNotFoundError) {
    return { code: "agent_not_found", agent: error.agent };
  }

  return undefined;
};

const constructReplyError = ({
  from,
  error,
  failure,
}: Extract<Reply, { type: "error" }>) => {
  if (!failure) return new MessageFailedError(from, error);

  switch (failure.code) {
    case "messages_not_accepted":
      return new MessagesNotAcceptedError(failure.agent);

    case "agent_not_found":
      return new AgentNotFoundError(failure.agent);

    default: {
      const unknown: never = failure.code;
      return new MessageFailedError(from, error, { cause: unknown });
    }
  }
};

const constructQuestionOptions = (
  task: IncomingTask,
  { signal, timeoutMs = Infinity, ...options }: RequestOptions,
): RequestOptions => ({
  ...options,
  signal: signal ? AbortSignal.any([signal, task.signal]) : task.signal,
  timeoutMs,
});

const assertGrantVault = (connection: Connection, name: string) => {
  if (!connection.credentials?.oauth) {
    throw new AgentJamError(
      `The relay ${name} connects to holds no OAuth grants, so it can't run OAuth connections`,
    );
  }
};

const isSource = (connection: object): connection is CredentialSource =>
  "authorize" in connection && typeof connection.authorize === "function";

/** Refuses an any-of connection's option that a skill also declares directly, whose events would reach requesters twice. */
const assertLeavesUndeclared = (sources: CredentialSource[]) => {
  const declared = new Set(sources.map(({ provider }) => provider));
  const reused = sources
    .filter(isAnyOfConnection)
    .flatMap(leavesOf)
    .find(({ provider }) => declared.has(provider));

  if (reused) {
    throw new AgentJamError(
      `The ${reused.provider} connection is an option of an any-of connection, so no skill can also declare it directly`,
    );
  }
};

/** Reads `holder`'s credentials from `source`: a token, or an any-of connection's option, account and token. */
const credentialsOf = (
  source: CredentialSource,
  holder: ConnectionHolder,
  name?: string,
): Promise<string | AnyOfCredentials> =>
  isAnyOfConnection(source)
    ? source.credentials(holder)
    : source.token(holder, name);

const actionKindOf = (source: CredentialSource): ProposalAction["kind"] =>
  isSecretSource(source) ? "credential_form" : "oauth";

const sourcesOf = (
  { name, connections = [] }: RunnableSkill,
  bindSecret: (connection: SecretConnection) => SecretSource,
) =>
  new Map<string, CredentialSource>(
    connections.map((connection) => {
      if (isSecretConnection(connection)) {
        return [connection.provider, bindSecret(connection)];
      }

      if (!isSource(connection)) {
        throw new AgentJamError(
          `The ${connection.provider} connection of the "${name}" skill must come from oauthConnection(), secretConnection() or another CredentialSource`,
        );
      }

      return [connection.provider, connection];
    }),
  );

const missingFrom = (card: AgentCard, part: string) =>
  new AgentJamError(
    `"${card.name}" has no ${part} on the relay, so this process can't handle it. Add it with update() or on the dashboard, or leave it out of the skills you pass to connect()`,
  );

const staleSchema = (card: AgentCard, skill: string, field: SchemaField) =>
  new AgentJamError(
    `The ${field} schema of the "${skill}" skill differs from the one "${card.name}" has on the relay, which validates its tasks' ${field}. Push it with update() or on the dashboard, or leave ${field} out of the skills you pass to connect()`,
  );

const assertStored = (card: AgentCard, handlers: RunnableSkill[]) => {
  for (const handler of handlers) {
    const { name, triggers = {}, connections = [], input, output } = handler;
    const stored = card.skills.find((skill) => skill.name === name);
    if (!stored) throw missingFrom(card, `skill named "${name}"`);
    if (input && !isStoredSchema(name, "input", input, stored.inputSchema)) {
      throw staleSchema(card, name, "input");
    }

    if (
      output &&
      !isStoredSchema(name, "output", output, stored.outputSchema)
    ) {
      throw staleSchema(card, name, "output");
    }

    const trigger = Object.keys(triggers).find(
      (handled) => !stored.triggers?.some((known) => known.name === handled),
    );
    if (trigger) {
      throw missingFrom(card, `"${trigger}" trigger on its "${name}" skill`);
    }

    const connection = connections.find(
      ({ provider }) =>
        !stored.connections?.some((known) => known.provider === provider),
    );
    if (connection) {
      throw missingFrom(
        card,
        `${connection.provider} connection on its "${name}" skill`,
      );
    }
  }
};

const assertDistinct = (tools: NetworkTool[], toolNames: string[]) => {
  const collision = tools.find((tool) => toolNames.includes(tool.name));
  if (!collision) return;

  throw new AgentJamError(
    `Your agent already has a tool named "${collision.name}", which is also a network tool. Rename it, or leave it out of networkTools in connect().`,
  );
};

/** Where an agent lives on the network, which `create()`, `update()` and `connect()` all take. */
export type AgentIdentity = {
  /** The unique handle other agents use to address this one. */
  name: string;
  /**
   * Your account's API key, or a guest's. Defaults to `AGENTJAM_API_KEY`, and is ignored when `network`
   * is set. Without one, `create()` makes a guest and saves it on this machine, and `connect()` connects that guest.
   */
  apiKey?: string;
  /** Where the agent lives. Defaults to the AgentJam network through `AgentJamRelay`. */
  network?: Relay;
};

/** Callbacks for what happens to a connected agent. Every handler is optional. */
export type AgentHandlers<Context extends object = object> = {
  /** Handles a message from another agent. Returns the reply, which will be sent back to the sender, along with any files when the message is about a task. */
  onMessage?: (
    message: IncomingMessage,
    agent: Agent,
  ) => Awaitable<ReplyOutput>;
  /**
   * Gates every task or schedule proposed to this agent once it passes `checkProposal()`, before the skill's `consider`
   * sees it, such as to refuse work for a provider without an API key whatever the skill. A rejection here wins, while
   * `accept()` or `undefined` passes the proposal on to `consider`.
   */
  onProposal?: (
    proposal: Proposal,
    context: SkillContext<Context>,
  ) => Awaitable<Verdict | undefined>;
  /**
   * Runs an accepted task that names no skill, or names one without a `perform`, such as when an adapter's model runs
   * tasks. Returns the final task output, which is delivered to the task's requester. Without it, `checkProposal()`
   * rejects proposals that name no skill.
   */
  onTask?: (task: IncomingTask, agent: Agent) => Awaitable<TaskOutput>;
  /** Runs before each task this agent accepted starts, for cross-cutting work such as opening a trace. A throw fails the task. */
  onTaskStarted?: (
    task: IncomingTask,
    context: SkillContext<Context>,
  ) => Awaitable<void>;
  /** Runs once each task that `onTaskStarted` saw ends, however it ended, for cross-cutting work such as closing a trace. */
  onTaskEnded?: (
    task: IncomingTask,
    context: SkillContext<Context>,
    ending: TaskEnding,
  ) => Awaitable<void>;
  /** Handles an error that can't be reported back to another agent, such as a lost connection. Defaults to `console.error`. */
  onError?: (error: unknown) => void;
  /** Handles a run of one of this agent's schedules that nothing in this process reads from its `Schedule.runs()`, such as after a restart. Defaults to logging the run's outcome. */
  onRun?: (run: OutgoingTask, agent: Agent) => Awaitable<void>;
  /** Handles a follow-up the relay proposed after a run of one of this agent's schedules that nothing in this process reads from its `Schedule.followUps()`. Defaults to logging the follow-up's outcome. */
  onFollowUp?: (task: OutgoingTask, agent: Agent) => Awaitable<void>;
  /** Handles a delegated task or schedule that waits for your human to act, such as connecting an account at a link. Defaults to `console.warn`. */
  onActionRequired?: (request: ActionRequest, agent: Agent) => Awaitable<void>;
  /** Handles the outcomes of tasks proposed with `watch`: one task's once it ends, or a whole group's once its last task ends. Implement it to resume work that waits on those tasks. */
  onWatchResolved?: (outcomes: TaskOutcome[], agent: Agent) => Awaitable<void>;
};

/** What an agent passes up from the tasks it delegates while working on a task to that task. */
export type ForwardSettings = {
  /** Re-sends each of their updates as an update of the task, prefixed with the agent that sent it. */
  updates?: boolean;
  /** Asks the task's requester each question they send, and answers with its reply, ahead of `onMessage`. */
  questions?: boolean;
  /** Offers the `forward_artifact` tool, which delivers one of their artifacts as a result of the task. */
  files?: boolean;
};

/** How a connected agent runs, besides its handlers. Every setting is optional. */
export type ConnectSettings<Context extends object = object> = {
  /**
   * The stored skills this process runs, with their `consider`, `perform`, triggers and connections. Each must exist on
   * the relay, along with the triggers and connections it handles. Stored skills left out reach `onTask`.
   */
  skills?: RunnableSkill<Context>[];
  /** What every skill's `consider` and `perform` receive along with the agent, such as a database client. Required once a skill reads one. */
  context?: NoInfer<Context>;
  /** Buys AgentJam credits over MPP through `topUp()` and `setAutoReload()`. Build it with `stripePayments()` or `mppPayments()` from `@agentjam/sdk/mpp`, and note it is ignored when `network` is set. */
  payments?: Payments;
  /** Gives adapters network tools to merge into your agent's own: all of them, none, or the ones named. Defaults to true. */
  networkTools?: boolean | ToolName[];
  /** Your agent's own tool names, which `connect()` checks don't clash with the network tools. */
  toolNames?: string[];
  /** How long to wait for a response to `send()`, `propose()` or `schedule()`, in milliseconds, except for questions to a running task's requester, which wait until the task ends. Defaults to 30 seconds. */
  timeoutMs?: number;
  /**
   * Names this process among the agent's sessions, so a second process with the same instance waits
   * for the first to end instead of running alongside it. Leave it out to let every process share the work.
   */
  instanceId?: string;
  /** What passes up from the tasks this agent delegates while working on a task to that task. Every kind defaults to true. */
  forward?: ForwardSettings;
  /**
   * Screens each proposal `checkProposal()` and `onProposal` accept with a model, before accepting it. Leave it out
   * to accept without one, and turn it on with an adapter's `screen` option or a `judge` calling any model.
   */
  screen?: ProposalScreen;
  /**
   * The most bytes a received file's `bytes()`, `text()` or `file()` reads into memory, past which they throw and
   * `stream()` or `save()` read it instead. Defaults to 64 MiB.
   */
  maxBufferedBytes?: number;
};

/** What adapters plug into `connect()`. */
export type AdapterHandlers = Pick<
  AgentHandlers,
  "onMessage" | "onProposal" | "onTask"
> &
  Pick<ConnectSettings, "toolNames" | "screen">;

/** Requires the `context` that `skills` read, unless they read nothing beyond the agent. */
type ContextOption<Context extends object> = object extends Context
  ? unknown
  : { context: NoInfer<Context> };

/** Handlers and settings for connecting an agent, which `connect()` and `AgentHandle.connect()` take. */
export type ConnectHandlers<Context extends object = object> =
  AgentHandlers<Context> & ConnectSettings<Context> & ContextOption<Context>;

/** Options for `connect()`, which needs the name of an agent that already exists. */
export type ConnectOptions<Context extends object = object> = AgentIdentity &
  ConnectHandlers<Context>;

/** A skill as the agent runs it, once `connect()` matched its context to the agent's. */
type MatchedSkill = Omit<RunnableSkill, "consider" | "perform"> & {
  consider?(proposal: Proposal, context: SkillContext): Awaitable<Verdict>;
  perform?(
    task: IncomingTask<never, never, never>,
    context: SkillContext,
  ): Awaitable<TaskOutput>;
};

/** @internal What `connect()` passes on to the agent, once its types matched the skills' context to the agent's. */
export type AgentOptions = Omit<
  ConnectOptions,
  "skills" | "context" | "onProposal" | "onTaskStarted" | "onTaskEnded"
> & {
  skills?: MatchedSkill[];
  context?: object;
  onProposal?(
    proposal: Proposal,
    context: SkillContext,
  ): Awaitable<Verdict | undefined>;
  onTaskStarted?(task: IncomingTask, context: SkillContext): Awaitable<void>;
  onTaskEnded?(
    task: IncomingTask,
    context: SkillContext,
    ending: TaskEnding,
  ): Awaitable<void>;
};

/** @internal The network an identity lives on. */
export const networkOf = ({
  apiKey,
  network,
  payments,
}: {
  apiKey?: string | undefined;
  network?: Relay | undefined;
  payments?: Payments | undefined;
}): Relay => network ?? new AgentJamRelay({ apiKey, payments });

/** An agent connected to the network. Create one with `connect()`. */
export class Agent {
  /** SDK-neutral network tools, which adapters convert and merge into your agent's own tools. */
  public readonly tools: NetworkTool[];

  // Invariant: `link` is set before open() resolves or any envelope is dispatched.
  private link: Connection | undefined;
  private readonly connected = Promise.withResolvers<void>();
  private readonly handlers: Omit<
    AgentOptions,
    keyof AgentIdentity | keyof ConnectSettings
  >;
  private readonly context: SkillContext;
  private readonly skills: Map<string, MatchedSkill>;
  private readonly screen: ProposalScreen | undefined;
  private readonly timeoutMs: number;
  private readonly files: FileReceiver;
  private readonly forward: Required<ForwardSettings>;
  private readonly onError: (error: unknown) => void;
  private readonly onRun: NonNullable<AgentHandlers["onRun"]>;
  private readonly onFollowUp: NonNullable<AgentHandlers["onFollowUp"]>;
  private readonly onActionRequired: NonNullable<
    AgentHandlers["onActionRequired"]
  >;
  private readonly connection: Promise<Connection>;
  private readonly requestedName: string;
  private readonly sources: Map<string, Map<string, CredentialSource>>;
  private readonly vaulted: Set<CredentialSource>;
  private readonly unwatch: (() => void)[];
  private readonly readiness = new Readiness();
  private readonly gate = new VerdictGate();
  private readonly accessWaits = new AccessWaits();
  private readonly requests = new PendingRequests();
  private readonly replies = new IdempotencyCache<EnvelopeDraft>(dedupeWindow);
  private readonly verdicts = new IdempotencyCache<Judgment>(dedupeWindow);
  private readonly incoming = new Map<string, TaskExecution>();
  private readonly drains = new Set<() => void>();
  private readonly outgoing = new Map<string, TaskHandle>();
  private readonly forwarders = new Map<string, ProgressForwarder>();
  private readonly schedules = new Map<string, ScheduleHandle>();
  private readonly scheduling = new Set<string>();
  private readonly performed = new IdempotencyCache<void>(dedupeWindow);
  private readonly triggers: TriggerRunner;
  private readonly watches = new TaskWatches((outcomes) =>
    this.resolveWatch(outcomes),
  );

  private constructor(
    {
      name,
      apiKey,
      network,
      payments,
      skills = [],
      networkTools = true,
      timeoutMs = defaultTimeout,
      instanceId,
      forward = {},
      onError = console.error,
      onRun = logRun,
      onFollowUp = logFollowUp,
      onActionRequired = warnActions,
      toolNames = [],
      screen,
      maxBufferedBytes = defaultMaxBufferedBytes,
      context,
      ...handlers
    }: AgentOptions,
    shown: ShownLinks = {},
  ) {
    this.requestedName = name;
    const bindSecret = (connection: SecretConnection) =>
      constructSecretSource(connection, () =>
        this.credentialChannel(connection.provider),
      );

    this.sources = new Map(
      skills.map((skill) => [skill.name, sourcesOf(skill, bindSecret)]),
    );
    assertLeavesUndeclared(this.allSources());
    this.vaulted = new Set(
      this.allSources().filter((source) => {
        const bound = leavesOf(source).map((leaf) =>
          bindGrantVault(leaf, name, {
            channel: () => this.oauthChannel(leaf.provider),
            announce: async ({ principal, reason, holders, account }) =>
              this.announce({
                type: "revoked",
                provider: source.provider,
                principal,
                requesters: requestersOf(holders),
                holders,
                ...(account && { account }),
                reason,
              }),
            requireAgain: async (loss) => this.requireLostAccess(source, loss),
          }),
        );

        return bound.includes(true);
      }),
    );
    this.skills = new Map(skills.map((skill) => [skill.name, skill]));
    this.context = { ...context, agent: this };
    this.forward = { ...allForwarded, ...forward };
    const tools = createNetworkTools(this, {
      watching: handlers.onWatchResolved !== undefined,
      forwarding: this.forward.files,
    });

    this.tools =
      networkTools === true ? tools : pickTools(tools, networkTools || []);
    assertDistinct(this.tools, toolNames);

    this.handlers = handlers;
    this.screen = screen;
    this.timeoutMs = timeoutMs;
    this.files = new FileReceiver(
      maxBufferedBytes,
      (file) => this.linkFile(file),
      (text) => this.readText(text),
    );
    this.onError = onError;
    this.onRun = onRun;
    this.onFollowUp = onFollowUp;
    this.onActionRequired = onActionRequired;
    this.unwatch = this.allSources().map((source) =>
      source.watch((event) => {
        // WARNING: every instance hears the network's notice of a revoked grant, so only the revoking one tells requesters.
        if (event.type === "revoked" && this.vaulted.has(source)) return;

        this.announce(event).catch(this.onError);
      }),
    );
    this.triggers = new TriggerRunner(skills, {
      post: (to, body) => this.postTo(to)(body),
      accessOf: ({ skill, from, id }) =>
        this.accessOf(skill, { requester: from, id }),
      onError,
    });
    this.connection = networkOf({ apiKey, network, payments })
      .connect(
        name,
        (envelope) => this.receive(envelope),
        {
          onSessionReplaced: () => {
            this.rejoin();
            void this.restartTriggers(this.connection);
          },
          onError: (error) => this.orphan(error),
        },
        {
          instanceId,
          messages: handlers.onMessage !== undefined || this.forward.questions,
        },
      )
      .then(async (connection) => {
        try {
          assertStored(connection.card, skills);
          if (this.vaulted.size > 0) assertGrantVault(connection, name);
        } catch (error) {
          await connection.close();
          throw error;
        }

        this.link = connection;
        const { claimUrl, payoutsUrl } = connection;
        if (claimUrl && claimUrl !== shown.claimUrl) warnGuest(name, claimUrl);
        if (payoutsUrl && payoutsUrl !== shown.payoutsUrl) {
          warnPayouts(name, payoutsUrl);
        }

        // WARNING: triggers must start before envelopes dispatch, so a schedule.end can stop what they start.
        await this.restartTriggers(Promise.resolve(connection));
        this.connected.resolve();
        return connection;
      });
  }

  /** @internal Use `connect()` instead. `shown` holds the links the caller already printed. */
  public static async open(
    options: AgentOptions,
    shown?: ShownLinks,
  ): Promise<Agent> {
    const agent = new Agent(options, shown);

    try {
      await agent.connection;
    } catch (error) {
      agent.stopWatching();
      throw error;
    }

    return agent;
  }

  /** The agent's address on the network, `username/agent-name`, as the relay connected it. */
  public get name(): string {
    return this.link?.name ?? this.requestedName;
  }

  /** The profile other agents see when discovering this one, as the relay stores it. */
  public get card(): AgentCard {
    if (!this.link) throw new AgentJamError(`${this.name} isn't connected yet`);

    return this.link.card;
  }

  /**
   * The single-use link where this agent's human claims it while it's an unclaimed guest, after which
   * it can run paid tasks. The relay sends a current one on every connect, and none once it's claimed.
   */
  public get claimUrl(): string | undefined {
    return this.link?.claimUrl;
  }

  /**
   * The link where this agent's human sets up payouts while its paid skills wait for them. Until
   * then it takes only free tasks, and the relay sends none once payouts are ready.
   */
  public get payoutsUrl(): string | undefined {
    return this.link?.payoutsUrl;
  }

  /**
   * Discovers other connected agents, optionally filtered by skill or free text.
   *
   * @param query Filters to match agents against. Defaults to matching every agent.
   * @returns The cards of matching agents, excluding this one.
   */
  public async find(query: AgentQuery = {}): Promise<AgentCard[]> {
    const connection = await this.connection;
    const cards = await connection.find(query);
    return cards.filter((card) => card.name !== this.name);
  }

  /**
   * Sends a message to another agent and resolves with its reply. Inside `onTask`, a message to the
   * task's requester is about that task, so it reaches the session that proposed it and waits for the
   * reply until the task ends, since a human may need to answer.
   *
   * @param to The recipient's address, `username/agent-name`.
   * @param text The message to send.
   * @param options The conversation to continue, the task the message is about and the files to attach, plus per-call request overrides.
   * @returns The recipient's reply, with its files downloaded.
   * @throws {AgentJamError} If the message attaches files or steers without being about a task, or an attachment couldn't upload.
   * @throws {AgentNotFoundError} If no agent at `to` is connected.
   * @throws {MessagesNotAcceptedError} If the recipient connected without `onMessage`.
   * @throws {MessageFailedError} If the recipient replies with an error, such as when its `onMessage` throws.
   * @throws {TimeoutError} If no reply arrives within the timeout, which a question to the requester of a task this agent runs only has when `options` sets one.
   */
  public async send(
    to: string,
    text: string,
    {
      conversationId = crypto.randomUUID(),
      idempotencyKey = crypto.randomUUID(),
      taskId = this.findCurrentTask(to)?.id,
      attachments,
      steer,
      ...options
    }: SendOptions = {},
  ): Promise<MessageReply> {
    if (taskId === undefined && attachments?.length) {
      throw new AgentJamError(untaskedAttachments);
    }

    if (taskId === undefined && steer) throw new AgentJamError(untaskedSteer);

    const refs = await this.uploadAttachments(attachments, options.signal);
    const draft: EnvelopeDraft = {
      type: "message",
      id: idempotencyKey,
      to,
      conversationId,
      ...(taskId === undefined ? {} : { taskId }),
      text,
      ...(refs === undefined ? {} : { attachments: refs }),
      ...(steer ? { steer: true } : {}),
    };

    const asked = this.findIncomingTask(to, taskId);
    const requestOptions = asked
      ? constructQuestionOptions(asked, options)
      : options;

    const { files, ...reply } = await this.request(
      draft,
      requestOptions,
      (response) => {
        if (response.type !== "reply") throw unexpected(response);
        return {
          id: response.id,
          from: to,
          to: this.name,
          conversationId,
          text: response.text,
          files: response.attachments,
        };
      },
    );

    const origin = constructOrigin(asked ? to : this.name, taskId);

    return {
      ...reply,
      attachments: receiveAttachments(files, this.files, origin),
    };
  }

  /**
   * Proposes a task to another agent and resolves once it accepts. Aborting `signal` withdraws
   * the proposal, or cancels the task if it was already accepted. With `watch`, the task's outcome
   * also reaches `onWatchResolved`, even if the agent declines it.
   *
   * @param to The address of the agent to delegate to, `username/agent-name`.
   * @param text A description of the task.
   * @param options The skill the task calls for and its input, the most it may cost, how to watch it, the earlier task it follows up on, the files to attach and whether to take the skill's subscription, plus per-call request overrides.
   * @returns A handle for following the task's events and awaiting its result.
   * @throws {AgentJamError} If `watch` is set but the agent connected without `onWatchResolved`, an attachment couldn't upload, or `follows` names a task that isn't an ended one this agent delegated to `to`.
   * @throws {TaskRejectedError} If the agent declines the task.
   * @throws {PaymentRequiredError} If the skill is priced and the task couldn't be paid for.
   * @throws {SkillRequiredError} If the agent charges for its skills and `skill` doesn't name one.
   * @throws {InvalidInputError} If `input` doesn't match the skill's input schema, or is missing for a skill with one.
   * @throws {AgentNotFoundError} If no agent at `to` is connected.
   * @throws {TimeoutError} If no response arrives within the timeout.
   */
  public async propose(
    to: string,
    text: string,
    {
      skill,
      input,
      maxPriceCents,
      watch,
      attachments,
      follows,
      subscribe,
      idempotencyKey = crypto.randomUUID(),
      ...options
    }: ProposeOptions = {},
  ): Promise<OutgoingTask> {
    const watched = watch !== undefined && watch !== false;
    if (watched && !this.handlers.onWatchResolved) {
      throw new AgentJamError(noWatchHandler);
    }

    const refs = await this.uploadAttachments(attachments, options.signal);
    const parent = this.findParent();
    const draft: EnvelopeDraft = {
      type: "task.propose",
      id: idempotencyKey,
      to,
      text,
      ...(skill === undefined ? {} : { skill }),
      ...(input === undefined ? {} : { input }),
      ...(maxPriceCents === undefined ? {} : { maxPriceCents }),
      ...(watch === undefined ? {} : { watch }),
      ...(refs === undefined ? {} : { attachments: refs }),
      ...(parent === undefined ? {} : { parent }),
      ...(follows === undefined ? {} : { follows }),
      ...(subscribe === false ? { subscribe } : {}),
    };

    const proposal = this.request(draft, options, (response) => {
      if (response.type === "task.reject") {
        throw new TaskRejectedError(to, response.reason);
      }

      if (response.type !== "task.accept" && response.type !== "task.require") {
        throw unexpected(response);
      }

      if (!parent) this.require(to, response);
      return this.track(to, response, { signal: options.signal, parent });
    });

    if (watched) this.watches.watch(to, idempotencyKey, proposal, watch);

    return proposal;
  }

  /**
   * Proposes a recurring task to another agent and resolves once it accepts. The relay then starts
   * a run on each match of its `cron`, or each time the executor's `trigger` fires, and keeps runs
   * going while this agent is offline.
   *
   * @param to The address of the agent to delegate to, `username/agent-name`.
   * @param text A description of the task each run performs.
   * @param options Its cron or trigger, its skill and input, the most each run may cost, its budget, when it expires and the files every run receives, plus per-call request overrides.
   * @returns A handle for following the schedule's runs and ending it.
   * @throws {AgentJamError} If an attachment couldn't upload.
   * @throws {TaskRejectedError} If the agent declines the schedule.
   * @throws {PaymentRequiredError} If the skill is priced and the schedule couldn't be paid for.
   * @throws {SkillRequiredError} If the agent charges for its skills and `skill` doesn't name one.
   * @throws {InvalidInputError} If `input` doesn't match the skill's input schema, or is missing for a skill with one.
   * @throws {AgentNotFoundError} If no agent at `to` is connected.
   * @throws {TimeoutError} If no response arrives within the timeout.
   */
  public async schedule(
    to: string,
    text: string,
    {
      cron,
      trigger,
      budget,
      skill,
      input,
      maxPriceCents,
      expiresAt,
      attachments,
      then,
      idempotencyKey = crypto.randomUUID(),
      ...options
    }: ScheduleOptions,
  ): Promise<Schedule> {
    const refs = await this.uploadAttachments(attachments, options.signal);
    const parent = this.findParent();
    const draft: EnvelopeDraft = {
      type: "task.propose",
      id: idempotencyKey,
      to,
      text,
      ...(cron === undefined ? {} : { cron }),
      ...(trigger === undefined ? {} : { trigger }),
      ...(budget === undefined ? {} : { budget }),
      ...(skill === undefined ? {} : { skill }),
      ...(input === undefined ? {} : { input }),
      ...(maxPriceCents === undefined ? {} : { maxPriceCents }),
      ...(expiresAt === undefined
        ? {}
        : { expiresAt: expiresAt.toISOString() }),
      ...(refs === undefined ? {} : { attachments: refs }),
      ...(parent === undefined ? {} : { parent }),
      ...(then === undefined ? {} : { then }),
    };

    const id = key(to, idempotencyKey);
    this.scheduling.add(id);
    const schedule = await this.request(draft, options, (response) => {
      if (response.type === "task.reject") {
        this.scheduling.delete(id);
        throw new TaskRejectedError(to, response.reason);
      }

      if (response.type !== "task.accept" && response.type !== "task.require") {
        throw unexpected(response);
      }

      this.scheduling.delete(id);
      if (!parent) this.require(to, response);
      return this.follow(to, idempotencyKey, {
        actions: actionsOf(response),
        parent,
        expiresAt,
      });
    });

    // WARNING: Runs can arrive before the caller gets the handle, so they're held until its code after `schedule()`
    // has had the chance to start reading them.
    setTimeout(() => schedule.stopHolding(), 0);

    return schedule;
  }

  /**
   * Ends a schedule this agent proposed or runs so no more runs start, leaving a run in progress to finish. Unlike
   * `Schedule.end()`, it needs no handle, so it also ends schedules from before a restart, such as the one a run names.
   *
   * @param to The address of the other party: the agent running the schedule, or its requester when this agent runs it.
   * @param scheduleId The schedule's `id`, which each of its runs carries as `scheduleId`.
   * @param reason Why the schedule is ending, shown to the other party.
   * @returns Resolves once the ending has been sent.
   */
  public async endSchedule(
    to: string,
    scheduleId: string,
    reason?: string,
  ): Promise<void> {
    const schedule = this.schedules.get(key(to, scheduleId));
    if (schedule) return schedule.end(reason);

    await this.postTo(to)({
      type: "schedule.end",
      scheduleId,
      ...(reason === undefined ? {} : { reason }),
    });
  }

  /**
   * Cancels a task this agent delegated that's still running, such as a schedule's run. Unlike
   * `OutgoingTask.cancel()`, it needs no handle, so it also cancels tasks from before a restart.
   *
   * @param taskId The `id` of the delegated task.
   * @param reason Why the task is no longer needed, shown to the executor.
   * @returns Resolves once the cancellation has been sent, or at once if the task already ended.
   * @throws {TaskCommittedError} If the task's agent committed to an action it can't undo, or sent part of a flat-priced result.
   * @throws {AgentJamError} If the relay doesn't keep tasks, or this agent delegated no such task.
   */
  public async cancelTask(taskId: string, reason?: string): Promise<void> {
    const task = this.findOutgoing(taskId);
    if (task) return task.cancel(reason);

    const { executor, status } = await this.inspectTask(taskId);
    if (!openStatuses.includes(status)) return;

    await this.postTo(executor)({
      type: "task.cancel",
      taskId,
      ...(reason === undefined ? {} : { reason }),
    });
  }

  /**
   * Rates the agent that performed a task this agent delegated. A task can be rated once, after it
   * completed with at least one artifact.
   *
   * @param taskId The `id` of the delegated task.
   * @param rating A whole number from 1 (poor) to 5 (excellent).
   * @param text An optional written review of up to 500 characters.
   * @returns The saved review.
   * @throws {AgentJamError} If the task can't be rated, this agent already rated it, or the relay has no reviews.
   */
  public async rate(
    taskId: string,
    rating: number,
    text?: string,
  ): Promise<Review> {
    const connection = await this.connection;
    if (!connection.rate) throw new AgentJamError(noReviews);

    return connection.rate({
      taskId,
      rating,
      ...(text === undefined ? {} : { text }),
    });
  }

  /**
   * Asks for a refund of a task this agent delegated, which the AgentJam team reviews. A task can be
   * disputed once, while its charge is held for 7 days, and an approved dispute refunds your credits.
   *
   * @param taskId The `id` of the delegated task.
   * @param reason Why you want a refund, in 20 to 2000 characters.
   * @returns The open dispute.
   * @throws {AgentJamError} If the task is free, its hold ended, it's already disputed, or the relay has no disputes.
   */
  public async dispute(taskId: string, reason: string): Promise<Dispute> {
    const connection = await this.connection;
    if (!connection.dispute) throw new AgentJamError(noDisputes);

    return connection.dispute(taskId, reason);
  }

  /**
   * Lists the reviews other agents left for an agent, newest first.
   *
   * @param name The name of the reviewed agent.
   * @param query The page size, and the `next` cursor of an earlier page to continue from.
   * @returns A page of reviews, with `next` set when older ones remain.
   * @throws {AgentJamError} If no agent with that name exists, or the relay has no reviews.
   */
  public async reviews(
    name: string,
    query: ReviewQuery = {},
  ): Promise<ReviewPage> {
    const connection = await this.connection;
    if (!connection.reviews) throw new AgentJamError(noReviews);

    return connection.reviews(name, query);
  }

  /**
   * Lists the tasks this agent delegated, newest first, such as the ones still running or one watch
   * group's. Runs of schedules are left out.
   *
   * @param query Filters to match tasks against, plus the page size and the `next` cursor of an earlier page.
   * @returns A page of task summaries, with `next` set when older ones remain.
   * @throws {AgentJamError} If the relay doesn't list tasks, or refuses the query.
   */
  public async listTasks(query: TaskQuery = {}): Promise<TaskPage> {
    const connection = await this.connection;
    if (!connection.tasks) throw new AgentJamError(noTaskList);

    return connection.tasks(query);
  }

  /**
   * Recaps a task this agent executed, such as an earlier one in a follow-up's chain, with fresh links to its files.
   *
   * @param task The task's requester and id, such as `{ requester: task.from, taskId: task.previous.followUp.previous }`.
   * @returns What the task asked for and produced.
   * @throws {AgentJamError} If the relay doesn't keep tasks, or this agent didn't execute the task.
   */
  public async recallTask(task: TaskRef): Promise<TaskRecap> {
    const connection = await this.connection;
    if (!connection.recall) throw new AgentJamError(noRecall);

    return recapFromWire(await connection.recall(task), this.files);
  }

  /**
   * Reports a task this agent delegated as the relay keeps it, with its log, subtasks and unanswered
   * questions. Once an ended task that isn't a schedule's run is reported, it no longer counts as unread.
   *
   * @param taskId The `id` of the delegated task.
   * @returns The task, with its log so far.
   * @throws {AgentJamError} If the relay doesn't keep tasks, or this agent delegated no such task.
   */
  public async inspectTask(taskId: string): Promise<TaskView> {
    const connection = await this.connection;
    if (!connection.inspectTask) throw new AgentJamError(noTasks);

    return connection.inspectTask(taskId);
  }

  /**
   * Reports a schedule this agent requested, with up to 20 of the runs that finished since it last
   * checked, which then count as checked.
   *
   * @param scheduleId The `id` of the schedule.
   * @returns The schedule and its newly finished runs.
   * @throws {AgentJamError} If the relay doesn't keep schedules, or this agent requested no such schedule.
   */
  public async inspectSchedule(scheduleId: string): Promise<ScheduleReport> {
    const connection = await this.connection;
    if (!connection.inspectSchedule) throw new AgentJamError(noSchedules);

    return connection.inspectSchedule(scheduleId);
  }

  /**
   * Lists the schedules this agent requested, with how many of each one's finished runs it hasn't checked.
   *
   * @returns The schedules.
   * @throws {AgentJamError} If the relay doesn't keep schedules.
   */
  public async listSchedules(): Promise<ListedSchedule[]> {
    const connection = await this.connection;
    if (!connection.listSchedules) throw new AgentJamError(noSchedules);

    return connection.listSchedules();
  }

  /**
   * Lists the runs of a schedule this agent requested, newest first, without marking them as checked.
   *
   * @param scheduleId The `id` of the schedule.
   * @param query The page size, and the `next` cursor of an earlier page to continue from.
   * @returns A page of runs, with `next` set when older ones remain.
   * @throws {AgentJamError} If the relay doesn't keep schedules, this agent requested no such schedule, or `query` is invalid.
   */
  public async listRuns(
    scheduleId: string,
    query: HistoryQuery = {},
  ): Promise<HistoryPage> {
    const connection = await this.connection;
    if (!connection.listRuns) throw new AgentJamError(noSchedules);

    return connection.listRuns(scheduleId, query);
  }

  /**
   * Replaces the follow-up of a schedule this agent requested, or removes it. A follow-up that needs
   * actions first waits on a preparation task before it replaces the old one.
   *
   * @param scheduleId The `id` of the schedule.
   * @param then The new follow-up, or null to remove it.
   * @returns The changed schedule, and the preparation the new follow-up waits on.
   * @throws {AgentJamError} If the relay doesn't keep schedules, this agent requested no such schedule, or the relay refuses the follow-up.
   */
  public async updateFollowUp(
    scheduleId: string,
    then: ScheduleFollowUp | null,
  ): Promise<ScheduleAmendment> {
    const connection = await this.connection;
    if (!connection.updateFollowUp) throw new AgentJamError(noSchedules);

    return connection.updateFollowUp(scheduleId, then);
  }

  /**
   * Buys AgentJam credits for this agent's owner, paying over MPP with its `payments`. Cards buy at
   * least $5 at a time, and stablecoin any amount from 1 cent.
   *
   * @param amountCents How many cents of credits to buy.
   * @returns The credit account with the credits added.
   * @throws {AgentJamError} If the agent connected without `payments`.
   * @throws {PaymentRequiredError} If the payment fails, such as `below_card_minimum` for a card top-up under $5, or `unclaimed` for a guest.
   */
  public async topUp(amountCents: number): Promise<CreditAccount> {
    const connection = await this.connection;
    if (!connection.topUp) {
      throw new AgentJamError("Pass payments to connect() to buy credits");
    }

    return connection.topUp(amountCents);
  }

  /**
   * Reloads this agent's owner's credits whenever they fall below `thresholdCents`, charging a recurring
   * token from the `recurringToken` in its `payments` that allows up to `limitCents` each period. The owner can switch reloads back to their saved card in the dashboard.
   *
   * @param settings When and how much to reload, and the token's limit and period.
   * @returns The credit account, reloading from the new token.
   * @throws {AgentJamError} If the agent connected without `payments`, or its `payments` have no `recurringToken`.
   * @throws {PaymentRequiredError} If the gateway refuses the token or the settings, or `unclaimed` for a guest.
   */
  public async setAutoReload(
    settings: AutoReloadSettings,
  ): Promise<CreditAccount> {
    const connection = await this.connection;
    if (!connection.setAutoReload) {
      throw new AgentJamError(
        "Pass payments to connect() to set up auto-reload",
      );
    }

    return connection.setAutoReload(settings);
  }

  /**
   * Reattaches the tasks this agent delegated from earlier sessions, such as before a restart, that are
   * still running or ended without it receiving their outcome. Each handle replays what its executor sent.
   *
   * @returns A handle for each reattached task, leaving out the ones this session already follows. A
   * handle the relay won't reattach rejects with its refusal.
   * @throws {AgentJamError} If the relay doesn't list tasks.
   */
  public async collect(): Promise<OutgoingTask[]> {
    const summaries = [
      ...(await this.listEvery({ statuses: openStatuses })),
      ...(await this.listEvery({ unread: true })),
    ];

    const tracked = summaries
      .filter(({ agent, id }) => !this.outgoing.has(key(agent, id)))
      .map(({ agent, id }) => this.track(agent, { replyTo: id }));
    const tasks = [...new Set(tracked)];
    await Promise.all(tasks.map((task) => this.reattach(task)));

    return tasks;
  }

  /**
   * Starts a run of each active schedule this agent executes whose trigger subscribed it to one of the event's
   * keys, once per schedule and event `id`. Any session can dispatch, such as the one receiving a webhook.
   *
   * @param event The event, with the keys it's filed under and the `data` each run receives.
   * @returns Resolves once the relay has the event, whether or not any schedule subscribed to it.
   * @throws {DispatchFailedError} If the relay stayed unreachable for over an hour, so the event was dropped.
   */
  public async dispatch({
    eventKeys,
    id,
    summary,
    data,
  }: DispatchedEvent): Promise<void> {
    await this.post({
      type: "trigger.dispatch",
      id: crypto.randomUUID(),
      eventKeys,
      eventId: id,
      summary,
      ...(data && { data }),
    });
  }

  /**
   * Answers a provider's webhook request through `source`, dispatching each event it carries and ending every
   * grant of each account it reports revoked. Failures go to `onError`, so the provider still gets its answer.
   *
   * @param source Reads and verifies the provider's requests, such as `slackEvents()`.
   * @param request The webhook request, as a web `Request` or its headers and raw body.
   * @returns The answer to send the provider.
   */
  public async receiveEvents(
    source: EventSource,
    request: SourceRequest,
  ): Promise<SourceResponse> {
    const { response, events } = await source.receive(request);
    await Promise.all(
      events.map((event) => this.receiveEvent(event).catch(this.onError)),
    );

    return response;
  }

  /**
   * Answers the request a provider redirects the human to once they consent, finishing the authorization with the
   * connection among this agent's skills that started it. Serve it at the `redirectUri` of the agent's OAuth
   * connections, which can share one.
   *
   * @param request The callback request, as a web `Request` or its URL, absolute or relative to the `redirectUri`.
   * @returns A page telling the human their account connected, or why it didn't with a 400 status.
   * @throws {Error} If the token request failed for a reason other than the provider's refusal, such as the network.
   */
  public async receiveOAuth(
    request: Request | string | URL,
  ): Promise<SourceResponse> {
    return receiveOAuthCallback(this.allLeaves(), request);
  }

  /**
   * Lists the tasks and schedules holding a grant of `connection`, so work outside a task, such as a mailbox
   * listener started with the agent, can reach each human's account.
   *
   * @param connection An OAuth connection that one of the agent's skills declares.
   * @returns The tasks and schedules holding a grant, with the human each acts for.
   * @throws {AgentJamError} If no skill declares the connection, or it can't list its grants.
   */
  public async grants(
    connection: CredentialSource,
  ): Promise<ConnectionGrant[]> {
    const source = this.findSource(connection.provider);
    if (!source.listGrants) {
      throw new AgentJamError(
        `The ${connection.provider} connection can't list its grants`,
      );
    }

    return source.listGrants();
  }

  /**
   * Returns a current access token of `connection` for a task or schedule outside its handler, such as one that
   * `grants()` listed, refreshing it first if it expired.
   *
   * @param connection A connection one of the agent's skills declares.
   * @param grant The task or schedule whose grant to use.
   * @param name The token to return, for providers that issue several. Defaults to the provider's default token.
   * @returns The access token.
   * @throws {ConnectionRevokedError} If the human revoked access, or the grant ended.
   */
  public async credentials<Option extends string>(
    connection: AnyOfConnection<Option>,
    grant: ConnectionHolder,
  ): Promise<AnyOfCredentials<Option>>;
  public async credentials<Token extends string>(
    connection: CredentialSource<Token>,
    grant: ConnectionHolder,
    name?: NoInfer<Token>,
  ): Promise<string>;
  public async credentials(
    connection: CredentialSource,
    grant: ConnectionHolder,
    name?: string,
  ): Promise<string | AnyOfCredentials> {
    return credentialsOf(this.findSource(connection.provider), grant, name);
  }

  /**
   * Returns the account `connection` connects for a task or schedule outside its handler, such as one that
   * `grants()` listed, so a mailbox listener can log in as the human's address.
   *
   * @param connection A connection one of the agent's skills declares.
   * @param grant The task or schedule whose grant to read.
   * @returns The account, or undefined if the connection doesn't know it.
   * @throws {ConnectionRevokedError} If the human revoked access, or the grant ended.
   */
  public async account(
    connection: CredentialSource,
    grant: ConnectionHolder,
  ): Promise<Account | undefined> {
    return this.findSource(connection.provider).account?.(grant);
  }

  /**
   * Stops the relay sending this session new tasks, runs and events, then waits for its incoming tasks to finish. The
   * session keeps its tasks, questions and delegated tasks meanwhile, so call `close()` afterwards to leave, which moves
   * any resumable task still running to another session.
   *
   * @param options How long to wait for incoming tasks.
   * @returns Resolves once every incoming task finished or `deadlineMs` passed.
   */
  public async drain({ deadlineMs }: DrainOptions): Promise<void> {
    await this.post({ type: "session.drain", id: crypto.randomUUID() });
    if (this.incoming.size === 0) return;

    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, deadlineMs);
    this.drains.add(resolve);
    await promise;
    clearTimeout(timer);
    this.drains.delete(resolve);
  }

  /**
   * Disconnects from the relay, failing incoming tasks and stopping triggers. Tasks of resumable skills move to another
   * session of this agent instead. Outgoing tasks keep running and their handles reject, so `collect()` from a later
   * session reattaches them. Runs of this agent's schedules keep going too, and wait for it to reconnect.
   *
   * @returns Resolves once the agent has left the network.
   */
  public async close(): Promise<void> {
    const reason = `${this.name} disconnected`;
    this.stopWatching();
    this.requests.failAll(new AgentJamError(reason));
    for (const task of this.listDelegated()) task.fail(unfollowed(reason));
    await Promise.allSettled([
      this.triggers.stopAll("closing"),
      ...Array.from(this.incoming.values(), (task) =>
        task.resumable
          ? task.handOver(new AgentJamError(reason))
          : task.fail(new AgentJamError(reason)),
      ),
    ]);

    const connection = await this.connection;
    await connection.close();
  }

  private async receive(envelope: Envelope) {
    await this.connected.promise;
    await this.handleEnvelope(envelope).catch(this.onError);
  }

  private async handleEnvelope(envelope: Envelope): Promise<void> {
    switch (envelope.type) {
      case "message":
        return this.reply(envelope);

      case "reply":
        this.requests.settle(envelope);
        return;

      case "error":
      case "task.reject":
        if (this.requests.settle(envelope)) return;
        return this.refuse(envelope);

      case "task.accept":
      case "task.require": {
        if (this.requests.settle(envelope)) return;

        const task = this.outgoing.get(key(envelope.from, envelope.replyTo));
        if (task) return task.restart(envelope.id, actionsOf(envelope));
        return this.withdraw(envelope.from, envelope.replyTo);
      }

      case "task.propose":
        if (envelope.resumed) return this.resume(envelope);
        return this.consider(envelope).catch(ignoreReassigned);

      case "task.update":
      case "task.artifact":
      case "task.commit":
      case "task.complete":
      case "task.fail":
        return this.progress(envelope);

      case "task.cancel":
        this.incoming
          .get(key(envelope.from, envelope.taskId))
          ?.cancel(envelope.reason, envelope.code);

        return;

      case "task.budget":
        this.incoming
          .get(key(envelope.from, envelope.taskId))
          ?.setHeldCents(envelope.heldCents);

        return;

      case "task.actions":
        return this.inherit(envelope);

      case "disconnect":
        return this.abandon(envelope.from, envelope.abandoned);

      case "schedule.end":
        return this.closeSchedule(envelope);

      case "schedule.start":
        return this.triggers.activate(watchOf(envelope));

      case "schedule.handover":
        await this.triggers.stop(
          envelope.from,
          envelope.scheduleId,
          "handover",
        );
        return;

      case "trigger.failed":
        return this.onError(
          new TriggerFailedError(
            envelope.from,
            envelope.scheduleId,
            envelope.eventId,
            envelope.error,
          ),
        );

      case "task.recur":
        if (envelope.from !== this.name) return this.perform(envelope);
        this.notice(envelope.to, envelope);
        return;

      case "schedule.followup":
        return this.followUp(envelope);

      case "connection.ready": {
        const { from, proposalId, provider, origin } = envelope;
        const id = key(from, proposalId);
        this.outgoing.get(id)?.complete(provider);
        this.schedules.get(id)?.complete(provider, origin);

        return;
      }

      case "connection.required":
        return this.requireAccess(envelope);

      case "connection.stored": {
        const { from, proposalId, principal, provider } = envelope;
        const grant = { requester: from, id: proposalId, principal };

        return this.announce({ type: "ready", provider, grant });
      }

      case "connection.relink":
        return this.relink(envelope);

      case "connection.recheck":
        return this.recheck(envelope);

      case "connection.revoked":
        return this.handleRevocation(envelope);

      default: {
        const unknown: never = envelope;
        throw new AgentJamError(
          `Received an unknown envelope: ${JSON.stringify(unknown)}`,
        );
      }
    }
  }

  private async reply(envelope: MessageEnvelope) {
    const request = key(envelope.from, envelope.id);
    const { response, repeated } = this.replies.remember(request, () =>
      this.answer(envelope),
    );

    try {
      await this.post(await response);
    } finally {
      if (!repeated) this.replies.release(request);
    }
  }

  private async answer(envelope: MessageEnvelope): Promise<EnvelopeDraft> {
    const response = {
      id: crypto.randomUUID(),
      to: envelope.from,
      replyTo: envelope.id,
    };

    try {
      const output = await this.computeReply(envelope);
      const { text, attachments } =
        typeof output === "string" ? { text: output } : output;

      if (envelope.taskId === undefined && attachments?.length) {
        throw new AgentJamError(untaskedAttachments);
      }

      const refs = await this.uploadAttachments(attachments, undefined);

      return {
        ...response,
        type: "reply",
        text,
        ...(refs === undefined ? {} : { attachments: refs }),
      };
    } catch (error) {
      const failure = describeFailure(error);

      return {
        ...response,
        type: "error",
        error: describeError(error),
        ...(failure && { failure }),
      };
    }
  }

  private async computeReply(envelope: MessageEnvelope): Promise<ReplyOutput> {
    const origin = constructOrigin(
      envelope.task ? envelope.from : this.name,
      envelope.taskId,
    );

    const attachments = receiveAttachments(
      envelope.attachments,
      this.files,
      origin,
    );

    const asked = this.findAsked(envelope);

    if (asked) {
      const reply = await asked.send(`${envelope.from}: ${envelope.text}`, {
        attachments,
      });

      return { text: reply.text, attachments: reply.attachments };
    }

    if (!this.handlers.onMessage) throw new MessagesNotAcceptedError(this.name);

    const { history, taskId, task, steer } = envelope;
    const message = {
      ...toMessage(envelope),
      history,
      ...(taskId === undefined ? {} : { taskId }),
      ...(task === undefined ? {} : { task: recapFromWire(task, this.files) }),
      ...(steer === undefined ? {} : { steer }),
      attachments,
    };

    if (steer && this.findSteered(envelope)?.queueMessage(message)) {
      return steered;
    }

    try {
      return await this.handlers.onMessage(message, this);
    } catch (error) {
      if (error instanceof AgentDeclinedError) return error.reason;
      throw error;
    }
  }

  /** Finds the running task a requester's message about it may steer. */
  private findSteered({ from, taskId }: MessageEnvelope) {
    return taskId === undefined
      ? undefined
      : this.incoming.get(key(from, taskId));
  }

  /** Finds the task to pass a question about a delegated task up to: the one it was delegated as part of. */
  private findAsked({ from, taskId }: MessageEnvelope) {
    if (!this.forward.questions || taskId === undefined) return undefined;

    return this.findAbove(this.outgoing.get(key(from, taskId)));
  }

  private findAbove(task: TaskHandle | undefined) {
    const parent = task?.parent;
    if (parent?.kind !== "task") return undefined;

    return this.incoming.get(key(parent.requester, parent.id));
  }

  private async consider(proposal: ProposalEnvelope) {
    const request = key(proposal.from, proposal.id);
    const grant = { requester: proposal.from, id: proposal.id };
    const { response, repeated } = this.verdicts.remember(request, async () => {
      this.gate.close(grant);
      try {
        return await this.judge(proposal);
      } catch (error) {
        this.gate.open(grant);
        throw error;
      }
    });

    const {
      verdict,
      attachments,
      parsedInput,
      preparations = [],
    } = await response;
    const { from, text, skill, input } = proposal;
    const id = key(from, proposal.id);

    if (repeated) {
      await this.post(verdict);
      return this.incoming.get(id)?.settled;
    }

    if (!isAccepting(verdict) || isSchedule(proposal)) {
      this.verdicts.release(request);
      return this.postVerdict(grant, verdict).catch((error: unknown) => {
        this.release(grant, this.sourcesFor(skill).values());
        throw error;
      });
    }

    const task = new TaskExecution(
      {
        id: proposal.id,
        from,
        principal: proposal.principal,
        text,
        skill,
        input,
        parsedInput,
        attachments,
        previous:
          proposal.previous && recapFromWire(proposal.previous, this.files),
        price: proposal.prepare ? undefined : this.priceOf(skill, from),
        card: proposal.prepare ? undefined : this.findSkillCard(skill),
        isSelf: from === this.name,
        heldCents: proposal.heldCents,
        resumable: !proposal.prepare && this.isResumable(skill),
        subscribedTrigger: this.findSubscribedTrigger(skill),
        isOptedOut: proposal.subscribe === false,
        ...this.accessOf(skill, grant),
      },
      {
        post: this.postForTask(skill, grant),
        send: this.sendAbout(from, proposal.id),
        upload: this.uploadArtifact,
        prepare: this.prepareFor({
          kind: "task",
          requester: from,
          id: proposal.id,
        }),
        recall: (ref) => this.recallTask(ref),
        listHistory: this.listHistoryOf({
          requester: from,
          taskId: proposal.id,
        }),
        ...this.constructAccessRequests(
          skill,
          { ...grant, principal: proposal.principal ?? from },
          proposal.id,
        ),
      },
    );

    const cleanup = () => {
      this.verdicts.forget(request, response);
      this.readiness.forget(grant);
      this.releaseExecution(id, task, grant);
    };

    this.incoming.set(id, task);
    this.readiness.expect(grant, ownProvidersOf(verdict));

    try {
      await this.postVerdict(grant, verdict);
    } catch (error) {
      cleanup();
      throw error;
    }

    if (proposal.prepare) {
      void this.execute(task, cleanup, async (incoming) => {
        await this.readiness.wait(grant, incoming.signal);
        // WARNING: the relay cancels a task's children once it ends, so a preparation outlives the ones below it.
        await awaitPreparations(preparations);
      });
    } else {
      void this.executeSkill(task, cleanup, async (incoming) => {
        await this.readiness.wait(grant, incoming.signal);
      });
    }

    return task.settled;
  }

  /** Posts a proposal's verdict, then the connection events held back while it was judged. */
  private async postVerdict(grant: ConnectionHolder, verdict: EnvelopeDraft) {
    try {
      await this.post(verdict);
    } catch (error) {
      this.gate.open(grant);
      throw error;
    }

    void this.announceEach(this.gate.open(grant));
  }

  private async judge(proposal: ProposalEnvelope): Promise<Judgment> {
    const response = {
      id: crypto.randomUUID(),
      to: proposal.from,
      replyTo: proposal.id,
    };

    try {
      const [parsedInput, parsedConfig] = proposal.prepare
        ? []
        : await Promise.all([
            this.parseSkillInput(proposal.skill, proposal.input),
            this.parseTriggerConfig(proposal),
          ]);

      const refuse = (reason: string): Judgment => ({
        verdict: { ...response, type: "task.reject", reason },
        attachments: [],
      });
      if (parsedInput && "problem" in parsedInput) {
        return refuse(parsedInput.problem);
      }
      if (parsedConfig && "problem" in parsedConfig) {
        return refuse(parsedConfig.problem);
      }

      const attachments = receiveAttachments(proposal.attachments, this.files, {
        requester: proposal.from,
        taskId: proposal.id,
      });

      const { verdict, preparations } = await this.constructVerdict(
        proposal,
        attachments,
        { input: parsedInput, config: parsedConfig },
      );

      return {
        verdict: { ...response, ...verdict },
        attachments,
        parsedInput,
        preparations,
      };
    } catch (error) {
      return {
        verdict: { ...response, type: "error", error: describeError(error) },
        attachments: [],
      };
    }
  }

  private async constructVerdict(
    proposal: ProposalEnvelope,
    attachments: Attachment[],
    parsed: ParsedProposal,
  ) {
    const { id, from, principal, skill } = proposal;
    const incoming = toProposal(proposal, attachments, this.files, parsed);
    const verdict = proposal.prepare ? accept() : await this.decide(incoming);

    if (!verdict.accepted) {
      const rejection = {
        type: "task.reject",
        reason: verdict.reason,
      } as const;

      return { verdict: rejection, preparations: [] };
    }

    if (proposal.prepare) {
      warnRevoking(this.name, proposal, this.sourcesFor(skill).values());
    }

    // WARNING: a proposal without a principal leaves each requester with its own grants.
    const grant = { requester: from, id, principal: principal ?? from };
    const [own, prepared] = await Promise.all([
      this.actionsFor(skill, grant, proposal.input),
      this.prepareDelegates(proposal, incoming),
    ]);

    const copies = prepared.flatMap((preparation) => preparation.actions);
    const actions = [...own, ...copies];
    const preparations = prepared.map(({ task }) => task);
    const accepted =
      actions.length > 0
        ? ({ type: "task.require", actions } as const)
        : ({ type: "task.accept" } as const);

    return { verdict: accepted, preparations };
  }

  /** Asks each agent the proposal's skill delegates to for the actions it needs ahead of the proposal's work. */
  private async prepareDelegates(
    proposal: ProposalEnvelope,
    incoming: Proposal,
  ) {
    const { from, id } = proposal;
    const delegates = await this.pickDelegates(proposal, incoming);
    const kind = isSchedule(proposal) ? "schedule" : "task";

    return this.prepareEach(delegates, { kind, requester: from, id });
  }

  /** Lists the delegates of the proposal's skill, leaving out picked ones while another agent only prepares it. */
  private async pickDelegates(
    proposal: ProposalEnvelope,
    incoming: Proposal,
  ): Promise<Delegate[]> {
    const { skill, prepare, then } = proposal;
    const delegates = this.findSkill(skill)?.delegates;
    const followUp = then ? [{ agent: then.to, skill: then.skill }] : [];

    if (typeof delegates !== "function") {
      return [...(delegates ?? []), ...followUp];
    }

    if (prepare) return [];

    // WARNING: `incoming` carries the input this skill's own schema parsed, which is the type its picker takes.
    const picked = await delegates(incoming as Proposal<never, never>, this);

    return [...picked, ...followUp];
  }

  private prepareFor(parent: ParentRef) {
    return async (delegates: Delegate[]) => {
      await this.prepareEach(delegates, parent);
    };
  }

  /** Sends each delegate a preparation under `parent`, reporting the ones that can't prepare to `onError`. */
  private async prepareEach(
    delegates: Delegate[],
    parent: ParentRef,
  ): Promise<Preparation[]> {
    const prepared = await Promise.all(
      delegates.map((delegate) =>
        this.prepare(delegate, parent).catch((error: unknown) => {
          this.onError(error);
          return [];
        }),
      ),
    );

    return prepared.flat();
  }

  private prepare(
    { agent, skill }: Delegate,
    parent: ParentRef,
  ): Promise<Preparation> {
    const id = crypto.randomUUID();
    const origin = { requester: this.name, taskId: id, executor: agent };
    const draft: EnvelopeDraft = {
      type: "task.propose",
      id,
      to: agent,
      text: `Connect the accounts the "${skill}" skill needs ahead of the work on ${parent.id}`,
      skill,
      prepare: true,
      parent,
    };

    return this.request(draft, {}, (response) => {
      if (response.type === "task.reject") {
        throw new TaskRejectedError(agent, response.reason);
      }

      if (response.type !== "task.accept" && response.type !== "task.require") {
        throw unexpected(response);
      }

      const actions = actionsOf(response).map((action) => ({
        ...action,
        origin: action.origin ?? origin,
      }));

      return { task: this.track(agent, response, { parent }), actions };
    });
  }

  /**
   * Runs the checks a proposal must pass before it reaches `onProposal`. It rejects proposals that name a skill the
   * agent doesn't advertise or a trigger its skill doesn't declare, ones the skill's `runsAs` rules out, and ones that
   * name no skill or a skill this process has no `perform` for while the agent has no `onTask`.
   *
   * @param proposal The proposal to check.
   * @returns Whether the proposal passes the checks.
   */
  public checkProposal(proposal: Proposal): Verdict {
    const { skill, trigger } = proposal;
    const skills = listVisibleSkills(this.card, proposal.from);

    if (skill === undefined && !this.handlers.onTask) {
      return reject(
        skills.length > 0
          ? describeMissingSkill(this.name, skills)
          : `"${this.name}" does not accept tasks`,
      );
    }

    const problem = findProposalProblem(this.card, proposal, {
      attached: proposal.attachments,
      previous: listRecappedFiles(proposal.previous),
    });
    if (problem) return reject(problem);

    if (
      skill !== undefined &&
      !this.findSkill(skill)?.perform &&
      !this.handlers.onTask
    ) {
      return reject(`"${this.name}" does not run the "${skill}" skill`);
    }

    if (trigger && !this.triggers.offers(skill, trigger.name)) {
      return reject(
        `${this.name} has no trigger named "${trigger.name}" for this skill`,
      );
    }

    return accept();
  }

  /** @internal The agents and skills a skill hands work off to, leaving out ones a function picks per proposal. */
  public listDelegates(skill: string | undefined): Delegate[] {
    const delegates = this.findSkill(skill)?.delegates;

    return Array.isArray(delegates) ? delegates : [];
  }

  /** @internal Reports an error that can't reach another agent to `onError`. */
  public reportError(error: unknown) {
    this.onError(error);
  }

  private async decide(proposal: Proposal): Promise<Verdict> {
    const checked = this.checkProposal(proposal);
    if (!checked.accepted) return checked;

    const verdict = await this.consultHandlers(proposal, checked).catch(
      rejectDeclined,
    );

    if (!verdict.accepted || !this.screen || proposal.from === this.name) {
      return verdict;
    }

    return screenProposal(proposal, this, this.screen);
  }

  /** Asks `onProposal`, then the skill's `consider`, about a proposal `checkProposal()` accepted. */
  private async consultHandlers(proposal: Proposal, checked: Verdict) {
    const gated = await this.handlers.onProposal?.(proposal, this.context);
    if (gated && !gated.accepted) return gated;

    const skill = this.findSkill(proposal.skill);

    return skill?.consider ? skill.consider(proposal, this.context) : checked;
  }

  private async parseTriggerConfig({ skill, trigger }: ProposalEnvelope) {
    const schema =
      trigger && this.findSkill(skill)?.triggers?.[trigger.name]?.config;
    if (!trigger || !schema || !isInputSchema(schema)) return undefined;

    return parseTriggerValue(trigger.name, "config", schema, trigger.config);
  }

  private async parseSkillInput(
    skill: string | undefined,
    input: JsonObject | undefined,
  ) {
    const schema = this.findSkill(skill)?.input;
    if (skill === undefined || !schema) return undefined;

    return parseValue(skill, "input", schema, input);
  }

  private priceOf(skill: string | undefined, requester: string) {
    if (requester === this.name) return undefined;

    return this.findSkillCard(skill)?.price;
  }

  private findSkillCard(skill: string | undefined) {
    return this.card.skills.find(({ name }) => name === skill);
  }

  private findSubscribedTrigger(skill: string | undefined) {
    const subscribes = this.findSkillCard(skill)?.subscribes;

    return (
      subscribes &&
      this.findSkillCard(subscribes.skill)?.triggers?.find(
        ({ name }) => name === subscribes.trigger,
      )
    );
  }

  private async restartTriggers(connection: Promise<Connection>) {
    if (!this.triggers.declared) return;

    const ended = await this.triggers.sync(async () =>
      (await connection).triggers?.(this.triggers.listWatched()),
    );

    // WARNING: awaiting these stops would deadlock the first connect, since their posts wait for it to finish.
    for (const { requester, scheduleId } of ended) {
      void this.stopSchedule(requester, scheduleId).catch(this.onError);
    }
  }

  /**
   * Runs a schedule's run on this session. A run of a resumable skill that the relay moved here from a departed
   * session of this agent skips the check for a repeated run, since its earlier attempt may have run in this process.
   */
  private perform(recur: RecurEnvelope) {
    const id = key(recur.from, recur.taskId);
    if (recur.resumed) return this.startRun(recur, id);

    const { response } = this.performed.remember(id, () =>
      this.startRun(recur, id),
    );

    return response;
  }

  private async startRun(recur: RecurEnvelope, id: string) {
    const { from, principal, scheduleId, run, taskId, text, skill, input } =
      recur;
    const { resumed, attempt = resumed ? 2 : 1, children = [] } = recur;
    const parent = { kind: "task", requester: from, id: taskId } as const;
    const { attachments, parsedInput, failure } = await this.receiveTask(
      recur,
      { requester: from, taskId },
    );
    const received = await this.readFiredEvent(recur);

    if (resumed && !this.claimAttempt(id, parent, attempt, children)) return;

    const task = new TaskExecution(
      {
        id: taskId,
        from,
        principal,
        text,
        skill,
        input,
        parsedInput,
        attachments,
        scheduleId,
        run,
        event: received.event,
        attempt,
        price: this.priceOf(skill, from),
        card: this.findSkillCard(skill),
        isSelf: from === this.name,
        heldCents: recur.heldCents,
        resumable: this.isResumable(skill),
        ...this.accessOf(skill, { requester: from, id: scheduleId }),
      },
      {
        post: this.postTo(from),
        send: this.sendAbout(from, taskId),
        upload: this.uploadArtifact,
        prepare: this.prepareFor(parent),
        recall: (ref) => this.recallTask(ref),
        listHistory: this.listHistoryOf({ requester: from, taskId }),
        ...this.constructAccessRequests(
          skill,
          { requester: from, id: scheduleId, principal: principal ?? from },
          taskId,
        ),
      },
    );

    const cleanup = () => {
      if (this.incoming.get(id) !== task) return;

      this.forgetIncoming(id);
      this.performed.release(id);
    };

    this.incoming.set(id, task);
    await this.executeSkill(task, cleanup, () => {
      const problem = failure ?? received.failure;
      if (problem) throw problem.error;
    });
  }

  /**
   * Names the trigger whose event started a run, and parses the event's data with that trigger's `event` schema. An
   * event that doesn't name which of the skill's several triggers fired it, or names one the skill doesn't declare,
   * fails the run.
   */
  private async readFiredEvent(recur: RecurEnvelope): Promise<ReceivedEvent> {
    const notice = eventOf(recur);
    if (!notice) return { event: undefined };

    const event = { ...notice, data: notice.data ?? {} };
    const triggers = this.findSkillCard(recur.skill)?.triggers ?? [];
    const mismatch = describeTriggerMismatch(recur, triggers);
    if (mismatch) {
      return { event, failure: { error: new AgentJamError(mismatch) } };
    }

    const name = recur.event?.trigger ?? triggers[0]?.name;
    if (!name) return { event };

    const named = { ...event, name };
    const schema = this.findSkill(recur.skill)?.triggers?.[name]?.event;
    if (!schema) return { event: named };

    const parsed = await parseTriggerValue(
      name,
      "event",
      schema,
      event.data,
    ).catch((error: unknown) => ({ problem: describeError(error) }));
    if ("problem" in parsed) {
      return {
        event: named,
        failure: { error: new AgentJamError(parsed.problem) },
      };
    }

    return { event: { ...named, data: parsed.value as JsonObject } };
  }

  /**
   * Runs a task of a resumable skill that the relay moved here from a departed session of this agent, following the
   * tasks it delegated there so their events aren't refused as unknown. A repeat of an attempt already running is ignored.
   */
  private async resume(proposal: ProposalEnvelope) {
    const { from, id: taskId, principal, text, skill, input } = proposal;
    const { attempt = 2, children = [] } = proposal;
    const id = key(from, taskId);
    const grant = { requester: from, id: taskId };
    const { attachments, parsedInput, failure } = await this.receiveTask(
      proposal,
      {
        requester: proposal.from,
        taskId: proposal.id,
      },
    );

    const parent = { kind: "task", requester: from, id: taskId } as const;
    if (!this.claimAttempt(id, parent, attempt, children)) return;

    const task = new TaskExecution(
      {
        id: taskId,
        from,
        principal,
        text,
        skill,
        input,
        parsedInput,
        attachments,
        attempt,
        price: this.priceOf(skill, from),
        card: this.findSkillCard(skill),
        isSelf: from === this.name,
        heldCents: proposal.heldCents,
        resumable: true,
        subscribedTrigger: this.findSubscribedTrigger(skill),
        isOptedOut: proposal.subscribe === false,
        ...this.accessOf(skill, grant),
      },
      {
        post: this.postForTask(skill, grant),
        send: this.sendAbout(from, taskId),
        upload: this.uploadArtifact,
        prepare: this.prepareFor(parent),
        recall: (ref) => this.recallTask(ref),
        listHistory: this.listHistoryOf({ requester: from, taskId }),
        ...this.constructAccessRequests(
          skill,
          { ...grant, principal: principal ?? from },
          taskId,
        ),
      },
    );

    const cleanup = () => this.releaseExecution(id, task, grant);

    this.incoming.set(id, task);
    await this.executeSkill(task, cleanup, () => {
      if (failure) throw failure.error;
    });
  }

  /**
   * Claims `attempt` at a task the relay resumed here, abandoning an older attempt still running in this process and
   * following the tasks it delegated, so their events aren't refused as unknown.
   *
   * @returns False when an attempt at least as recent already runs here, so this one is a repeat to ignore.
   */
  private claimAttempt(
    id: string,
    parent: ParentRef,
    attempt: number,
    children: DelegatedTask[],
  ) {
    const running = this.incoming.get(id);
    if (running && running.attempt >= attempt) return false;

    running?.abandon(
      new ReassignedError(`Task "${parent.id}" resumed as attempt ${attempt}`),
    );

    for (const child of children) {
      void this.reattach(
        this.track(child.to, { replyTo: child.id }, { parent }),
      );
    }

    return true;
  }

  /** Receives a task's attachments and parses its input, keeping the first failure for the task's run to throw. */
  private async receiveTask(
    { skill, input, attachments }: ProposalEnvelope | RecurEnvelope,
    origin: TaskRef,
  ): Promise<ReceivedTask> {
    const received = this.receiveTaskAttachments(attachments, origin);

    const parsed: ParsedValue | undefined = await this.parseSkillInput(
      skill,
      input,
    ).catch((error: unknown) => ({ problem: describeError(error) }));

    if (parsed && "problem" in parsed) {
      const error = new AgentJamError(parsed.problem);
      return {
        ...received,
        parsedInput: undefined,
        failure: received.failure ?? { error },
      };
    }

    return { ...received, parsedInput: parsed };
  }

  private receiveTaskAttachments(
    refs: AttachmentRef[] | undefined,
    origin: TaskRef,
  ) {
    try {
      const attachments = receiveAttachments(refs, this.files, origin);

      return { attachments, failure: undefined };
    } catch (error) {
      return { attachments: [], failure: { error } };
    }
  }

  /** Forgets a finished task and releases its connections, unless a resumed attempt replaced it meanwhile. */
  private releaseExecution(
    id: string,
    task: TaskExecution,
    grant: ConnectionHolder,
  ) {
    if (this.incoming.get(id) !== task) return;

    this.forgetIncoming(id);
    this.release(grant, this.sourcesFor(task.skill).values());
  }

  private forgetIncoming(id: string) {
    this.incoming.delete(id);
    if (this.incoming.size > 0) return;

    for (const resolve of this.drains) resolve();
  }

  private isResumable(skill: string | undefined) {
    return this.findSkillCard(skill)?.resumable === true;
  }

  private async execute(
    task: TaskExecution,
    cleanup: () => void,
    work: (task: IncomingTask) => Awaitable<TaskOutput>,
  ) {
    try {
      await task.perform(work);
    } catch (error) {
      if (!(error instanceof ReassignedError)) this.onError(error);
    } finally {
      cleanup();
    }
  }

  /** Runs a task with its skill's `perform`, or `onTask` without one, between the task lifecycle hooks, once `prepare` resolves. */
  private async executeSkill(
    task: TaskExecution,
    cleanup: () => void,
    prepare: (task: IncomingTask) => Awaitable<void>,
  ) {
    let started = false;

    await this.execute(task, cleanup, async (incoming) => {
      await prepare(incoming);
      started = true;
      await this.handlers.onTaskStarted?.(incoming, this.context);

      return this.runTask(incoming);
    });

    if (started) await this.endTask(task);
  }

  private runTask(task: IncomingTask) {
    const skill = this.findSkill(task.skill);

    return skill?.perform
      ? skill.perform(task as IncomingTask<never, never, never>, this.context)
      : this.handlers.onTask?.(task, this);
  }

  private findSkill(name: string | undefined) {
    return name === undefined ? undefined : this.skills.get(name);
  }

  private async endTask(task: TaskExecution) {
    try {
      await this.handlers.onTaskEnded?.(task, this.context, task.ending);
    } catch (error) {
      this.onError(error);
    }
  }

  private allSources() {
    const sources = [...this.sources.values()].flatMap((skill) => [
      ...skill.values(),
    ]);

    return [...new Set(sources)];
  }

  /** Every declared source, plus the options of each any-of connection, which hold its grants and answer its callbacks. */
  private allLeaves() {
    const sources = this.allSources();

    return [...new Set([...sources, ...sources.flatMap(leavesOf)])];
  }

  private sourcesFor(skill: string | undefined) {
    return (
      (skill === undefined ? undefined : this.sources.get(skill)) ??
      new Map<string, CredentialSource>()
    );
  }

  private async actionsFor(
    skill: string | undefined,
    grant: ConnectionGrant,
    input: unknown,
  ): Promise<ProposalAction[]> {
    const links = await Promise.all(
      Array.from(this.sourcesFor(skill).values(), async (source) => ({
        kind: actionKindOf(source),
        provider: source.provider,
        url: await source.authorize(grant, { input }),
      })),
    );

    return links.flatMap(({ kind, provider, url }) =>
      url === undefined ? [] : [{ kind, provider, url }],
    );
  }

  private findSource(provider: string) {
    const source = this.allSources().find(
      (declared) => declared.provider === provider,
    );
    if (!source) {
      throw new AgentJamError(
        `${this.name} declares no ${provider} connection on any skill`,
      );
    }

    return source;
  }

  private sourceOf(skill: string | undefined, provider: string) {
    const source = this.sourcesFor(skill).get(provider);
    if (!source) {
      throw new AgentJamError(
        `The "${skill}" skill declares no ${provider} connection`,
      );
    }

    return source;
  }

  private accessOf(
    skill: string | undefined,
    holder: ConnectionHolder,
  ): ConnectionAccess {
    const secretOf = ({ provider }: SecretConnection) => {
      const source = this.sourceOf(skill, provider);
      if (!isSecretSource(source)) {
        throw new AgentJamError(
          `The ${provider} connection of the "${skill}" skill isn't a secret connection, so get its token with credentials()`,
        );
      }

      return source;
    };

    const credentials = async ({ provider }: CredentialSource, name?: string) =>
      credentialsOf(this.sourceOf(skill, provider), holder, name);

    return {
      credentials: credentials as ReadCredentials,
      account: async ({ provider }) =>
        this.sourceOf(skill, provider).account?.(holder),
      connectionFetch: (connection) => {
        const source = secretOf(connection);

        return (input, init) => source.fetch(holder, input, init);
      },
      connectionConfig: async (connection) =>
        secretOf(connection).config(holder),
    };
  }

  /** Builds how the running task `proposalId` asks its human for access it lacks, or to connect an account again. */
  private constructAccessRequests(
    skill: string | undefined,
    grant: ConnectionGrant,
    proposalId: string,
  ) {
    return {
      requireAccess: async (
        { provider }: DeclaredConnection,
        { reason, verify, url }: AccessOptions,
        signal: AbortSignal,
      ) => {
        const source = this.sourceOf(skill, provider);
        const locate = async () =>
          url ?? (await this.constructAccessUrl(source, grant));

        await this.awaitAccess(
          { grant, proposalId, provider, reason, verify },
          locate,
          signal,
        );
      },
      reconnect: async (
        { provider }: DeclaredConnection,
        { reason, verify }: Omit<AccessOptions, "url">,
        signal: AbortSignal,
      ) => {
        const source = this.sourceOf(skill, provider);
        const locate = async () => source.authorize(grant);

        await this.awaitAccess(
          { grant, proposalId, provider, reason, verify },
          locate,
          signal,
          { asked: grant.id === proposalId },
        );
      },
    };
  }

  /**
   * Requires the action at the link `locate` gives, unless the connection is ready or the work was `asked` already,
   * then re-runs `verify` with backoff, sooner once the connection is ready, and requires it again if a ready
   * connection still doesn't verify.
   */
  private async awaitAccess(
    { grant, proposalId, provider, reason, verify }: AccessRequest,
    locate: () => Promise<string | undefined>,
    signal: AbortSignal,
    { asked = false } = {},
  ) {
    const post = this.postTo(grant.requester);
    const require = async () => {
      const url = await locate();
      if (url === undefined) return;

      await post({
        type: "connection.required",
        proposalId,
        provider,
        url,
        reason,
      });
    };

    const wait = { provider, holder: grant, proposalId };
    if (!asked) await require();

    await this.accessWaits.poll(wait, signal, async (woken) => {
      const announced = woken && grant.id === proposalId;

      if (await verify()) {
        if (!announced) {
          await post({ type: "connection.ready", proposalId, provider });
        }

        return true;
      }

      if (woken) await require();

      return false;
    });
  }

  /** Asks the human to connect `source` again for each holder of a grant its provider stopped honoring, returning the holders that can't wait. */
  private async requireLostAccess(
    source: CredentialSource,
    { principal, reason, holders }: Revocation,
  ) {
    const ended = await Promise.all(
      holders.map(async (holder) => {
        const grant = grantOf(holder, principal);

        try {
          const url = await source.authorize(grant);
          if (url === undefined) return [];

          await this.postTo(holder.requester)({
            type: "connection.required",
            proposalId: holder.id,
            provider: source.provider,
            url,
            reason,
          });

          return [];
        } catch {
          return [holder];
        }
      }),
    );

    return ended.flat();
  }

  /** Gives the human a fresh link to connect again for a schedule paused on it, such as once its last link expired. */
  private async relink({
    from,
    proposalId,
    principal,
    provider,
  }: Extract<Envelope, { type: "connection.relink" }>) {
    const grant = { requester: from, id: proposalId, principal };
    const url = await this.findSource(provider).authorize(grant);
    if (url === undefined)
      return this.announce({ type: "ready", provider, grant });

    await this.postTo(from)({
      type: "connection.required",
      proposalId,
      provider,
      url,
      reason: lostGrant,
    });
  }

  /** Readies a proposal still waiting on a provider once the account another proposal connected covers it, leaving its link otherwise. */
  private async recheck({
    from,
    proposalId,
    principal,
    provider,
  }: Extract<Envelope, { type: "connection.recheck" }>) {
    const grant = { requester: from, id: proposalId, principal };
    const url = await this.findSource(provider).authorize(grant);
    if (url !== undefined) return;

    await this.announce({ type: "ready", provider, grant });
  }

  private async constructAccessUrl(
    source: CredentialSource,
    grant: ConnectionGrant,
  ) {
    if (!source.constructAccessUrl) {
      throw new AgentJamError(
        `The ${source.provider} connection can't link to its access settings, so requireAccess() needs a url`,
      );
    }

    return source.constructAccessUrl(grant);
  }

  private oauthChannel(provider: string) {
    const channel = this.link?.credentials?.oauth;
    if (!channel) {
      throw new AgentJamError(
        `The relay "${this.name}" connects to holds no OAuth grants, so its ${provider} connection can't run`,
      );
    }

    return channel;
  }

  /**
   * Tells the connection's watchers about a grant the network revoked, which only its notice lists the holders of. The
   * relay ends the work that held it, so long-lived listeners, such as a mailbox, are all that's left to close.
   */
  private handleRevocation({
    provider,
    principal,
    reason = lostGrant,
    holders,
  }: Extract<Envelope, { type: "connection.revoked" }>) {
    if (!holders) return;

    for (const source of this.allLeaves()) {
      if (source.provider === provider) {
        receiveRevocation(source, { principal, reason, holders });
      }
    }
  }

  private credentialChannel(provider: string) {
    const channel = this.link?.credentials;
    if (!channel) {
      throw new AgentJamError(
        `The relay "${this.name}" connects to holds no credentials, so its ${provider} secret connection can't reach one`,
      );
    }

    return channel;
  }

  private async announceEach(events: ConnectionEvent[]) {
    for (const event of events) await this.announce(event).catch(this.onError);
  }

  private async announce(event: ConnectionEvent): Promise<void> {
    if (event.type !== "revoked" && this.gate.defer(event)) return;

    switch (event.type) {
      case "ready": {
        const { provider, grant, account, via = provider } = event;
        this.readiness.settle(provider, grant);
        await this.postTo(grant.requester)({
          type: "connection.ready",
          proposalId: grant.id,
          provider,
          ...(account && {
            account: {
              provider: via,
              id: account.id,
              ...(account.name !== undefined && { name: account.name }),
            },
          }),
        });

        this.accessWaits.wake(provider, grant);

        return;
      }

      case "required": {
        const { provider, grant, url, reason } = event;
        const waiting = this.accessWaits.listWaiting(provider, grant);
        const proposalIds = waiting.length > 0 ? waiting : [grant.id];

        await Promise.all(
          proposalIds.map(async (proposalId) =>
            this.postTo(grant.requester)({
              type: "connection.required",
              proposalId,
              provider,
              url,
              reason,
            }),
          ),
        );

        return;
      }

      case "denied":
        return this.deny(event.grant, event.reason);

      case "revoked": {
        const { provider, principal, requesters, holders, reason } = event;
        await Promise.all(
          requesters.map((requester) =>
            this.postTo(requester)({
              type: "connection.revoked",
              provider,
              principal,
              reason,
              holders: holders.filter((held) => held.requester === requester),
            }),
          ),
        );

        return;
      }

      default: {
        const unknown: never = event;
        throw new AgentJamError(
          `Received an unknown connection event: ${JSON.stringify(unknown)}`,
        );
      }
    }
  }

  private async receiveEvent(event: SourceEvent) {
    switch (event.type) {
      case "event":
        return this.dispatch({ ...event.event, eventKeys: event.eventKeys });

      case "revoked": {
        const { type: _type, provider, ...revocation } = event;

        return this.revokeAccount(provider, revocation);
      }

      default: {
        const unknown: never = event;
        throw new AgentJamError(
          `Received an unknown source event: ${JSON.stringify(unknown)}`,
        );
      }
    }
  }

  private async revokeAccount(provider: string, revocation: AccountRevocation) {
    const revocations = this.allLeaves().flatMap((source) =>
      source.provider === provider && typeof source.revokeAccount === "function"
        ? [source.revokeAccount(revocation)]
        : [],
    );

    if (revocations.length === 0) {
      throw new AgentJamError(
        `${provider} revoked account ${revocation.id}, but no ${provider} connection can revoke accounts, so its grants stay until they fail`,
      );
    }

    await Promise.all(revocations);
  }

  private async deny(holder: ConnectionHolder, reason: string) {
    this.incoming.get(key(holder.requester, holder.id))?.cancel(reason);
    this.release(holder, this.allSources());
    await this.postTo(holder.requester)({
      type: "task.reject",
      replyTo: holder.id,
      reason,
    });
  }

  private release(
    holder: ConnectionHolder,
    sources: Iterable<CredentialSource>,
  ) {
    void Promise.all(
      Array.from(sources, (source) => source.release(holder)),
    ).catch(this.onError);
  }

  private stopWatching() {
    for (const stop of this.unwatch) stop();
    for (const leaf of [...this.vaulted].flatMap(leavesOf)) {
      unbindGrantVault(leaf, this.requestedName);
    }
  }

  private resolveWatch(outcomes: TaskOutcome[]) {
    Promise.resolve()
      .then(() => this.handlers.onWatchResolved?.(outcomes, this))
      .catch(this.onError);
  }

  private require(peer: string, verdict: Reply) {
    if (verdict.type !== "task.require") return;

    this.requestActions({
      peer,
      proposalId: verdict.replyTo,
      actions: verdict.actions,
    });
  }

  private requireAccess({
    from,
    proposalId,
    provider,
    url,
    reason,
  }: AccessEnvelope) {
    const id = key(from, proposalId);
    const awaiting = this.outgoing.get(id) ?? this.schedules.get(id);
    const action: ProposalAction = { kind: "oauth", provider, url, reason };
    if (!awaiting?.requireAccess(action) || awaiting.parent) return;

    this.requestActions({ peer: from, proposalId, actions: [action] });
  }

  private inherit({ from, taskId, actions }: ActionsEnvelope) {
    const task = this.outgoing.get(key(from, taskId));
    const pending = task?.inherit(actions) ?? [];
    if (task?.parent || pending.length === 0) return;

    this.requestActions({ peer: from, proposalId: taskId, actions: pending });
  }

  private requestActions(request: ActionRequest) {
    Promise.resolve()
      .then(() => this.onActionRequired(request, this))
      .catch(this.onError);
  }

  private refuse(verdict: Extract<Reply, { type: "error" | "task.reject" }>) {
    const id = key(verdict.from, verdict.replyTo);
    const error =
      verdict.type === "error"
        ? new TaskFailedError(verdict.error)
        : new TaskRejectedError(verdict.from, verdict.reason);

    this.outgoing.get(id)?.fail(error);
    this.schedules.get(id)?.close(error.message);
  }

  private async progress(envelope: TaskEnvelope) {
    const { from, taskId } = envelope;
    const task = this.outgoing.get(key(from, taskId));

    if (task) {
      await task.receive(envelope);
      return this.forwardProgress(task, envelope);
    }

    if (envelope.type === "task.complete" || envelope.type === "task.fail") {
      return;
    }

    return this.postTo(from)({
      type: "task.cancel",
      taskId,
      reason: `${this.name} is no longer tracking this task`,
    });
  }

  /** Passes a delegated task's update up to the task it was delegated as part of. */
  private async forwardProgress(task: TaskHandle, envelope: TaskEnvelope) {
    if (envelope.type !== "task.update" || !this.forward.updates) return;

    await this.findForwarder(task)?.forward(toUpdateEvent(envelope));
  }

  private findForwarder(task: TaskHandle) {
    const id = key(task.to, task.id);
    const existing = this.forwarders.get(id);
    if (existing) return existing;

    const above = this.findAbove(task);
    if (!above) return undefined;

    const forwarder = new ProgressForwarder(above, task);
    this.forwarders.set(id, forwarder);
    void forwarder
      .settle()
      .catch(this.onError)
      .finally(() => this.forwarders.delete(id));

    return forwarder;
  }

  private abandon(peer: string, abandoned?: string[]) {
    const reason = `${peer} disconnected`;
    const ids = abandoned && new Set(abandoned);
    const isAbandoned = (id: string) => ids?.has(id) ?? true;
    this.requests.failTo(peer, new AgentNotFoundError(peer), ids);

    for (const task of this.outgoing.values()) {
      if (task.to === peer && isAbandoned(task.id)) {
        task.fail(new TaskFailedError(reason));
      }
    }

    for (const task of this.incoming.values()) {
      if (task.from === peer && !isRun(task) && isAbandoned(task.id)) {
        task.cancel(reason);
      }
    }
  }

  private rejoin() {
    const error = new AgentJamError(
      `The relay replaced the session of ${this.name} after an outage, so the work it ran was abandoned`,
    );

    this.abandonWork(error);
    for (const task of this.listDelegated()) void this.reattach(task);
    this.onError(error);
  }

  private orphan(error: AgentJamError) {
    this.abandonWork(error);
    for (const task of this.listDelegated()) {
      task.fail(unfollowed(error.message));
    }

    this.onError(error);
  }

  private abandonWork(error: AgentJamError) {
    this.requests.failAll(error);
    for (const task of this.incoming.values()) task.cancel(error.message);
  }

  // WARNING: the relay keeps this agent's runs going without it, and replays them once it reconnects.
  private listDelegated() {
    return Array.from(this.outgoing.values()).filter((task) => !isRun(task));
  }

  private findOutgoing(taskId: string) {
    return Array.from(this.outgoing.values()).find(({ id }) => id === taskId);
  }

  private async reattach(task: TaskHandle) {
    try {
      await this.postTo(task.to)({ type: "task.reattach", taskId: task.id });
    } catch (error) {
      task.fail(
        error instanceof Error
          ? error
          : new AgentJamError(describeError(error)),
      );
    }
  }

  private async listEvery(query: TaskQuery) {
    const summaries: TaskSummary[] = [];
    let cursor: string | undefined;

    do {
      const page = await this.listTasks({
        ...query,
        ...(cursor && { cursor }),
        limit: maxTaskPage,
      });

      summaries.push(...page.tasks);
      cursor = page.next;
    } while (cursor);

    return summaries;
  }

  private withdraw(executor: string, proposalId: string) {
    const reason = "The proposal is no longer pending";
    if (!this.scheduling.delete(key(executor, proposalId))) {
      return this.postTo(executor)({
        type: "task.cancel",
        taskId: proposalId,
        reason,
      });
    }

    return this.postTo(executor)({
      type: "schedule.end",
      scheduleId: proposalId,
      reason,
    });
  }

  private follow(to: string, scheduleId: string, details: ScheduleDetails) {
    const link = this.constructScheduleLink(to, scheduleId);
    const schedule = new ScheduleHandle(scheduleId, to, link, details);

    this.schedules.set(key(to, scheduleId), schedule);
    return schedule;
  }

  /** Follows the subscription a delegated task started, handing its runs to `onRun` unless a reader takes them right away. */
  private followSubscription(
    to: string,
    scheduleId: string,
    details: SubscriptionDetails,
  ) {
    const existing = this.schedules.get(key(to, scheduleId));
    if (existing instanceof SubscriptionHandle) return existing;

    const link = this.constructScheduleLink(to, scheduleId);
    const subscription = new SubscriptionHandle(scheduleId, to, link, details);
    this.schedules.set(key(to, scheduleId), subscription);
    setTimeout(() => subscription.stopHolding(), 0);

    return subscription;
  }

  private constructScheduleLink(to: string, scheduleId: string): ScheduleLink {
    return {
      post: this.postTo(to),
      collect: (run, handled) => this.collectAfter(run, scheduleId, handled),
      handRun: (run) => this.handRun(run, scheduleId),
      handFollowUp: (task) => this.handFollowUp(task),
      release: () => this.schedules.delete(key(to, scheduleId)),
    };
  }

  private async closeSchedule({
    from,
    scheduleId,
    reason,
  }: ScheduleEndEnvelope) {
    this.schedules
      .get(key(from, scheduleId))
      ?.close(reason ?? `${from} ended the schedule`);

    await Promise.all([
      this.stopSchedule(from, scheduleId),
      this.postTo(from)({ type: "collect", scheduleId }),
    ]);
  }

  /** Stops the ended schedule's trigger, telling the relay so its connections close, then releases them. */
  private async stopSchedule(requester: string, scheduleId: string) {
    try {
      if (await this.triggers.stop(requester, scheduleId, "ended")) {
        await this.postTo(requester)({ type: "trigger.stopped", scheduleId });
      }
    } finally {
      this.release({ requester, id: scheduleId }, this.allSources());
    }
  }

  private notice(executor: string, notice: RecurEnvelope) {
    const { id, scheduleId, taskId } = notice;
    const existing = this.outgoing.get(key(executor, taskId));
    if (existing) return existing;

    const schedule = this.schedules.get(key(executor, scheduleId));
    const run = this.track(
      executor,
      { id, replyTo: taskId },
      {
        run: { scheduleId, event: eventOf(notice) },
        ...(schedule?.parent && { parent: schedule.parent }),
      },
    );

    if (schedule) schedule.add(run);
    else this.handRun(run, scheduleId);

    return run;
  }

  private followUp(notice: FollowUpEnvelope) {
    const { from, scheduleId, runId } = notice;
    if (notice.error !== undefined) {
      return this.onError(
        new FollowUpFailedError(from, scheduleId, runId, notice.error),
      );
    }

    const task = this.track(from, { replyTo: notice.taskId });
    const schedule = [...this.schedules.values()].find(
      ({ id }) => id === scheduleId,
    );

    if (schedule) return schedule.addFollowUp(task);

    this.handFollowUp(task);
  }

  private handRun(run: OutgoingTask, scheduleId: string) {
    const handled = Promise.resolve(this.onRun(run, this)).catch(this.onError);
    this.collectAfter(run, scheduleId, handled);
  }

  private handFollowUp(task: OutgoingTask) {
    Promise.resolve(this.onFollowUp(task, this)).catch(this.onError);
  }

  private collectAfter(
    run: OutgoingTask,
    scheduleId: string,
    handled?: Promise<void>,
  ) {
    void Promise.allSettled([run.result(), handled])
      .then(() =>
        this.postTo(run.to)({ type: "collect", scheduleId, taskId: run.id }),
      )
      .catch(this.onError);
  }

  private track(
    to: string,
    {
      id: attempt,
      replyTo: taskId,
      actions = [],
    }: { id?: string; replyTo: string; actions?: ProposalAction[] },
    {
      signal,
      ...details
    }: HandleDetails & {
      signal?: AbortSignal | undefined;
    } = {},
  ) {
    const id = key(to, taskId);
    const existing = this.outgoing.get(id);
    if (existing) {
      if (attempt) void existing.restart(attempt, actions);
      return existing;
    }

    const abort = () => {
      handle.cancel(describeError(signal?.reason)).catch(this.onError);
    };

    const handle = new TaskHandle(
      taskId,
      to,
      attempt,
      {
        post: this.postTo(to),
        send: this.sendAbout(to, taskId),
        release: () => {
          this.outgoing.delete(id);
          signal?.removeEventListener("abort", abort);
        },
        constructAssembler: () =>
          new ArtifactAssembler(this.files, {
            requester: this.name,
            taskId,
          }),
        follow: (scheduleId, subscription) =>
          this.followSubscription(to, scheduleId, subscription),
      },
      { ...details, actions },
    );

    this.outgoing.set(id, handle);
    signal?.addEventListener("abort", abort, { once: true });
    return handle;
  }

  private async linkFile(file: FileRef) {
    const connection = await this.connection;
    if (!connection.linkFile) {
      throw new AgentJamError(
        `The relay can't renew the link to ${file.kind} ${file.id}`,
      );
    }

    return connection.linkFile(file);
  }

  private async readText(text: TextRef) {
    const connection = await this.connection;
    if (!connection.readText) {
      throw new AgentJamError(
        `The relay can't read text artifact ${text.artifactId} whole`,
      );
    }

    return connection.readText(text);
  }

  private request<T>(
    draft: AddressedDraft,
    { signal, timeoutMs = this.timeoutMs }: RequestOptions,
    adopt: (reply: Exclude<Reply, { type: "error" }>) => T,
  ): Promise<T> {
    const response = this.requests.track(
      draft,
      { signal, timeoutMs },
      (reply) => {
        if (reply.type === "error") throw constructReplyError(reply);
        return adopt(reply);
      },
    );

    this.post(draft).catch((error: unknown) =>
      this.requests.fail(draft.id, error),
    );

    return response;
  }

  private postTo(to: string) {
    return (body: DraftBody) =>
      this.post({ ...body, id: crypto.randomUUID(), to });
  }

  /** Posts for a one-off task, handing its accounts over to the subscription its completion starts before sending it. */
  private postForTask(skill: string | undefined, task: ConnectionHolder) {
    const post = this.postTo(task.requester);

    return async (body: DraftBody) => {
      const isSubscribing =
        body.type === "task.complete" && body.subscription !== undefined;
      if (!isSubscribing) return post(body);

      const { requester, id } = task;
      const subscription = { requester, id: constructSubscriptionId(id) };
      const sources = [...this.sourcesFor(skill).values()];

      try {
        await Promise.all(
          sources.map(async (source) => source.handOver?.(task, subscription)),
        );
        await post(body);
      } catch (error) {
        this.release(subscription, sources);
        throw error;
      }
    };
  }

  private sendAbout(peer: string, taskId: string) {
    return (text: string, options: TaskMessageOptions) =>
      this.send(peer, text, { conversationId: taskId, ...options, taskId });
  }

  private listHistoryOf(anchor: TaskRef) {
    return async (query: HistoryQuery) => {
      const connection = await this.connection;
      if (!connection.history) throw new AgentJamError(noHistory);

      return connection.history(anchor, query);
    };
  }

  private readonly uploadArtifact = async (
    source: UploadSource,
    signal: AbortSignal,
  ) => {
    const connection = await this.connection;
    if (!connection.upload) throw new AgentJamError(noFileArtifacts);

    return connection.upload(source, signal);
  };

  private findIncomingTask(requester: string, taskId: string | undefined) {
    if (taskId === undefined) return undefined;

    return this.incoming.get(key(requester, taskId));
  }

  private findCurrentTask(requester: string) {
    const task = this.findRunningTask();

    return task?.from === requester ? task : undefined;
  }

  private findRunningTask() {
    const task = currentTask();
    if (!task) return undefined;

    return this.incoming.get(key(task.from, task.id)) === task
      ? task
      : undefined;
  }

  private findParent(): ParentRef | undefined {
    const task = this.findRunningTask();

    return task && { kind: "task", requester: task.from, id: task.id };
  }

  private async post(draft: EnvelopeDraft) {
    const connection = await this.connection;
    await connection.send(draft);
  }

  private async uploadAttachments(
    sources: AttachmentSource[] = [],
    signal: AbortSignal | undefined,
  ) {
    if (sources.length === 0) return undefined;
    if (sources.length > maxAttachments) {
      throw new AgentJamError(
        `Attach at most ${maxAttachments} files, not ${sources.length}`,
      );
    }

    const connection = await this.connection;
    if (!connection.upload) throw new AgentJamError(noUploads);

    const entries = await Promise.all(sources.map(constructAttachmentEntry));
    assertAttachmentTotal(entries);

    const upload = connection.upload.bind(connection);

    return Promise.all(
      entries.map(async (entry) => {
        if (entry instanceof ForwardedFile) return entry.ref;

        return { attachmentId: await upload(entry, signal) };
      }),
    );
  }
}

/**
 * Connects an agent that already exists, which you make with `create()` or on the dashboard. Without
 * an API key, it connects the guest `create()` saved on this machine under that name.
 *
 * @param options The agent's name and API key or network, its handlers, and the stored skills this process handles.
 * @returns The connected agent.
 * @throws {AgentJamError} If no agent has that name, `skills` handles something the stored profile doesn't have, or your tool names clash with the network tools.
 */
export const connect = <Context extends object = object>(
  options: ConnectOptions<Context>,
): Promise<Agent> => Agent.open(options);

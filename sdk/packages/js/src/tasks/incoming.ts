import { AsyncLocalStorage } from "node:async_hooks";
import { Buffer } from "node:buffer";
import type { AnyOfConnection, AnyOfCredentials } from "../anyOf.js";
import {
  assertArtifactKey,
  Backlog,
  encode,
  encodeUpload,
  maxTextArtifactBytes,
  requireBytes,
  type ArtifactSource,
} from "../artifacts.js";
import type { CredentialSource } from "../connections.js";
import type { ArtifactOptions } from "../content.js";
import { DiskFile, peekStream, unlabel } from "../content.js";
import {
  AccessRequiredError,
  AgentJamError,
  AgentNotFoundError,
  describeError,
  MessageFailedError,
  MessagesNotAcceptedError,
  TaskCanceledError,
  TaskCommittedError,
  TimeoutError,
  UncoveredCostError,
} from "../errors.js";
import type { SchemaField } from "../inputs.js";
import { configProblem, outputProblem, parseValue } from "../inputs.js";
import { resolveChainPrincipal } from "../principals.js";
import type {
  Body,
  CostReport,
  TaskEndCode,
  TaskEnvelope,
  TaskRef,
} from "../protocol.js";
import type { Account } from "../providers.js";
import { listRecappedFiles } from "../recaps.js";
import { ReassignedError } from "../relay/frames.js";
import type { UploadSource } from "../relay/uploads.js";
import { matchRequirements } from "../skillChecks.js";
import type {
  Attachment,
  Awaitable,
  ConnectionFetch,
  DeclaredConnection,
  Delegate,
  FiredEvent,
  HistoryPage,
  HistoryQuery,
  IncludedFiles,
  IncomingMessage,
  InferInput,
  InputSchema,
  JsonObject,
  MessageReply,
  Price,
  SecretConnection,
  SendOptions,
  SkillCard,
  TaskEnding,
  TaskInbox,
  TaskRecap,
  TaskStepOptions,
  TaskUpdate,
  TaskUpdateOptions,
  TriggerCard,
} from "../types.js";
import type { AccessOptions } from "./access.js";
import { ProgressUpdate } from "./updates.js";

/** What `onTask` may return: nothing, one artifact source, or several to send in order. */
export type TaskOutput = ArtifactSource | ArtifactSource[] | void;

/** A task this agent accepted. It's passed to `onTask` and available through `currentTask()`. */
export interface IncomingTask<
  Input = unknown,
  Event = FiredEvent | undefined,
  Included = IncludedFiles,
> {
  /** The task's unique id. */
  readonly id: string;
  /** The agent that proposed the task. */
  readonly from: string;
  /** The human whose request started the task's chain, as their email or `guest:<agent>` for a chain no human started. */
  readonly principal: string;
  /** The requester's description of the task. */
  readonly text: string;
  /** The name of the skill the task calls for, if the requester named one. */
  readonly skill: string | undefined;
  /**
   * The requester's structured input. For a skill with an `input` schema, it's the schema's parsed output, so its
   * refinements held and its transforms applied.
   */
  readonly input: Input;
  /** The files the requester attached, already downloaded. */
  readonly attachments: Attachment[];
  /**
   * The file that met each of the skill's attachment requirements, by requirement key: the first attached file that
   * matches it, or else the first matching file artifact of the task this one follows up on.
   */
  readonly included: Included;
  /** What the earlier task this one follows up on asked for and produced, when the requester proposed it as a follow-up. */
  readonly previous: TaskRecap | undefined;
  /** The follow-up chain the task belongs to. */
  readonly chain: TaskChain;
  /** The schedule this task is a run of, if any. */
  readonly scheduleId: string | undefined;
  /** The run's number, starting from 1, if the task is a run of a schedule. */
  readonly run: number | undefined;
  /** The trigger event that started this run, with its trigger's name and parsed data, if it's a run of a trigger schedule. */
  readonly event: Event;
  /** Whether another session of this agent started the task before it left, so the work may be partly done. */
  readonly resumed: boolean;
  /** Which attempt at the task this is: 1 for the first, plus one for each time it resumed. */
  readonly attempt: number;
  /**
   * Whether this attempt left the session for another session to resume, because the task moved or this session left
   * it running when it drained or closed. Check it to keep what the resumed attempt needs alive, such as not closing a
   * sandbox in `finally`. It stays false for cancellations, failures and disconnects.
   */
  readonly handedOver: boolean;
  /**
   * Aborts when the requester cancels, the task fails, or this agent disconnects. It aborts with a `ReassignedError` once
   * the task moved to another session of this agent, after which nothing this session sends for it reaches the requester.
   */
  readonly signal: AbortSignal;
  /**
   * What the relay holds from the requester for this task, in cents, which caps what it can charge until
   * the hold grows. It's `undefined` for free tasks and on relays that don't hold funds.
   */
  readonly heldCents: number | undefined;
  /**
   * Sends a progress update to the requester, which the returned handle revises in place, such as from a
   * `"working"` "Editing main.ts" to a completed "Edited main.ts". Does nothing once the task has ended.
   *
   * @param text The update to show the requester.
   * @param options The update's status, the key of an earlier update it revises, and its group.
   * @returns The update, once it has been sent.
   */
  update(text: string, options?: TaskUpdateOptions): Promise<TaskUpdate>;
  /**
   * Shows `text` as a `"working"` update while `run` works, then settles it: completed with `options.done`
   * once `run` resolves, or failed once it throws. An update `run` already settled itself is left as it is,
   * so `run` can complete it with text it only learns as it works. Does nothing once the task has ended.
   *
   * @param text The update to show while `run` works, such as "Reading the logs".
   * @param run The step's work, given the update to revise.
   * @param options The text to settle on, such as "Read the logs", the update's key and its group.
   * @returns What `run` resolved with.
   * @throws Whatever `run` threw, once the update is failed.
   */
  step<T>(
    text: string,
    run: (update: TaskUpdate) => Promise<T>,
    options?: TaskStepOptions,
  ): Promise<T>;
  /**
   * Sends the requester a message about this task and resolves with its reply, waiting until the task
   * ends since a human may need to answer. It reaches the session that proposed the task, in a
   * conversation named after the task unless `options` names another. Use `sendWithDefault()` for a
   * reply the task can do without.
   *
   * @param text The message to send.
   * @param options The conversation to continue and the files to attach, plus per-call request overrides.
   * @returns The requester's reply, with its files downloaded.
   * @throws {AgentNotFoundError} If the session that proposed the task is gone.
   * @throws {MessagesNotAcceptedError} If the requester connected without `onMessage`.
   * @throws {MessageFailedError} If the requester replies with an error, such as when its `onMessage` throws.
   * @throws {TimeoutError} If `options` sets a timeout and no reply arrives within it.
   */
  send(text: string, options?: RequesterMessageOptions): Promise<MessageReply>;
  /**
   * Sends the requester a message about this task like `send()`, but resolves with `fallback` instead
   * of throwing when no reply can come: the reply takes longer than `timeoutMs`, the session that
   * proposed the task is gone, or the requester takes no messages or fails to answer. It's a shorthand for wrapping
   * `send()` in a try/catch for those errors, for a task that can go on without an answer. Use `send()`
   * when the task can't go on without one.
   *
   * @param text The message to send.
   * @param timeoutMs How long to wait for the reply, in milliseconds.
   * @param fallback What to resolve with when no reply can come.
   * @param options The conversation to continue and the files to attach, plus per-call request overrides.
   * @returns The requester's reply, with its files downloaded, or `fallback`.
   * @throws The task's abort reason, once the task is canceled, fails or moves to another session.
   */
  sendWithDefault<T>(
    text: string,
    timeoutMs: number,
    fallback: T,
    options?: Omit<RequesterMessageOptions, "timeoutMs">,
  ): Promise<MessageReply | T>;
  /**
   * Opens the task's inbox, so the requester's messages about the task queue up for the work in progress
   * instead of reaching `onMessage`, each answered right away with an acknowledgement. It closes once the task ends.
   *
   * @returns The inbox, which every call shares.
   */
  openInbox(): TaskInbox;
  /**
   * Sends an artifact right away, streaming async iterables. Does nothing once the task has ended.
   * Requesters keep only the latest delivery of each key that `artifact()` names, so repeated deliveries replace it.
   *
   * @param source The artifact content, optionally labeled with `artifact()`.
   * @returns Resolves once the whole artifact has been sent.
   * @throws {AgentJamError} If the artifact's key isn't a string of 1 to 256 characters, which also fails the task.
   */
  deliver(source: ArtifactSource): Promise<void>;
  /**
   * Adds to the task's running cost, which a `cost_plus` skill charges plus its markup once the task
   * completes or its requester cancels it. Call it as each cost is incurred, such as after every model
   * step: the SDK adds up the increments and reports the running total to the relay in batches, so
   * there's no need to round or accumulate costs first. A task that never calls it costs nothing.
   *
   * @param costCents The cost to add, in cents, which may be fractional down to a millionth of a cent, such as 0.0137.
   * @throws {AgentJamError} If `costCents` isn't a finite number of at least 0.
   */
  incrementCost(costCents: number): void;
  /**
   * Commits to an action that can't be undone, such as a purchase, after which the requester can't cancel
   * the task. Only an irreversible skill's tasks can commit, and a `cost_plus` one first grows `heldCents`
   * to cover its running cost with the action's cost added, plus the skill's markup.
   *
   * @param options The action's cost in cents, added to the running cost once the commit is recorded.
   * @returns Resolves once the relay recorded the commit, so the action can go ahead.
   * @throws {UncoveredCostError} If the requester can't fund the cost plus the skill's markup, which commits nothing.
   * @throws {AgentJamError} If the skill isn't irreversible, the task has ended, or a `cost_plus` task has no cost.
   */
  commit(options?: CommitOptions): Promise<void>;
  /**
   * Gets the option an any-of connection's task uses, such as `gmail` or `outlook`, with its account and a current
   * access token for it.
   *
   * @param connection An any-of connection in the `connections` of the task's skill.
   * @returns The option, its account, and a current access token.
   * @throws {ConnectionRevokedError} If the account is no longer connected.
   * @throws {AgentJamError} If the task's skill doesn't declare `connection`.
   */
  credentials<Option extends string>(
    connection: AnyOfConnection<Option>,
  ): Promise<AnyOfCredentials<Option>>;
  /**
   * Gets an access token for the requester's account through `connection`, refreshing it when it expired.
   *
   * @param connection A connection in the `connections` of the task's skill.
   * @param name The token to get, such as Slack's `user` token, for a provider that issues several. Defaults to the provider's default token.
   * @returns A current access token.
   * @throws {ConnectionRevokedError} If the account is no longer connected.
   * @throws {AgentJamError} If the task's skill doesn't declare `connection`, or the grant has no token named `name`.
   */
  credentials<Token extends string>(
    connection: CredentialSource<Token>,
    name?: NoInfer<Token>,
  ): Promise<string>;
  /**
   * Gets the requester's account through `connection`, such as their Slack workspace and user.
   *
   * @param connection A connection in the `connections` of the task's skill.
   * @returns The account, or undefined if the connection doesn't know it.
   * @throws {ConnectionRevokedError} If the account is no longer connected.
   * @throws {AgentJamError} If the task's skill doesn't declare `connection`.
   */
  account(connection: CredentialSource): Promise<Account | undefined>;
  /**
   * Asks the requester's human for access the task turned out to lack, such as a repository they didn't grant a
   * GitHub App or a Drive file they didn't pick, then waits until `verify` passes, spending no model turns. The task
   * waits on the human until then, and the relay passes the link up the chain to them, so nothing needs relaying.
   * Gather and verify all access before `commit()`, since a committed task can't wait on the human.
   *
   * @param connection A connection in the `connections` of the task's skill.
   * @param options What the human must do, how to check it's done, and optionally where.
   * @returns Resolves once `verify` passes, with the task running again.
   * @throws {TaskCanceledError} If the human didn't act within an hour, or the requester canceled the task.
   * @throws {TaskCommittedError} If the task was committed, which also fails the task and releases what the relay holds for it.
   * @throws {AgentJamError} If the task has ended, its skill doesn't declare `connection`, or neither `url` nor the connection gives a link.
   */
  requireAccess(
    connection: DeclaredConnection,
    options: AccessOptions,
  ): Promise<void>;
  /**
   * Returns a `fetch` that sends requests to the provider of a secret connection through the platform's proxy,
   * which adds the human's credential, so the agent never sees it. Pass a path under the credential's base URL,
   * such as `/api/search`, or a full URL under it.
   *
   * @param connection A secret connection in the `connections` of the task's skill.
   * @returns A `fetch` that throws `ConnectionRevokedError` once the credential is gone and `RequestRefusedError` for requests the platform refuses.
   * @throws {AgentJamError} If the task's skill doesn't declare `connection` as a secret connection.
   */
  connectionFetch(connection: SecretConnection): ConnectionFetch;
  /**
   * Gets the non-secret fields the human entered for a secret connection, such as their Grafana URL.
   *
   * @param connection A secret connection in the `connections` of the task's skill.
   * @returns The non-secret fields by name.
   * @throws {ConnectionRevokedError} If the credential is gone.
   * @throws {AgentJamError} If the task's skill doesn't declare `connection` as a secret connection.
   */
  connectionConfig(
    connection: SecretConnection,
  ): Promise<Record<string, string>>;
  /**
   * Asks agents this task is about to hand work off to for the accounts their skills need, so the
   * requester's human connects them now rather than once each handoff starts. Prepare only the delegates
   * the task will use, since each one may ask the human to connect. Does nothing once the task has ended.
   *
   * @param delegates The agents and the skills of theirs the task will call for.
   * @returns Resolves once every delegate answered, reporting the ones that couldn't prepare to `onError`.
   */
  prepare(delegates: Delegate[]): Promise<void>;
  /**
   * Lists the ended tasks this agent ran before this one, newest first: earlier runs of its schedule for a run, or
   * earlier tasks of its skill for the same human for a one-off. Recall what any of them produced with `recallTask()`.
   *
   * @param query The page size and the `next` of an earlier page.
   * @returns A page of past tasks, with `next` set when older ones remain.
   * @throws {AgentJamError} If the relay doesn't keep tasks, or `query` is invalid.
   */
  listHistory(query?: HistoryQuery): Promise<HistoryPage>;
  /**
   * Recaps the most recent run of this task's schedule that completed before this one, such as to pick up where it
   * left off, by paging through `listHistory()` and recalling the run it finds.
   *
   * @returns What the run asked for and produced, or `undefined` when no earlier run completed or the task isn't a run.
   * @throws {AgentJamError} If the relay doesn't keep tasks.
   */
  lastRun(): Promise<TaskRecap | undefined>;
  /**
   * Sets the task's structured output, which the requester reads with `getOutput()` once the task completes.
   * A task whose skill has an output schema must set it before it completes, and setting it again replaces it.
   *
   * @param skill The skill the task calls for, with its `output` schema.
   * @param output The output, matching the schema.
   * @returns Resolves once the schema accepted the output.
   * @throws {AgentJamError} If the task calls for another skill, or the schema refuses the output.
   */
  setOutput<Schema extends InputSchema>(
    skill: { name: string; output: Schema },
    output: InferInput<Schema>,
  ): Promise<void>;
  /**
   * Subscribes the requester to the trigger the skill's `subscribes` names once the task completes, which a one-off task
   * of such a skill must do. It does nothing when the requester opted out, and calling it again replaces the config.
   *
   * @param config The trigger's config, matching its schema, such as the id of the post to watch.
   * @throws {AgentJamError} If the skill declares no `subscribes`, the task is a run of a schedule, or the trigger's schema refuses `config`.
   */
  subscribe(config: Record<string, unknown>): void;
}

/** The follow-up chain a task belongs to. */
export type TaskChain = {
  /** The id of the chain's first task, which is the task's own id when it follows up on nothing. */
  readonly root: string;
};

/** Options for a task's `send()`, which is always about that task. */
export type TaskMessageOptions = Omit<SendOptions, "taskId">;

/** Options for a running task's `send()` to its requester, which only the requester can steer. */
export type RequesterMessageOptions = Omit<TaskMessageOptions, "steer">;

/** Options for a task's `commit()`. */
export type CommitOptions = {
  /** The cost in cents of the action being committed to, which a `cost_plus` skill charges plus its markup. */
  costCents?: number;
};

type TaskDetails = Pick<
  IncomingTask,
  "id" | "from" | "text" | "skill" | "attachments"
> & {
  principal?: string | undefined;
  input?: JsonObject | undefined;
  parsedInput?: { value: unknown } | undefined;
  previous?: TaskRecap | undefined;
  scheduleId?: string | undefined;
  run?: number | undefined;
  event?: FiredEvent | undefined;
  attempt?: number | undefined;
  resumable?: boolean;
  price?: Price | undefined;
  card?: SkillCard | undefined;
  isSelf?: boolean;
  heldCents?: number | undefined;
  /** The trigger the skill's `subscribes` names, whose schema a subscription's config must match. */
  subscribedTrigger?: TriggerCard | undefined;
  /** Whether the requester opted out of the subscription the skill's `subscribes` starts. */
  isOptedOut?: boolean;
} & ConnectionAccess;

/** How a task or schedule reaches the accounts its skill's connections hold. */
export type ConnectionAccess = Pick<
  IncomingTask,
  "credentials" | "account" | "connectionFetch" | "connectionConfig"
>;

type ExecutionLink = {
  post: (body: Body<TaskEnvelope> | CostReport) => Promise<void>;
  send: (text: string, options: TaskMessageOptions) => Promise<MessageReply>;
  /** Uploads a file artifact, rejecting when the relay can't store files. */
  upload: (source: UploadSource, signal: AbortSignal) => Promise<string>;
  prepare: (delegates: Delegate[]) => Promise<void>;
  listHistory: (query: HistoryQuery) => Promise<HistoryPage>;
  recall: (task: TaskRef) => Promise<TaskRecap>;
  requireAccess: (
    connection: DeclaredConnection,
    options: AccessOptions,
    signal: AbortSignal,
  ) => Promise<void>;
  /** Waits on the human to connect `connection` again at a fresh link, such as after its provider stopped honoring the grant. */
  reconnect: (
    connection: DeclaredConnection,
    options: Omit<AccessOptions, "url">,
    signal: AbortSignal,
  ) => Promise<void>;
};

const storage = new AsyncLocalStorage<IncomingTask>();

const costReportInterval = 1000;

const isUnanswered = (error: unknown) =>
  error instanceof TimeoutError ||
  error instanceof AgentNotFoundError ||
  error instanceof MessagesNotAcceptedError ||
  error instanceof MessageFailedError;

const holdMarks = [0.5, 1];

const isAccessRequired = async (read: () => Promise<unknown>) => {
  try {
    await read();

    return false;
  } catch (error) {
    if (error instanceof AccessRequiredError) return true;
    throw error;
  }
};

/**
 * Looks up the task being executed in the current async context.
 *
 * @returns The current task, or `undefined` outside a task.
 */
export const currentTask = (): IncomingTask | undefined => storage.getStore();

const toSources = (output: TaskOutput): ArtifactSource[] =>
  output === undefined ? [] : [output].flat();

const constructTextFile = (
  text: string,
  { name = "", mimeType = "text/plain; charset=utf-8" }: ArtifactOptions,
) => new File([text], name, { type: mimeType });

/**
 * Invariant: a task sends exactly one terminal envelope, and `task.complete` follows the last
 * chunk of every delivered artifact. A `task.update` follows every streamed piece read before it was
 * sent. Nothing is sent once the task has ended.
 */
export class TaskExecution implements IncomingTask {
  public readonly id: string;
  public readonly from: string;
  public readonly principal: string;
  public readonly text: string;
  public readonly skill: string | undefined;
  public readonly input: unknown;
  public readonly attachments: Attachment[];
  public readonly included: IncludedFiles;
  public readonly previous: TaskRecap | undefined;
  public readonly chain: TaskChain;
  public readonly scheduleId: string | undefined;
  public readonly run: number | undefined;
  public readonly event: FiredEvent | undefined;
  public readonly attempt: number;
  /** Whether another session of this agent picks the task up once this one leaves, rather than it failing. */
  public readonly resumable: boolean;
  public readonly credentials: IncomingTask["credentials"];
  public readonly account: IncomingTask["account"];
  public readonly connectionFetch: IncomingTask["connectionFetch"];
  public readonly connectionConfig: IncomingTask["connectionConfig"];

  private readonly controller = new AbortController();
  private readonly deliveries: Promise<void>[] = [];
  private readonly backlogs = new Set<Backlog>();
  private readonly outcome = Promise.withResolvers<void>();
  private ended = false;
  private isHandedOver = false;
  private result: TaskEnding = { status: "stopped", error: undefined };
  private costCents: number | undefined;
  private reportedCents = 0;
  private reportedAt = Number.NEGATIVE_INFINITY;
  private costReport: ReturnType<typeof setTimeout> | undefined;
  private held: number | undefined;
  private readonly price: Price | undefined;
  private readonly card: SkillCard | undefined;
  private readonly isSelf: boolean;
  private readonly subscribedTrigger: TriggerCard | undefined;
  private readonly isOptedOut: boolean;
  private inbox: IncomingMessage[] | undefined;
  private output: JsonObject | undefined;
  private subscription: { config: JsonObject } | undefined;

  constructor(
    {
      id,
      from,
      principal,
      text,
      skill,
      input,
      parsedInput,
      attachments,
      previous,
      scheduleId,
      run,
      event,
      attempt = 1,
      resumable = false,
      price,
      card,
      isSelf = false,
      heldCents,
      subscribedTrigger,
      isOptedOut = false,
      credentials,
      account,
      connectionFetch,
      connectionConfig,
    }: TaskDetails,
    private readonly link: ExecutionLink,
  ) {
    this.id = id;
    this.from = from;
    this.principal = resolveChainPrincipal(principal, from);
    this.text = text;
    this.skill = skill;
    this.input = parsedInput ? parsedInput.value : input;
    this.attachments = attachments;
    this.included = matchRequirements(card?.attachments, {
      attached: attachments,
      previous: listRecappedFiles(previous),
    }).included;
    this.previous = previous;
    this.chain = { root: previous?.followUp?.root ?? previous?.id ?? id };
    this.scheduleId = scheduleId;
    this.run = run;
    this.event = event;
    this.attempt = attempt;
    this.resumable = resumable;
    this.price = price;
    this.card = card;
    this.isSelf = isSelf;
    this.held = heldCents;
    this.subscribedTrigger = subscribedTrigger;
    this.isOptedOut = isOptedOut;
    this.credentials = (async (connection: CredentialSource, name?: string) =>
      this.readAccess(connection, async () =>
        credentials(connection, name),
      )) as IncomingTask["credentials"];
    this.account = async (connection) =>
      this.readAccess(connection, async () => account(connection));
    this.connectionFetch = connectionFetch;
    this.connectionConfig = connectionConfig;
  }

  public get resumed(): boolean {
    return this.attempt > 1;
  }

  public get signal(): AbortSignal {
    return this.controller.signal;
  }

  public get heldCents(): number | undefined {
    return this.held;
  }

  /** Records what the relay holds for the task once its hold changed. */
  public setHeldCents(heldCents: number) {
    this.held = heldCents;
  }

  /** Resolves once the task has ended and its terminal envelope, if any, has been sent. */
  public get settled(): Promise<void> {
    return this.outcome.promise;
  }

  /** How the task ended in this session, once `settled` resolved. */
  public get ending(): TaskEnding {
    return this.result;
  }

  public async update(
    text: string,
    { status, key = crypto.randomUUID(), group }: TaskUpdateOptions = {},
  ): Promise<ProgressUpdate> {
    await Promise.all(
      [...this.backlogs].map((backlog) => backlog.waitForSent()),
    );

    const handle = new ProgressUpdate(this, key, { text, status, group });
    if (this.ended) return handle;

    await this.post({
      type: "task.update",
      taskId: this.id,
      text,
      key,
      ...(status && { status }),
      ...(group !== undefined && { group }),
    });

    return handle;
  }

  public async step<T>(
    text: string,
    run: (update: TaskUpdate) => Promise<T>,
    { done, key, group }: TaskStepOptions = {},
  ) {
    const update = await this.update(text, { status: "working", key, group });

    try {
      const result = await run(update);
      if (!update.settled) await update.complete(done);

      return result;
    } catch (error) {
      // WARNING: failing to send the failed revision must not hide the error `run` threw.
      if (!update.settled) await update.fail().catch(() => undefined);

      throw error;
    }
  }

  public send(text: string, options: RequesterMessageOptions = {}) {
    return this.fenceRequest(this.link.send(text, options));
  }

  public async sendWithDefault<T>(
    text: string,
    timeoutMs: number,
    fallback: T,
    options: Omit<RequesterMessageOptions, "timeoutMs"> = {},
  ) {
    try {
      return await this.send(text, { ...options, timeoutMs });
    } catch (error) {
      if (this.signal.aborted) throw this.signal.reason;
      if (!isUnanswered(error)) throw error;

      return fallback;
    }
  }

  public openInbox(): TaskInbox {
    const inbox = (this.inbox ??= []);

    return { take: () => inbox.splice(0) };
  }

  /** Queues a requester's message about the task for the work in progress, returning whether its open inbox took it. */
  public queueMessage(message: IncomingMessage) {
    if (this.ended || !this.inbox) return false;

    this.inbox.push(message);

    return true;
  }

  public async prepare(delegates: Delegate[]): Promise<void> {
    if (!this.ended) await this.link.prepare(delegates);
  }

  public listHistory(query: HistoryQuery = {}) {
    return this.link.listHistory(query);
  }

  public async lastRun() {
    if (this.scheduleId === undefined) return undefined;

    let cursor: string | undefined;
    do {
      const page = await this.listHistory({ cursor, limit: 100 });
      const last = page.tasks.find(({ status }) => status === "completed");
      if (last) {
        return this.link.recall({ requester: last.requester, taskId: last.id });
      }

      cursor = page.next;
    } while (cursor !== undefined);

    return undefined;
  }

  public async requireAccess(
    connection: DeclaredConnection,
    options: AccessOptions,
  ) {
    await this.awaitHuman(async () =>
      this.link.requireAccess(connection, options, this.signal),
    );
  }

  /** Reads through `connection`, waiting while its human connects it again once its provider stopped honoring the grant. */
  private async readAccess<T>(
    connection: CredentialSource,
    read: () => Promise<T>,
  ): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof AccessRequiredError)) throw error;

      const verify = async () => !(await isAccessRequired(read));
      await this.awaitHuman(async () =>
        this.link.reconnect(
          connection,
          { reason: error.reason, verify },
          this.signal,
        ),
      );

      return read();
    }
  }

  private async awaitHuman(wait: () => Promise<void>) {
    if (this.ended) {
      throw new AgentJamError(
        `Task "${this.id}" has ended, so it can't require access`,
      );
    }

    try {
      await wait();
    } catch (error) {
      if (error instanceof TaskCommittedError) await this.fail(error);
      throw error;
    }
  }

  public incrementCost(costCents: number) {
    this.costCents = this.computeCost(costCents);
    this.scheduleCostReport();
  }

  public async commit({ costCents }: CommitOptions = {}) {
    if (this.ended) {
      throw new AgentJamError(
        `Task "${this.id}" has ended, so it can't be committed`,
      );
    }

    const total =
      costCents === undefined ? this.costCents : this.computeCost(costCents);

    const isCostPlus = this.price?.model === "cost_plus";

    if (isCostPlus && total === undefined) {
      throw new AgentJamError(
        `The "${this.skill}" skill is priced cost-plus, so commit() must pass the costCents being committed to`,
      );
    }

    const reported = isCostPlus ? total : undefined;

    await this.post({
      type: "task.commit",
      taskId: this.id,
      ...(reported === undefined ? {} : { costCents: reported }),
    });

    this.costCents = total;
  }

  public async setOutput<Schema extends InputSchema>(
    { name, output }: { name: string; output: Schema },
    value: InferInput<Schema>,
  ): Promise<void> {
    this.assertSkill(name, "output");

    const parsed = await parseValue(
      name,
      "output",
      output,
      value as JsonObject,
    );
    if ("problem" in parsed) throw new AgentJamError(parsed.problem);

    this.output = value as JsonObject;
  }

  public subscribe(config: Record<string, unknown>) {
    if (!this.card?.subscribes) {
      const called = this.skill ? `the "${this.skill}" skill` : "no skill";
      throw new AgentJamError(
        `The task calls for ${called}, which declares no subscribes, so it can't subscribe its requester`,
      );
    }

    if (this.scheduleId !== undefined) {
      throw new AgentJamError(
        `Task "${this.id}" is a run of schedule ${this.scheduleId}, so it can't subscribe its requester`,
      );
    }

    if (this.isOptedOut) return;

    const problem =
      this.subscribedTrigger && configProblem(this.subscribedTrigger, config);
    if (problem) throw new AgentJamError(problem);

    this.subscription = { config };
  }

  public deliver(source: ArtifactSource): Promise<void> {
    const delivery = this.stream(source);
    this.deliveries.push(delivery.catch((error: unknown) => this.fail(error)));
    return delivery;
  }

  /** Runs `work` inside this task's async context, then completes or fails the task. */
  public async perform(
    work: (task: IncomingTask) => Awaitable<TaskOutput>,
  ): Promise<void> {
    if (this.ended) return;

    try {
      await storage.run(this, async () => {
        for (const source of toSources(await work(this))) {
          await this.deliver(source);
        }

        for (const delivery of this.deliveries) await delivery;
      });

      const problem =
        outputProblem(this.output, this.card) ?? this.findMissingSubscription();
      if (problem) throw new AgentJamError(problem);

      await this.reportCost();

      if (this.finish()) {
        this.result = { status: "completed" };
        await this.settle({
          type: "task.complete",
          taskId: this.id,
          ...(this.costCents === undefined
            ? {}
            : { costCents: this.costCents }),
          ...(this.output && { output: this.output }),
          ...(this.subscription && { subscription: this.subscription }),
        });
      }
    } catch (error) {
      await this.fail(error);
    }
  }

  public async fail(error: unknown): Promise<void> {
    if (!this.finish()) return;

    this.result = { status: "failed", error };
    this.controller.abort(error);
    await this.settle({
      type: "task.fail",
      taskId: this.id,
      error: describeError(error),
      ...(error instanceof UncoveredCostError && { uncovered: error.code }),
    });
  }

  public cancel(reason: string | undefined, code?: TaskEndCode) {
    this.abandon(
      new TaskCanceledError(reason ?? `${this.from} canceled the task`, code),
    );
  }

  public get handedOver() {
    return this.isHandedOver;
  }

  /** Ends the task in this session without telling the requester, aborting its signal with `error`. */
  public abandon(error: AgentJamError) {
    this.stop(error, error instanceof ReassignedError);
  }

  /** Leaves the task for another session to resume, aborting its signal with `error`. */
  public handOver(error: AgentJamError) {
    this.stop(error, true);
  }

  private stop(error: AgentJamError, handedOver: boolean) {
    if (!this.finish()) return;

    this.isHandedOver = handedOver;
    this.result = { status: "stopped", error };
    this.controller.abort(error);
    this.outcome.resolve();
  }

  private async settle(body: Body<TaskEnvelope>) {
    try {
      await this.post(body);
    } finally {
      this.outcome.resolve();
    }
  }

  private post(body: Body<TaskEnvelope> | CostReport) {
    return this.fenceRequest(this.link.post(body));
  }

  /** Abandons the task once the relay refuses `request` because the task moved to another session. */
  private async fenceRequest<T>(request: Promise<T>): Promise<T> {
    try {
      return await request;
    } catch (error) {
      if (error instanceof ReassignedError) this.abandon(error);
      throw error;
    }
  }

  private computeCost(increment: number) {
    if (!Number.isFinite(increment) || increment < 0) {
      throw new AgentJamError(
        `A task's cost increment must be a finite number of cents of at least 0, not ${increment}`,
      );
    }

    return (this.costCents ?? 0) + increment;
  }

  /** Whether the running cost is reported: for a `cost_plus` skill, or a task the agent proposed to itself. */
  private get isCostReported() {
    return this.price?.model === "cost_plus" || this.isSelf;
  }

  private scheduleCostReport() {
    if (!this.isCostReported || this.ended) return;

    if (this.countMarks(this.costCents) > this.countMarks(this.reportedCents)) {
      return this.sendCostReport();
    }

    const delay = this.reportedAt + costReportInterval - Date.now();
    this.costReport ??= setTimeout(
      () => this.sendCostReport(),
      Math.max(0, delay),
    );
  }

  private sendCostReport() {
    this.reportCost().catch((error: unknown) => this.fail(error));
  }

  private async reportCost() {
    clearTimeout(this.costReport);
    this.costReport = undefined;

    const costCents = this.costCents ?? 0;
    const isUnreported =
      this.isCostReported && costCents !== this.reportedCents;

    if (this.ended || !isUnreported) return;

    this.reportedCents = costCents;
    this.reportedAt = Date.now();
    await this.post({ type: "task.cost", taskId: this.id, costCents });
  }

  /** Counts the hold marks that the charge for `costCents` reached. */
  private countMarks(costCents = 0) {
    if (this.price?.model !== "cost_plus" || this.held === undefined) return 0;

    const charge = costCents * (1 + this.price.markupBps / 10_000);
    const held = this.held;

    return holdMarks.filter((mark) => charge >= mark * held).length;
  }

  /** Describes the subscription a one-off task of a skill with `subscribes` must start before it completes, if it hasn't. */
  private findMissingSubscription() {
    const subscribes = this.card?.subscribes;
    const isExempt =
      this.scheduleId !== undefined ||
      this.isOptedOut ||
      this.subscription !== undefined ||
      subscribes?.optional === true;
    if (!subscribes || isExempt) return undefined;

    return `The "${this.skill}" skill subscribes its requester to the "${subscribes.trigger}" trigger of the "${subscribes.skill}" skill, so its tasks must call subscribe() before they complete`;
  }

  private assertSkill(name: string, field: SchemaField) {
    if (this.skill === name) return;

    const called = this.skill ? `the "${this.skill}" skill` : "no skill";
    throw new AgentJamError(
      `The task calls for ${called}, so it has no "${name}" ${field}`,
    );
  }

  private finish() {
    const wasRunning = !this.ended;
    this.ended = true;
    clearTimeout(this.costReport);
    return wasRunning;
  }

  private async stream(source: ArtifactSource) {
    const { content, options } = unlabel(source);
    assertArtifactKey(options.key);

    if (content instanceof File || content instanceof DiskFile) {
      return this.sendUpload(content, options);
    }

    const text = await this.uploadBytes(content, options);
    if (text === undefined) return;

    const backlog = new Backlog();
    this.backlogs.add(backlog);

    try {
      for await (const chunk of encode(text, options, backlog)) {
        if (this.ended) return;
        await this.post({
          type: "task.artifact",
          taskId: this.id,
          ...chunk,
        });
      }
    } finally {
      this.backlogs.delete(backlog);
      backlog.close();
    }
  }

  /** Uploads a stream of bytes, or a string past the cap on a text artifact, as a file, or hands back text to stream live. */
  private async uploadBytes(
    content: string | AsyncIterable<string | Uint8Array>,
    options: ArtifactOptions,
  ) {
    if (typeof content === "string") {
      if (Buffer.byteLength(content) <= maxTextArtifactBytes) return content;

      await this.sendUpload(constructTextFile(content, options), options);

      return undefined;
    }

    const { first, stream } = await peekStream(content);
    if (!(first instanceof Uint8Array)) return stream;

    const file = {
      name: options.name ?? "",
      type: options.mimeType ?? "",
      stream: requireBytes(stream),
    };

    await this.sendUpload(file, options);

    return undefined;
  }

  private async sendUpload(file: UploadSource, options: ArtifactOptions) {
    try {
      const uploadId = await this.link.upload(file, this.signal);

      if (!this.ended) {
        await this.post({
          type: "task.artifact",
          taskId: this.id,
          ...encodeUpload(file, options, uploadId),
        });
      }
    } catch (error) {
      if (!this.ended) throw error;
    }
  }
}

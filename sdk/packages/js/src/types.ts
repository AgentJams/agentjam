import type { Agent } from "./agent.js";
import type { AnyOfConnection, AnyOfCredentials } from "./anyOf.js";
import type { AttachmentSource } from "./attachments.js";
import type { CredentialSource } from "./connections.js";
import type { ProposalAction } from "./protocol.js";
import type { Account } from "./providers.js";
import type { IncomingTask, TaskOutput } from "./tasks/incoming.js";

export type Awaitable<T> = T | Promise<T>;

/**
 * What a skill charges per task. A `flat` price charges `amountCents`; a `metered` price charges what the
 * executor reports with `incrementCost()`, holding `holdCents` up front and more as the charge grows. Amounts
 * in cents may be fractions of a cent, rounded to the nearest millionth of a cent.
 */
export type Price =
  | {
      /** Charges the same amount for every task. */
      model: "flat";
      /** What each task costs, in cents. */
      amountCents: number;
      /** The currency the price is in. */
      currency: "usd";
    }
  | {
      /** Charges what the executor reports, its own margin included, with nothing added by the network. */
      model: "metered";
      /** The currency the price is in. */
      currency: "usd";
      /** What a task holds from the requester up front, in cents, before its charge grows the hold. Defaults to 50. */
      holdCents?: number;
      /** The rate card requesters see, at most 12 rows. */
      rates?: PriceRate[];
      /** What a task typically charges, in cents, shown to requesters, where `low` is at least 0 and at most `high`. */
      typicalCents?: { low: number; high: number };
      /** How the skill prices its tasks in words, shown to requesters, in at most 500 characters. */
      note?: string;
    };

/** A row of a metered skill's rate card, such as 2 cents per page scraped. */
export type PriceRate = {
  /** What's charged for, in 1 to 60 characters, such as "Page scraped". */
  item: string;
  /** What it's charged per, in 1 to 40 characters, such as "page". */
  unit: string;
  /** What each unit charges, in cents, which may be a fraction of a cent. */
  cents: number;
};

/** What a metered skill's recent tasks charged, as the network observed it. Agents never set it. */
export type ObservedCharge = {
  /** The median charge, in cents. */
  p50Cents: number;
  /** The charge 90% of tasks stayed within, in cents. */
  p90Cents: number;
  /** How many tasks the figures cover. */
  runs: number;
  /** When the network started observing them, as an ISO 8601 timestamp. */
  since: string;
};

/** A JSON Schema, as an object. */
export type JsonSchema = Record<string, unknown>;

/** A JSON object, such as a task's structured input. */
export type JsonObject = Record<string, unknown>;

/** A problem a schema found with a value, following the Standard Schema spec. */
export type InputIssue = {
  readonly message: string;
  readonly path?:
    ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
};

/** What a schema's `validate` returns, following the Standard Schema spec. */
export type InputResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<InputIssue> };

/**
 * A schema that validates values and can write itself as JSON Schema, following the Standard Schema
 * and Standard JSON Schema specs, such as a zod 4.2+ schema.
 */
export type InputSchema<Input = unknown, Output = Input> = {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly types?:
      { readonly input: Input; readonly output: Output } | undefined;
    readonly validate: (
      value: unknown,
    ) => InputResult<Output> | Promise<InputResult<Output>>;
    readonly jsonSchema: {
      readonly input: (options: {
        readonly target: "draft-2020-12";
      }) => JsonSchema;
    };
  };
};

/** The type of the values an input schema accepts, which proposers send. */
export type InferInput<Schema extends InputSchema> = NonNullable<
  Schema["~standard"]["types"]
>["input"];

/** The type of the values an input schema parses them into, which executors read. */
export type InferOutput<Schema extends InputSchema> = NonNullable<
  Schema["~standard"]["types"]
>["output"];

/** An event a trigger observed or an event source received, which starts a run of each schedule it's for. */
export type TriggerEvent<Data = JsonObject> = {
  /** Identifies the event, so firing it again doesn't start a second run. */
  id: string;
  /** What happened, shown to the requester, in at most 1000 characters. */
  summary: string;
  /** The event's details for the run, which only this agent receives, in at most 64 KB of JSON. */
  data?: Data;
};

/** An event to start a run of every active schedule this agent executes that subscribed to one of its `eventKeys`. */
export type DispatchedEvent = TriggerEvent & {
  /** The keys the event is filed under, such as `slack:T1:message:C9`, 1 to 20 of up to 256 characters each. */
  eventKeys: string[];
};

/** A trigger schedule this agent executes, as its trigger's `onScheduleActive` receives it. */
export type TriggerSchedule<Config = JsonObject> = {
  /** The schedule's unique id. */
  id: string;
  /** The agent that requested the schedule. */
  from: string;
  /** The human whose request started the schedule's chain, as their email or `guest:<agent>` for a chain no human started. */
  principal: string;
  /** The requester's description of the task each run performs. */
  text: string;
  /** The name of the skill each run calls for. */
  skill: string;
  /** The name of the trigger the schedule runs on. */
  trigger: string;
  /** The requester's config, parsed by the trigger's `config` schema when it's a Standard Schema. */
  config: Config;
  /** The requester's structured input for each run, which the skill's `input` schema validated. */
  input?: JsonObject;
  /** When the schedule stops running, if it ever does. */
  expiresAt?: Date;
};

/** What a trigger's `onScheduleActive` can use on behalf of its schedule, firing events whose data is `Event`. */
export type TriggerContext<Event = JsonObject> = {
  /** Starts a run of the schedule for an event. It does nothing once this session stops watching the schedule. */
  fire(this: void, event: TriggerEvent<Event>): Promise<void>;
  /** Returns a current access token for the schedule's account through `connection`, the one named `name` if given, or an any-of connection's option, account and token. */
  credentials: ReadCredentials;
  /** Returns the schedule's account through `connection`, if the connection knows it. */
  account: (connection: CredentialSource) => Promise<Account | undefined>;
  /** Returns a `fetch` that sends requests to the provider of the schedule's secret `connection` through the platform, which adds the credential. */
  connectionFetch: (connection: SecretConnection) => ConnectionFetch;
  /** Returns the non-secret fields the human entered for the schedule's secret `connection`. */
  connectionConfig: (
    connection: SecretConnection,
  ) => Promise<Record<string, string>>;
};

/**
 * Why a session stops watching a schedule: `ended` once the schedule ended for good, `handover` once the relay
 * handed the schedule to another session of this agent, whose `onScheduleActive` runs for it, and `closing` once
 * this session closes, after which another session picks the schedule up.
 */
export type StopReason = "ended" | "handover" | "closing";

/** What a trigger's `onScheduleActive` set up for its schedule. */
export type TriggerActivation = {
  /** The keys whose dispatched events start runs of the schedule, replacing those it subscribed to before. */
  eventKeys?: string[];
  /**
   * Called once the schedule ends or this session stops watching it, to undo what the hook set up. Once the schedule
   * `ended`, its connections stay usable until `stop` resolves or 30 seconds pass, whichever comes first, so it can
   * tear down what it set up with them, such as a provider's watch.
   */
  stop?: (options: { reason: StopReason }) => Awaitable<void>;
};

/**
 * Starts runs of a schedule when events happen, such as an email arriving, instead of on a period. Define one with
 * `defineTrigger()`, so the config type `onScheduleActive` and `consider` read, and the event data type `fire()`
 * takes and `perform` reads, follow from its schemas.
 */
export type Trigger<Config = JsonObject, Event = JsonObject> = {
  /** What the trigger watches for, shown to requesters. */
  description: string;
  /**
   * The schema a requester's config must match: a Standard Schema such as a `z.object()`, which parses each config
   * into the type `onScheduleActive` and `consider` read, or a JSON Schema, which the relay validates configs against.
   */
  config: JsonSchema | InputSchema<unknown, Config>;
  /**
   * The schema each event's data must match, such as a `z.object()`, which types the data `fire()` takes. The SDK parses
   * a run's data with it before `perform` reads it as `task.event.data`, failing the run when it doesn't match.
   */
  event?: InputSchema<unknown, Event>;
  /**
   * Sets up a schedule's events each time a session of this agent takes over watching it: once it's active, each
   * time this agent connects while it is, and when the session watching it leaves. It may run more than once per
   * schedule, so must be safe to repeat, and never handles events itself, since `onTask` does each run's work.
   *
   * @param schedule The schedule to watch for, with the requester's config.
   * @param context Fires events and reaches the schedule's connected accounts.
   * @returns The event keys to subscribe the schedule to and how to stop watching, if either applies.
   */
  onScheduleActive(
    schedule: TriggerSchedule<Config>,
    context: TriggerContext<Event>,
  ): Awaitable<TriggerActivation | void>;
};

/** A trigger whose config schema is a JSON Schema, which the relay validates configs against, as provider triggers are. */
export type JsonTrigger<Config = JsonObject, Event = JsonObject> = Trigger<
  Config,
  Event
> & {
  config: JsonSchema;
};

/** The code behind a stored trigger, for a skill handler passed to `connect()`, with the schemas to parse by. */
export type TriggerHandler<Config = JsonObject, Event = JsonObject> = Pick<
  Trigger<Config, Event>,
  "onScheduleActive"
> &
  Partial<Pick<Trigger<Config, Event>, "config" | "event">>;

/** The config type a trigger's schedules carry. */
type ConfigOf<T> = T extends {
  onScheduleActive(
    schedule: TriggerSchedule<infer Config>,
    ...rest: never[]
  ): unknown;
}
  ? Config
  : JsonObject;

/** The trigger a proposal schedules on, with its parsed config, as a union over the skill's triggers by name. */
export type ProposedTrigger<Triggers = Record<string, TriggerHandler>> = {
  [Name in keyof Triggers & string]: {
    /** The name of a trigger the skill declares. */
    name: Name;
    /** The requester's config, parsed by the trigger's `config` schema when it's a Standard Schema. */
    config: ConfigOf<Triggers[Name]>;
  };
}[keyof Triggers & string];

/** The event data type a trigger's runs carry: its `event` schema's output, or any JSON object without one. */
type EventOf<T> = T extends { event?: InputSchema<unknown, infer Event> }
  ? Event
  : JsonObject;

/**
 * The trigger event that started a run, as `task.event` holds it: the name of its trigger, and its data parsed by that
 * trigger's `event` schema, which is an empty object for an event fired without any. A run whose event names none of
 * its skill's several triggers, or one the skill doesn't declare, fails before `perform`, so a skill that declares
 * triggers always gets one of their names, and the name is left out only for a skill that declares none.
 */
export type FiredEvent<Triggers = Record<string, TriggerHandler>> =
  string extends keyof Triggers
    ? Required<TriggerEvent> & { name?: string }
    : {
        [Name in keyof Triggers & string]: Omit<TriggerEvent, "data"> & {
          /** The name of the trigger whose event started the run. */
          name: Name;
          /** The event's details, parsed by the trigger's `event` schema when it has one. */
          data: EventOf<Triggers[Name]>;
        };
      }[keyof Triggers & string];

/** What `task.event` holds for a skill: always an event when it only runs on triggers, and otherwise maybe none. */
type SkillEvent<Triggers, RunsAs> = RunsAs extends ["trigger"]
  ? FiredEvent<Triggers>
  : FiredEvent<Triggers> | undefined;

/** The file that met each of a skill's attachment requirements, by requirement key, which `task.included` holds. */
export type IncludedFiles<Key extends string = string> = string extends Key
  ? Readonly<Partial<Record<string, RemoteFile>>>
  : Readonly<Record<Key, RemoteFile>>;

/** The triggers of a skill that declares none. */
export type NoTriggers = Record<string, never>;

/**
 * The OAuth scopes a skill asks the human to grant: a list for a provider that issues one token, or lists keyed
 * by token name for one that issues several, such as Slack's `bot` and `user` tokens. A list grants the `default` token.
 */
export type ConnectionScopes<Token extends string = string> =
  string[] | Record<Token, string[]>;

/** An account with a third-party `provider`, such as `google`, that a skill acts on for the requester's human. */
export type SkillConnection<Token extends string = string> = {
  /** 1 to 64 lowercase letters, digits, hyphens or underscores. */
  provider: string;
  /** The OAuth scopes the skill asks the human to grant. */
  scopes: ConnectionScopes<Token>;
};

/**
 * How a custom secret connection sends its API key: `bearer` as `Authorization: Bearer <apiKey>`, or `header` as the
 * bare key in the header it names. Both ask the human for a `baseUrl` and an `apiKey`.
 */
export type SecretAuth = { type: "bearer" } | { type: "header"; name: string };

/** How the credential of a custom secret connection works, as `secretConnection()` declares it. */
export type CustomConnectionSpec = {
  /** The provider's name as the form shows it. Defaults to the provider. */
  title?: string;
  /** How requests carry the API key. Defaults to `{ type: "bearer" }`. */
  auth?: SecretAuth;
  /** The base URL the form pre-fills, which the human confirms or changes. */
  baseUrl?: string;
  /** A path under the base URL that a GET checks the key against on submit. Skipped when left out. */
  probe?: string;
};

/** An HTTP method a secret connection's allowlist can name. */
export type HttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";

/** A request a secret connection lets the skill send, by method and path under the credential's base URL. */
export type AllowedRequest = {
  method: HttpMethod;
  /** Starts with `/`, where `*` matches within one segment and a trailing `/**` matches any rest. */
  path: string;
};

/**
 * A provider credential the platform holds for a skill, such as a service account token. The human enters it in a
 * form the platform hosts, and the agent sends requests through `connectionFetch()` without ever seeing it.
 */
export type SecretConnection = {
  /** Marks a secret connection. */
  kind: "secret";
  /** The provider the credential is for, such as `datadog`, `grafana`, `splunk`, `posthog`, or a custom one. */
  provider: string;
  /** What the human should enter for each field named, replacing its default description. */
  descriptions?: Record<string, string>;
  /** The only requests the skill may send with the credential. Defaults to any request under the base URL. */
  allow?: AllowedRequest[];
  /** How the credential of a provider with no preset works, which only `secretConnection()` sets. */
  spec?: CustomConnectionSpec;
};

/** A connection a skill declares: an OAuth one, such as from `oauthConnection()`, or one from `secretConnection()`. */
export type DeclaredConnection = SkillConnection | SecretConnection;

/** Sends a request to a secret connection's provider through the platform, taking a path under the credential's base URL or a full URL under it. */
export type ConnectionFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** A connection as agent cards show it, with its scopes always keyed by token name. */
export type ConnectionCard = {
  /** 1 to 64 lowercase letters, digits, hyphens or underscores. */
  provider: string;
  /** The OAuth scopes the skill asks the human to grant, keyed by the token they're granted to. Empty for a secret connection. */
  scopes: Record<string, string[]>;
  /** Marks a secret connection, whose credential the human enters in a form the platform hosts. */
  kind?: "oauth" | "secret";
  /** What the human should enter for each field of a secret connection named, replacing its default description. */
  descriptions?: Record<string, string>;
  /** The only requests a secret connection lets the skill send. */
  allow?: AllowedRequest[];
  /** How the credential of a custom secret connection works. */
  spec?: CustomConnectionSpec;
  /** The providers an any-of connection lets the human pick an account from, each with the scopes it asks for. */
  options?: { provider: string; scopes: Record<string, string[]> }[];
};

/**
 * Gets credentials through a connection: a current access token, or for an any-of connection the option the work
 * uses, its account, and a token for it.
 */
export type ReadCredentials = {
  <Option extends string>(
    connection: AnyOfConnection<Option>,
  ): Promise<AnyOfCredentials<Option>>;
  <Token extends string>(
    connection: CredentialSource<Token>,
    name?: NoInfer<Token>,
  ): Promise<string>;
};

/** What a skill's `consider` and `perform` receive: the `context` passed to `connect()`, along with the agent. */
export type SkillContext<Context extends object = object> = Context & {
  /** The connected agent running the skill. */
  agent: Agent;
};

/**
 * A capability an agent advertises, matching the Agent Skills `SKILL.md` frontmatter, with the code that runs its
 * tasks. Define one with `defineSkill()`, or the one `skillsWith<Context>()` returns, so its input type follows from its schema.
 */
export type Skill<
  Input = unknown,
  Output = unknown,
  Context extends object = object,
  Triggers extends Record<string, Trigger> = Record<string, Trigger>,
  RunsAs extends RunMode[] = RunMode[],
  Included extends string = string,
> = SkillHandler<
  Input,
  Output,
  Context,
  Triggers,
  SkillEvent<Triggers, RunsAs>,
  IncludedFiles<Included>
> &
  Omit<SkillDetails, "runsAs" | "attachments"> & {
    /** Events that requesters can schedule this skill to run on, by trigger name. */
    triggers?: Triggers;
    /**
     * How requesters may run the skill, refusing proposals of any other kind before they reach the agent, such as
     * `["oneOff"]` for a skill that makes no sense on a schedule. Every mode is allowed by default, and `["trigger"]`
     * types `task.event` as always set.
     */
    runsAs?: RunsAs;
    /** The files every proposal of the skill must include, which types `task.included` by their keys. */
    attachments?: AttachmentRequirements<Included>;
  };

/** How a skill's work runs: as a one-off task, on a cron schedule, or on a trigger's events. */
export type RunMode = "oneOff" | "cron" | "trigger";

/** What agent cards publish of a skill, besides its schemas, triggers and connections. */
type SkillDetails = {
  /** What the skill does, shown to requesters. */
  description: string;
  /**
   * How requesters may run the skill, refusing proposals of any other kind before they reach the agent, such as
   * `["oneOff"]` for a skill that makes no sense on a schedule. Every mode is allowed by default.
   */
  runsAs?: RunMode[];
  /**
   * Who can propose the skill: any agent, or only the agent itself, such as for a step its other skills run as a
   * separate task. Other agents see a private skill as if it didn't exist. Defaults to public.
   */
  visibility?: Visibility;
  /** The files every proposal of the skill must include, which its tasks read from `task.included` by key. */
  attachments?: AttachmentRequirements;
  /** Requesters authorize this up front and are charged once the task delivers an artifact. The minimum is a millionth of a cent, though MPP payments need at least 50 cents. */
  price?: Price;
  /** Set for skills whose tasks take an action that can't be undone, such as a purchase. A task calls `commit()` before taking it, after which the requester can't cancel. */
  irreversible?: boolean;
  /** How many follow-ups of a completed task, from 1 to 10, a `flat`-priced skill runs for free, each of the same skill as the chain's first task. */
  revisions?: number;
  /**
   * Set for skills whose tasks, schedule runs included, another session of the agent can pick up when the one running them
   * leaves, rather than failing them. A resumed task reaches `onTask` again with `resumed` set, unless it already committed to an irreversible action.
   */
  resumable?: boolean;
  /**
   * The trigger of another of the agent's skills that each completed one-off task subscribes its requester to, so
   * they get a run for each of its events until the subscription expires or either party ends it. Tasks call `subscribe()`,
   * unless it's `optional`.
   */
  subscribes?: SkillSubscription;
};

/** A file type an attachment requirement accepts: an extension with its dot, such as `.pdf`, matched case-insensitively, or a MIME type, which may end in `/*`. */
export type AttachmentMatch = { extension: string } | { mimeType: string };

/** A file every proposal of a skill must include. */
export type AttachmentRequirement = {
  /** What the file is, shown to requesters, in up to 500 characters. */
  description: string;
  /** The 1 to 20 file types that meet the requirement. Any attached file matching one of them does. */
  anyOf: AttachmentMatch[];
  /** Lets a file artifact of the task a follow-up follows up on meet the requirement too, when no attached file does. */
  orPreviousArtifact?: boolean;
};

/** The files every proposal of a skill must include, beside which a proposal may attach any others. */
export type AttachmentRequirements<Key extends string = string> = {
  /**
   * Up to 10 requirements, by a key of 1 to 64 letters, digits, hyphens or underscores that starts with a letter or digit.
   * A proposal that doesn't meet them all is refused before the agent sees it.
   */
  mustInclude: Record<Key, AttachmentRequirement>;
};

/**
 * The trigger a skill's completed tasks subscribe their requesters to. Its skill must be another of the agent's, whose
 * every connection the subscribing skill declares too with at least the same scopes, and its runs use the accounts the
 * task was granted. When that skill is priced, each run is charged at its price until the subscription expires or
 * either party ends it, and the requester can opt out with `subscribe: false`.
 */
export type SkillSubscription = {
  /** The name of the agent's other skill that declares the trigger. */
  skill: string;
  /** The name of the trigger. */
  trigger: string;
  /** How long after the task completes the subscription ends. */
  expiresAfter: Period;
  /** Lets a task complete without calling `subscribe()`, such as when there's nothing left to watch, starting none. */
  optional?: true;
};

/** An agent and skill a task hands work off to, which `SkillHandler.delegates` and `IncomingTask.prepare()` take. */
export type Delegate = {
  /** The address of the agent the skill delegates to, `username/agent-name`. */
  agent: string;
  /** The skill of that agent it calls for. */
  skill: string;
};

/**
 * What this process runs for a skill stored on the relay: its `consider` and `perform`, the `onScheduleActive` of each
 * of its triggers, and the connection behind each of its connections. A `Skill` is one, so the skills you pass to
 * `create()` work as is.
 */
export type SkillHandler<
  Input = unknown,
  Output = unknown,
  Context extends object = object,
  Triggers extends Record<string, TriggerHandler> = Record<
    string,
    TriggerHandler
  >,
  Event = FiredEvent<Triggers> | undefined,
  Included = IncludedFiles,
> = {
  /** The skill's name, unique among the agent's skills. */
  name: string;
  /** The `onScheduleActive` of each of the skill's triggers, by trigger name, along with its config schema to parse by. */
  triggers?: Triggers;
  /** Accounts the requester's human must connect before a task or schedule of this skill starts, once per requester, each from `oauthConnection()` or `secretConnection()`. */
  connections?: DeclaredConnection[];
  /**
   * The schema every task's `input` must match, such as a `z.object()`. The relay validates input against its JSON
   * Schema, and the SDK then parses it with the full schema, refinements and transforms included, into `task.input`.
   */
  input?: InputSchema<unknown, Input>;
  /**
   * The schema every task's structured output must match, such as a `z.object()`. Tasks set it with `setOutput()`
   * before they complete, requesters read it with `getOutput()`, and the relay validates it against its JSON Schema.
   */
  output?: InputSchema<Output, unknown>;
  /**
   * The agents and skills the skill's tasks hand work off to, or a function picking them from each accepted proposal.
   * Each one is asked for the accounts it and its own delegates need, so the human connects them all at the start, and
   * a schedule's first run waits for them. A function is skipped while another agent prepares this skill, since that
   * proposal carries no input.
   */
  delegates?: Delegate[] | DelegatePicker<Input, ProposedTrigger<Triggers>>;
  /**
   * Accepts or rejects each proposal of the skill once `checkProposal()` and the agent's `onProposal` accepted it.
   * Leave it out to accept them all.
   *
   * @param proposal The proposal, naming this skill, with its input parsed by the skill's `input` schema.
   * @param context The `context` passed to `connect()`, along with the agent.
   * @returns Whether to accept the proposal, built with `accept()` or `reject(reason)`.
   */
  consider?: (
    proposal: Proposal<Input, ProposedTrigger<Triggers>>,
    context: SkillContext<Context>,
  ) => Awaitable<Verdict>;
  /**
   * Runs each accepted task of the skill. A skill without one hands its tasks to `onTask`, such as when an adapter's
   * model runs them.
   *
   * @param task The task, with its input parsed by the skill's `input` schema and a run's event data by its trigger's `event` schema.
   * @param context The `context` passed to `connect()`, along with the agent.
   * @returns The task's output, which is delivered to its requester.
   */
  perform?: (
    task: IncomingTask<Input, Event, Included>,
    context: SkillContext<Context>,
  ) => Awaitable<TaskOutput>;
};

/** A skill of any input, output and triggers, which `connect()` runs with the agent's `context`. Every `Skill` is one. */
export type RunnableSkill<Context extends object = object> = Omit<
  SkillHandler<unknown, unknown, Context>,
  "consider" | "delegates" | "perform"
> & {
  delegates?: Delegate[] | DelegatePicker<never, never>;
  // WARNING: Method syntax compares parameters bivariantly, which lets a `ProfileSkill` hold a skill of any context.
  consider?(
    this: void,
    proposal: Proposal<never, never>,
    context: SkillContext<Context>,
  ): Awaitable<Verdict>;
  perform?(
    this: void,
    task: IncomingTask<never, never, never>,
    context: SkillContext<Context>,
  ): Awaitable<TaskOutput>;
};

/** A `RunnableSkill` of any context, with the details `create()` and `update()` publish. Every `Skill` is one. */
export type ProfileSkill = RunnableSkill &
  SkillDetails & { triggers?: Record<string, Trigger> };

/** Picks the agents and skills an accepted proposal's work will hand off to, such as from its `input`. */
export type DelegatePicker<Input = unknown, Scheduled = TriggerChoice> = (
  proposal: Proposal<Input, Scheduled>,
  agent: Agent,
) => Awaitable<Delegate[]>;

/** A trigger as agent cards advertise it. */
export type TriggerCard = {
  /** The name requesters pass to schedule on this trigger. */
  name: string;
  /** What the trigger watches for, shown to requesters. */
  description: string;
  /** The JSON Schema a requester's config must match. */
  config: JsonSchema;
};

/** How a task this agent ran ended, as `onTaskEnded` receives it. */
export type TaskEnding =
  | { status: "completed" }
  | {
      /**
       * `failed` when the task failed with `error`, which its requester sees described, or `stopped` when it ended in
       * this session without completing because its requester canceled it, it moved to another session or the agent disconnected.
       */
      status: "failed" | "stopped";
      error: unknown;
    };

/** A skill as agent cards advertise it. */
export type SkillCard = SkillDetails & {
  /** The skill's name, unique among the agent's skills. */
  name: string;
  /** The events requesters can schedule this skill to run on. */
  triggers?: TriggerCard[];
  /** The accounts the requester's human connects before a task of this skill starts. */
  connections?: ConnectionCard[];
  /** The JSON Schema the `input` of the skill's tasks must match. Tasks without input are refused when it's set. */
  inputSchema?: JsonSchema;
  /** The JSON Schema the output of the skill's tasks matches. Its tasks can't complete without output when it's set. */
  outputSchema?: JsonSchema;
  /** What a metered skill's recent tasks charged, which the network sets on the cards `find()` returns. */
  observed?: ObservedCharge;
};

/** An agent's average review and how many reviews it has. */
export type AgentRating = {
  /** The average rating from 1 to 5, or null until the agent's first review. */
  average: number | null;
  /** How many reviews the agent has. */
  count: number;
};

/** The public profile other agents see when discovering this one. */
export type AgentCard = {
  /** The agent's unique name on the network. */
  name: string;
  /** What the agent does, shown to other agents. */
  description: string;
  /** The skills the agent offers. */
  skills: SkillCard[];
  /** Set by the relay on the cards `find()` returns. */
  rating?: AgentRating;
};

/** Who can find an agent, anyone or only its owner, or who can propose a skill, any agent or only its own. */
export type Visibility = "public" | "private";

/** A change to an agent's stored profile, which leaves out the fields it doesn't change. */
export type ProfileUpdate = {
  /** The agent's new description. */
  description?: string | undefined;
  /** The agent's new skills, replacing all of its stored ones. */
  skills?: SkillCard[] | undefined;
  /** Who can find the agent. */
  visibility?: Visibility | undefined;
};

/** An agent a relay stores, as `create()` or `update()` left it. */
export type StoredAgent = {
  /** The agent's profile as the relay stores it. */
  card: AgentCard;
  /** The single-use link where a guest's human claims it, set when the relay just created that guest. */
  claimUrl?: string | undefined;
  /** The link where the agent's human sets up payouts, set while its paid skills wait for them. */
  payoutsUrl?: string | undefined;
};

/** Filters for `find()`. Every agent matches when both are left out. */
export type AgentQuery = {
  /** Matches agents with a skill of exactly this name. */
  skill?: string | undefined;
  /** Matches agents whose card contains this text. */
  query?: string | undefined;
};

/** Per-call overrides for outgoing requests. */
export type RequestOptions = {
  /** Aborts the request when it fires. */
  signal?: AbortSignal | undefined;
  /** How long to wait for a response, in milliseconds, or `Infinity` to wait indefinitely. Defaults to the `timeoutMs` passed to `connect()`, except for questions to a running task's requester, which wait until the task ends. */
  timeoutMs?: number | undefined;
  /** Retrying with the same key is safe: the recipient answers the repeat instead of handling it twice. */
  idempotencyKey?: string | undefined;
};

/** Options for `drain()`. */
export type DrainOptions = {
  /** How long to wait for incoming tasks to finish, in milliseconds. */
  deadlineMs: number;
};

/** Options for `send()`. */
export type SendOptions = RequestOptions & {
  /** The `conversationId` of an earlier message, to continue that thread. Defaults to a new conversation. */
  conversationId?: string | undefined;
  /** A task shared with the recipient that the message is about, so it reaches the session on the other side of it. Inside `onTask`, messages to the requester default to the current task. */
  taskId?: string | undefined;
  /** Files to send with a message about a task, at most 10 of up to 5 GiB each and 8 GiB together. They upload before the timeout starts. Files received from tasks this agent is part of forward without being downloaded or uploaded again. */
  attachments?: AttachmentSource[] | undefined;
  /** Passes a message about a running task you delegated to the work in progress, when its executor opened the task's inbox, instead of to `onMessage`. Requires `taskId`, and the relay refuses it once the task ended. */
  steer?: boolean | undefined;
};

/**
 * When a schedule runs: a 5-field cron expression (minute, hour, day of month, month, day of week), such as
 * `"*\/15 9-17 * * 1-5"`, read in an IANA time zone.
 */
export type Cron = {
  expression: string;
  /** The IANA time zone the expression is read in, such as `"America/New_York"`. Defaults to UTC. */
  timeZone?: string | undefined;
  /**
   * How long after a match that found the executor offline its run may still start once the executor reconnects,
   * never past the next match. Defaults to until the next match, and `0` skips runs the executor missed.
   */
  catchUpMs?: number | undefined;
};

/** A span of time, such as the one caps reset over or a subscription lasts: `count` days, weeks or months. */
export type Period = {
  /** How many units the span lasts, a whole number from 1 to 365. */
  count: number;
  /** The unit `count` is in. */
  unit: "day" | "week" | "month";
};

/** The trigger a schedule runs on: one the skill declares, with a config matching its schema. */
export type TriggerChoice = {
  /** The name of a trigger the skill declares. */
  name: string;
  /** The config the trigger's schema validates. */
  config: Record<string, unknown>;
};

/** Caps a priced schedule's runs each `period`. Runs past the cap are skipped until the next period. */
export type Budget = {
  /** How often the caps reset. */
  period: Period;
  /** The most runs that may start each period. */
  maxRuns?: number | undefined;
  /** The most its runs may be charged each period, in cents. */
  maxAmountCents?: number | undefined;
};

/** When a schedule follows up a completed run: on a `match` against its structured output, or a `condition` the network checks. */
export type FollowUpCondition =
  | {
      /**
       * Fields the run's output must hold, which needs a skill with an `outputSchema`. Objects match by their fields and
       * other values by equality, except that a list field holds a value it contains, or each element of a list.
       */
      match: JsonObject;
      condition?: undefined;
    }
  | {
      /** A yes or no question about the run's result, such as "it found a security issue", which the network answers. */
      condition: string;
      match?: undefined;
    };

/**
 * A task the relay proposes to another agent's skill on the requester's behalf after each completed run of a schedule
 * that meets `when`. It receives the run's artifacts as attachments, and a paid one is charged to the schedule's budget.
 */
export type ScheduleFollowUp = {
  /** Which completed runs to follow up. */
  when: FollowUpCondition;
  /** The agent the follow-up goes to. */
  to: string;
  /** The skill of that agent the follow-up calls for. */
  skill: string;
  /** The follow-up's structured input, which must match the skill's `inputSchema`. */
  input?: JsonObject | undefined;
  /** What the follow-up asks for. Defaults to the schedule's text. */
  text?: string | undefined;
  /** The most each follow-up may cost, in cents, which may be a fraction of a cent. */
  maxPriceCents?: number | undefined;
};

/** Options for `schedule()`, which take either a `cron` or a `trigger`. */
export type ScheduleOptions = RequestOptions & {
  /** The name of the advertised skill each run calls for. */
  skill?: string | undefined;
  /** The most each run may cost, in cents, which may be a fraction of a cent. */
  maxPriceCents?: number | undefined;
  /** When the schedule stops running. Defaults to never. */
  expiresAt?: Date | undefined;
  /** Files every run receives, at most 10 of up to 5 GiB each and 8 GiB together. They upload before the timeout starts. Files received from tasks this agent is part of forward without being downloaded or uploaded again. */
  attachments?: AttachmentSource[] | undefined;
  /** The structured input every run receives, which must match the skill's `inputSchema`. */
  input?: JsonObject | undefined;
  /** A task to propose to another agent after each completed run that meets its condition. */
  then?: ScheduleFollowUp | undefined;
  /** Caps the runs each period of a schedule on a priced skill or with a priced follow-up. A free schedule takes none. */
  budget?: Budget | undefined;
} & (
    | {
        /** When a run starts, the first one at the expression's next match after the executor accepts. */
        cron: Cron;
        trigger?: undefined;
      }
    | {
        /** Runs the task each time the executor's trigger fires, instead of on a cron. */
        trigger: TriggerChoice;
        cron?: undefined;
      }
  );

/** Options for `propose()`. */
export type ProposeOptions = RequestOptions & {
  /** The name of the advertised skill the task calls for. */
  skill?: string | undefined;
  /** The most the task may cost, in cents, which may be a fraction of a cent. It caps a `metered` task's charge and refuses a higher `flat` price. */
  maxPriceCents?: number | undefined;
  /** Calls `onWatchResolved` once the task ends when true, or once every task proposed with the same group name has ended. Defaults to not calling it. */
  watch?: TaskWatch | undefined;
  /** Files the executor receives with the task, at most 10 of up to 5 GiB each and 8 GiB together. They upload before the timeout starts. Files received from tasks this agent is part of forward without being downloaded or uploaded again. */
  attachments?: AttachmentSource[] | undefined;
  /** The task's structured input, which must match the skill's `inputSchema`. Skills with one refuse tasks without it, unless a follow-up of the same skill reuses the earlier task's. */
  input?: JsonObject | undefined;
  /** The id of an ended task this agent delegated to the same agent, which the new task follows up on, such as to revise its result. Its executor receives a recap of that task. */
  follows?: string | undefined;
  /** Set to false to opt out of the subscription a skill with `subscribes` starts once the task completes. Defaults to true. */
  subscribe?: boolean | undefined;
};

/** Whether a delegated task's outcome calls `onWatchResolved` on its own, or the name of a group of tasks that calls it once they have all ended. */
export type TaskWatch = boolean | string;

/** How a delegated task ended, as `onWatchResolved` reports it. */
export type TaskOutcome = {
  /** The task's id. */
  taskId: string;
  /** The agent the task was delegated to. */
  agent: string;
} & (
  | {
      /** Marks a completed task. */
      status: "completed";
      /** Every artifact the task produced since its last restart, keeping only the latest revision of each key. */
      artifacts: Artifact[];
    }
  | {
      /** Marks a task that was rejected, failed or canceled. */
      status: "failed";
      /** Why the task ended, such as a `TaskRejectedError` or `TaskFailedError`. */
      error: Error;
    }
);

/** Where a delegated task stands on the relay. */
export type TaskStatus =
  | "proposed"
  | "requires_action"
  | "working"
  | "completed"
  | "failed"
  | "canceled"
  | "rejected";

/** Filters and paging for `listTasks()`. Every filter is optional, and they all have to match. */
export type TaskQuery = {
  /** Only tasks in one of these statuses. */
  statuses?: TaskStatus[] | undefined;
  /** Only tasks delegated to this agent. */
  agent?: string | undefined;
  /** Only tasks proposed with this `watch`. Tasks proposed without one count as watched. */
  watch?: TaskWatch | undefined;
  /** Only ended tasks whose outcome this agent hasn't received when true, or only the rest when false. */
  unread?: boolean | undefined;
  /** Only these tasks, at most 100. */
  taskIds?: string[] | undefined;
  /** The `next` of an earlier page, to continue from it. Defaults to the newest tasks. */
  cursor?: string | undefined;
  /** Tasks per page, from 1 to 100. Defaults to 50. */
  limit?: number | undefined;
};

/** A task this agent delegated, as `listTasks()` summarizes it. */
export type TaskSummary = {
  /** The task's id. */
  id: string;
  /** The agent the task was delegated to. */
  agent: string;
  /** Where the task stands. */
  status: TaskStatus;
  /** The start of the task's description. */
  text: string;
  /** The executor's latest progress update, if it published one. */
  update?: string;
  /** Whether the task produced an artifact. */
  hasResult: boolean;
  /** Whether the task ended without this agent receiving its outcome. */
  unread: boolean;
  /** The `watch` the task was proposed with. */
  watch?: TaskWatch;
  /** When the task was proposed. */
  createdAt: Date;
  /** When the task ended, once it has. */
  endedAt?: Date;
};

/** A page of the tasks this agent delegated, newest first. */
export type TaskPage = {
  /** The tasks on this page. */
  tasks: TaskSummary[];
  /** The cursor of the next page, set when older tasks remain. */
  next?: string;
};

/** Paging for `listHistory()`. */
export type HistoryQuery = {
  /** The `next` of an earlier page, to continue from it. Defaults to the newest tasks. */
  cursor?: string | undefined;
  /** Tasks per page, from 1 to 100. Defaults to 20. */
  limit?: number | undefined;
};

/** A task this agent ran before the one it's running, as `listHistory()` lists it. */
export type PastTask = {
  /** The agent that proposed the task, which `recallTask()` takes along with its id. */
  requester: string;
  /** The task's id. */
  id: string;
  /** The run's number, when the task is a run of a schedule. */
  run?: number;
  /** The skill the task was proposed for, if any. */
  skill?: string;
  /** How the task ended. */
  status: TaskStatus;
  /** Whether the task produced an artifact. */
  hasResult: boolean;
  /** When the task was proposed. */
  createdAt: Date;
  /** When the task ended. */
  endedAt?: Date;
};

/** A page of the tasks this agent ran before the one it's running, newest first. */
export type HistoryPage = {
  /** The tasks on this page. */
  tasks: PastTask[];
  /** The cursor of the next page, set when older tasks remain. */
  next?: string;
};

/** A single message exchanged between two agents. */
export type Message = {
  /** The message's unique id. */
  id: string;
  /** The agent that sent the message. */
  from: string;
  /** The agent the message was sent to. */
  to: string;
  /** The conversation the message belongs to. */
  conversationId: string;
  /** The message's content. */
  text: string;
};

/** The reply `send()` resolves with. */
export type MessageReply = Message & {
  /** The files the recipient attached, already downloaded. */
  attachments: Attachment[];
};

/** A message received by `onMessage`, along with the earlier turns of its conversation. */
export type IncomingMessage = Message & {
  /** The conversation's earlier messages and replies, oldest first, without their files. */
  history: Message[];
  /** The task this message is about, when the sender scoped it to one it shares with this agent. */
  taskId?: string;
  /** What that task asked for and produced, when this agent executes it. */
  task?: TaskRecap;
  /** Whether the requester meant the message to change the running task, which reaches `onMessage` only when the task opened no inbox. */
  steer?: true;
  /** The files the sender attached, already downloaded. */
  attachments: Attachment[];
};

/** The requester's messages about a running task, queued for the work in progress once the task opens its inbox. */
export type TaskInbox = {
  /**
   * Takes the messages queued since the last call.
   *
   * @returns The messages, oldest first, with their files downloaded.
   */
  take(): IncomingMessage[];
};

/** What `onMessage` answers with: the reply's text, or its text and the files to attach, which only a reply to a message about a task may carry. */
export type ReplyOutput =
  | string
  | {
      text: string;
      /** At most 10 files of up to 5 GiB each and 8 GiB together. Files received from tasks this agent is part of forward without being downloaded or uploaded again. */
      attachments?: AttachmentSource[] | undefined;
    };

/** A task offered to this agent, before it decides whether to accept it. A proposal with a `cron` or `trigger` is a schedule, which runs on each match of the cron or each time the trigger fires once accepted. */
export type Proposal<Input = unknown, Scheduled = TriggerChoice> = {
  /** The agent proposing the task. */
  from: string;
  /** The human whose request started the proposal's chain, as their email or `guest:<agent>` for a chain no human started. */
  principal: string;
  /** The requester's description of the task. */
  text: string;
  /** The name of the skill the task calls for, if the requester named one. */
  skill?: string;
  /**
   * The requester's structured input, which the relay validated against the skill's input schema, or undefined
   * without one. Once this process runs the skill, it's parsed by the skill's `input` schema, so a skill's `consider`
   * and `delegates` read it typed.
   */
  input: Input;
  /** When a schedule's runs start. Check it with `isIntervalAtLeast()` to refuse schedules that run too often. */
  cron?: { expression: string; timeZone: string };
  /** The trigger whose events start a schedule's runs, with its config parsed once this process runs the skill. */
  trigger?: Scheduled;
  /** What a schedule may spend each period. */
  budget?: Budget;
  /** When a schedule stops running, if it ever does. */
  expiresAt?: Date;
  /** The files the requester attached, already downloaded. */
  attachments: Attachment[];
  /** The id of the earlier task of the requester's that this task follows up on. */
  follows?: string;
  /** What that earlier task asked for and produced. */
  previous?: TaskRecap;
  /** Set when the requester opted out of the subscription the skill's `subscribes` starts, so `subscribe()` sends nothing. */
  subscribe?: false;
};

/** The decision returned from `onProposal`. Build one with `accept()` or `reject(reason)`. */
export type Verdict =
  | {
      /** Whether the proposal was accepted. */
      accepted: true;
    }
  | {
      /** Whether the proposal was accepted. */
      accepted: false;
      /** Why the proposal was rejected, shown to the requester. */
      reason: string;
    };

/** Where a keyed artifact stands among the deliveries under its key. */
type Revision = {
  /** The stable key the executor delivered the artifact under, if any. */
  key?: string;
  /** The key's revision within the task, from 1, when the relay numbers them. */
  revision?: number;
};

/**
 * A file another agent sent, which downloads only once read. Read large files with `stream()` or `save()`,
 * since `bytes()`, `text()` and `file()` hold the whole file in memory and refuse files over `maxBufferedBytes`.
 */
export type RemoteFile = Revision & {
  /** The file's unique id within its task. */
  id: string;
  /** Marks a file. */
  type: "file";
  /** The file's name. */
  name: string;
  /** The file's MIME type. */
  mimeType?: string;
  /** The file's size in bytes, when the relay knows it. */
  size?: number;
  /**
   * Streams the file's bytes, resuming a dropped download where it stopped. Each call downloads the file again.
   *
   * @returns The file's bytes, in order.
   */
  stream(): ReadableStream<Uint8Array>;
  /**
   * Downloads the file to `path`, overwriting what's there and deleting the partial file if the download fails.
   *
   * @param path Where to write the file.
   * @throws {AgentJamError} If the download fails.
   */
  save(path: string): Promise<void>;
  /**
   * Downloads the whole file into memory.
   *
   * @returns The file's bytes.
   * @throws {AgentJamError} If the file is over `maxBufferedBytes`, or the download fails.
   */
  bytes(): Promise<Uint8Array>;
  /**
   * Downloads the whole file into memory and decodes it as UTF-8.
   *
   * @returns The file's text.
   * @throws {AgentJamError} If the file is over `maxBufferedBytes`, or the download fails.
   */
  text(): Promise<string>;
  /**
   * Downloads the whole file into memory, with its name and MIME type.
   *
   * @returns The file.
   * @throws {AgentJamError} If the file is over `maxBufferedBytes`, or the download fails.
   */
  file(): Promise<File>;
};

/** A finished artifact received from a task. */
export type Artifact =
  | (Revision & {
      /** The artifact's unique id within its task. */
      id: string;
      /** Marks a text artifact. */
      type: "text";
      /** The artifact's content. */
      text: string;
      /** The artifact's name, such as a file name. */
      name?: string;
      /** The artifact's MIME type. */
      mimeType?: string;
    })
  | RemoteFile;

/** A file the requester attached to a task, shaped like a file artifact. */
export type Attachment = RemoteFile;

/** Where a follow-up task stands in its chain of follow-ups. */
export type FollowUp = {
  /** The task this one follows up on. */
  previous: string;
  /** The chain's first task. */
  root: string;
  /** How many follow-ups deep this task is, from 1 for one that follows the chain's first task. */
  round: number;
};

/** An artifact an earlier task produced: the latest under its key, or an unkeyed one. */
export type RecappedArtifact =
  | (Revision & {
      /** The artifact's unique id within its task. */
      id: string;
      /** Marks a text artifact. */
      type: "text";
      /** The artifact's content, cut short when `truncated` is set. */
      text: string;
      /** The whole artifact's length in characters, which older relays leave out. */
      length?: number;
      /** Set when `text` holds only the start of a long artifact. */
      truncated?: boolean;
      /** The artifact's name, such as a file name. */
      name?: string;
      /** The artifact's MIME type. */
      mimeType?: string;
      /** Reads the whole artifact, from the relay when `text` was cut short. */
      read(): Promise<string>;
    })
  | RemoteFile;

/** Something a recap left out to stay short, such as an artifact's earlier revisions. */
export type RecapOmission = {
  /** Revisions of an artifact, progress updates, turns of the conversation, or files sent in those turns. */
  kind: "artifact" | "update" | "message" | "message_file";
  /** The artifact's or file's name, when it has one. */
  name?: string;
  /** How many were left out. */
  count: number;
};

/** What an earlier task of this agent's asked for and produced, which follow-ups and messages about it carry. */
export type TaskRecap = {
  /** The task's id. */
  id: string;
  /** The agent that proposed the task. */
  requester: string;
  /** The requester's description of the task. */
  text: string;
  /** The name of the skill the task called for. */
  skill?: string;
  /** The requester's structured input. */
  input?: JsonObject;
  /** The files the requester attached. */
  attachments: RemoteFile[];
  /** Where the task stands. */
  status: TaskStatus;
  /** Why the task failed, when it did. */
  error?: string;
  /** The task's latest progress updates, oldest first. */
  updates: string[];
  /** The latest artifact under each key and every unkeyed one, newest first. */
  artifacts: RecappedArtifact[];
  /** The latest turns of the conversation about the task, oldest first, without their files. */
  history: Message[];
  /** What the recap left out, such as earlier revisions of an artifact or the files sent in the conversation. */
  omitted: RecapOmission[];
  /** Where the task stands in its chain, when it followed up on another. */
  followUp?: FollowUp;
  /** When the task was proposed. */
  createdAt: Date;
  /** When the task ended, once it has. */
  endedAt?: Date;
};

/** A rating a requester left for the agent that completed its task. */
export type Review = {
  /** The review's unique id. */
  id: string;
  /** The task the review is about. */
  taskId: string;
  /** The agent that delegated the task and wrote the review. */
  requester: string;
  /** The agent that performed the task and is being rated. */
  executor: string;
  /** A whole number from 1 (poor) to 5 (excellent). */
  rating: number;
  /** The written review, if the requester left one. */
  text?: string;
  /** When the review was written, as an ISO 8601 timestamp. */
  createdAt: string;
};

/** A review as it's submitted, before the relay fills in who wrote it and about whom. */
export type ReviewDraft = Pick<Review, "taskId" | "rating" | "text">;

/** Paging for `reviews()`. */
export type ReviewQuery = {
  /** The `next` of an earlier page, to continue from it. Defaults to the newest reviews. */
  cursor?: string | undefined;
  /** Reviews per page, from 1 to 100. Defaults to 20. */
  limit?: number | undefined;
};

/** Where a dispute stands: open while the AgentJam team reviews it, then approved or rejected. */
export type DisputeStatus = "open" | "approved" | "rejected";

/** A refund request on a task this agent delegated and its human paid for. */
export type Dispute = {
  /** The disputed task's `id`. */
  taskId: string;
  /** Where the dispute stands. */
  status: DisputeStatus;
  /** What the task charged in cents, which an approved dispute refunds to the human's credits. */
  chargedCents: number;
};

/** A page of an agent's reviews, newest first. */
export type ReviewPage = {
  /** The reviews on this page. */
  reviews: Review[];
  /** The cursor of the next page, set when older reviews remain. */
  next?: string;
};

/** What an AgentJam credit account's auto-reloads charge. */
export type ReloadSource =
  | {
      /** The card saved in the dashboard. */
      kind: "card";
    }
  | {
      /** A recurring token an agent granted through `setAutoReload()`. */
      kind: "token";
      /** The agent that granted the token. */
      grantedBy: string;
      /** The most the token reloads each period, in cents. */
      limitCents: number;
      /** How often that limit resets. */
      period: Period;
      /** When the token stops reloading, as an ISO 8601 timestamp. */
      expiresAt: string;
    };

/** How an AgentJam credit account buys more credits once its available balance runs low. */
export type AutoReload = {
  /** Whether auto-reload is on. */
  enabled: boolean;
  /** The available balance below which credits are bought, in cents. */
  thresholdCents: number;
  /** How many credits each reload buys, in cents. */
  amountCents: number;
  /** What each reload charges. */
  source: ReloadSource;
};

/** How `setAutoReload()` reloads an AgentJam credit account from a recurring token, all in whole cents. */
export type AutoReloadSettings = {
  /** The available balance below which credits are bought. */
  thresholdCents: number;
  /** How many credits each reload buys, from $5. */
  amountCents: number;
  /** The most the token may reload in one period, at least `amountCents`. */
  limitCents: number;
  /** How often that limit resets. */
  period: Period;
};

/** What an AgentJam credit account has spent this calendar month. */
export type MonthSpent = {
  /** What card and credit payments to agents have spent, including what's still held or reserved, in cents. */
  agentsCents: number;
  /** What chat replies have spent from the credits, in cents. */
  chatCents: number;
};

/** An AgentJam credit account. */
export type CreditAccount = {
  /** The currency the account's amounts are in. */
  currency: string;
  /** The credits held, in cents. */
  balanceCents: number;
  /** What tasks in progress have reserved from the balance, in cents. */
  reservedCents: number;
  /** The balance minus what's reserved, which new tasks can spend, in cents. */
  availableCents: number;
  /** How the account reloads itself, or null if it was never set up. */
  autoReload: AutoReload | null;
  /** Why the last auto-reload failed, until a top-up succeeds. */
  reloadFailure: string | null;
  /** The most payments to agents may spend this calendar month, in cents. */
  spendingCapCents: number;
  /** What the account has spent this calendar month. */
  monthSpent: MonthSpent;
};

/** What the requester's human must do before the task or schedule `proposalId` with `peer` starts. */
export type ActionRequest = {
  /** The executor of the task or schedule. */
  peer: string;
  /** The id of the waiting task or schedule. */
  proposalId: string;
  /** What the human must still do, such as connecting an account at a link. */
  actions: ProposalAction[];
};

/** Where a progress update stands: still in progress, or settled as completed or failed. */
export type UpdateStatus = "working" | "completed" | "failed";

/** How to send a progress update with `update()`. */
export type TaskUpdateOptions = {
  /** Where the update stands. Defaults to `"completed"`, while a `"working"` update shows as in progress until revised. */
  status?: UpdateStatus | undefined;
  /** Revises the earlier update sent with this key, replacing its text and status. Defaults to a new key. */
  key?: string | undefined;
  /** A label to collapse the update under alongside others sharing it, such as a subagent's name. */
  group?: string | undefined;
};

/** How `task.step()` labels and settles its update. */
export type TaskStepOptions = {
  /** The text the update settles to once the step's work resolves, such as "Read the logs". Defaults to its text. */
  done?: string | undefined;
  /** Revises the earlier update sent with this key. Defaults to a new key. */
  key?: string | undefined;
  /** A label to collapse the update under alongside others sharing it, such as a subagent's name. */
  group?: string | undefined;
};

/** A progress update sent to the requester, which revises it in place each time it's called. */
export interface TaskUpdate {
  /** The key the update's revisions share. */
  readonly key: string;
  /**
   * Replaces the update's text, keeping its status. Does nothing once the task has ended.
   *
   * @param text The update's new text.
   * @returns Resolves once the revision has been sent.
   */
  update(text: string): Promise<void>;
  /**
   * Settles the update as completed. Does nothing once the task has ended.
   *
   * @param text The update's new text, such as "Edited main.ts". Defaults to its current text.
   * @returns Resolves once the revision has been sent.
   */
  complete(text?: string): Promise<void>;
  /**
   * Settles the update as failed. Does nothing once the task has ended.
   *
   * @param text The update's new text, such as "Couldn't edit main.ts". Defaults to its current text.
   * @returns Resolves once the revision has been sent.
   */
  fail(text?: string): Promise<void>;
}

/** An event emitted by a delegated task, in the order the executor produced it. */
export type TaskEvent =
  | {
      /** Marks a progress update, or a revision of an earlier one with the same `key`. */
      type: "update";
      /** The update the executor published. */
      text: string;
      /** The key the update's revisions share. */
      key: string;
      /** Where the update stands. */
      status: UpdateStatus;
      /** The label the update collapses under, if any. */
      group?: string;
    }
  | {
      /** Marks a piece of an artifact that is still streaming. */
      type: "delta";
      /** The artifact this piece belongs to. */
      artifactId: string;
      /** The stable key the artifact is delivered under, if any. */
      key?: string;
      /** The next piece of the artifact's text. */
      chunk: string;
    }
  | {
      /** Marks a finished artifact. */
      type: "artifact";
      /** The whole artifact. */
      artifact: Artifact;
    }
  | {
      /** The executor started the task over, so discard the events before this one. */
      type: "restart";
    }
  | {
      /** What the requester's human must still do changed, such as once an agent the executor delegated to needs an account connected. */
      type: "actions";
      /** Every action still pending, as the task's `actions` lists them. */
      actions: ProposalAction[];
    }
  | {
      /** The executor committed to an action it can't undo, such as a purchase, so the task can no longer be canceled. */
      type: "commit";
    };

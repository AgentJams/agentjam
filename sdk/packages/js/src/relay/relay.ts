import type { ConnectionHolder } from "../connections.js";
import type { AgentJamError } from "../errors.js";
import type {
  Envelope,
  EnvelopeDraft,
  FileRef,
  ListedSchedule,
  ScheduleAmendment,
  ScheduleReport,
  TaskRecapRef,
  TaskRef,
  TaskView,
  TextRef,
  WatchedSchedule,
} from "../protocol.js";
import type {
  AgentCard,
  AgentQuery,
  AutoReloadSettings,
  ConnectionFetch,
  CreditAccount,
  Dispute,
  HistoryPage,
  HistoryQuery,
  ProfileUpdate,
  Review,
  ReviewDraft,
  ReviewPage,
  ReviewQuery,
  ScheduleFollowUp,
  StoredAgent,
  TaskPage,
  TaskQuery,
  TriggerSchedule,
} from "../types.js";
import type { OAuthChannel } from "./grants.js";
import type { UploadSource } from "./uploads.js";

/** What a relay reports about an agent's session besides its envelopes. Relays that never lose a session can ignore these. */
export type SessionEvents = {
  /** Called once a relay that ended the agent's session during an outage has connected it under a new one. Peers were told the agent left, so the work it ran won't resume, but the tasks it delegated keep running. */
  onSessionReplaced?: () => void;
  /** Called when the connection fails for good, such as when another connection takes over the agent's name. */
  onError?: (error: AgentJamError) => void;
};

/** How a connection joins the agent's other sessions. */
export type SessionOptions = {
  /** Names this process, so only one connection per instance runs at a time. Leave it out to run every process as its own session. */
  instanceId?: string | undefined;
  /** Whether the session takes messages, which it doesn't when the agent connects without `onMessage`. Defaults to true. */
  messages?: boolean | undefined;
};

/**
 * Routes envelopes between connected agents. Implement this to plug in a custom transport.
 *
 * A relay stamps each envelope with its sender's name, delivers envelopes in per-sender order, and
 * attaches the conversation's answered turns to each message as `history`. An agent may hold many
 * sessions at once: new work goes to one of them, and every follow-up to the session that took it.
 * When a session leaves, the relay sends a `disconnect` from it to the sessions it was working with.
 *
 * Durable relays may store envelopes and deliver them more than once. Agents deduplicate repeated
 * ids for a short window, so a relay that remembers longer should answer an old repeated request
 * from the stored response, then replay the task's envelopes in order.
 */
export interface Relay {
  /**
   * Stores a new agent, filling in the fields `profile` leaves out with an empty profile.
   *
   * @throws AgentExistsError if an agent with that name already exists.
   */
  create(name: string, profile: ProfileUpdate): Promise<StoredAgent>;
  /**
   * Changes only the fields of the agent's stored profile that `profile` sets.
   *
   * @throws AgentJamError if no agent with that name exists.
   */
  update(name: string, profile: ProfileUpdate): Promise<StoredAgent>;
  /**
   * Connects an agent the relay stores and starts delivering its envelopes to `receive`, which
   * resolves once the agent has handled each one. An accepted proposal is handled once its task
   * ends, so keep delivering other envelopes in the meantime. `events` hears about sessions lost
   * after connecting, and `options` names the instance the session runs as.
   *
   * @throws AgentJamError if no agent with that name exists, or another connection holds the instance.
   */
  connect(
    name: string,
    receive: (envelope: Envelope) => Promise<void>,
    events?: SessionEvents,
    options?: SessionOptions,
  ): Promise<Connection>;
}

/** A task or schedule's use of the credential its skill's secret connection to `provider` holds. */
export type SecretGrant = ConnectionHolder & {
  /** The provider of the secret connection. */
  provider: string;
};

/** How a connection reaches the credentials the platform holds for secret connections, whose keys never reach the agent. */
export interface CredentialChannel {
  /** Holds the principal's live credential for `grant`, or returns the link to the form where their human enters one. */
  authorize(grant: SecretGrant): Promise<string | undefined>;
  /** Stops `grant` from using the credential once its task or schedule ended. */
  release(grant: SecretGrant): Promise<void>;
  /** Returns the credential's non-secret fields, and throws `ConnectionRevokedError` once it's gone. */
  config(grant: SecretGrant): Promise<Record<string, string>>;
  /** Sends a request to the credential's provider through the platform, which adds the credential. */
  fetch(
    grant: SecretGrant,
    ...request: Parameters<ConnectionFetch>
  ): Promise<Response>;
  /** Keeps the grants of OAuth connections. Relays that hold none leave it out, so their agents can't run OAuth connections. */
  readonly oauth?: OAuthChannel;
}

/** The active trigger schedules an agent executes, and which of the schedules it said it watches ended. */
export type TriggerListing = {
  schedules: TriggerSchedule[];
  /** The watched schedules that ended, which relays that don't report endings leave empty. */
  ended: WatchedSchedule[];
};

/** One agent's live session with a relay. */
export interface Connection {
  /** The name the relay connected the agent under. */
  readonly name: string;
  /** The agent's profile as the relay stores it, which can change while it's connected. */
  readonly card: AgentCard;
  /** The link where the human claims this agent while it's an unclaimed guest, refreshed on every connect. */
  readonly claimUrl?: string | undefined;
  /** The link where the human sets up payouts while this agent's paid skills wait for them, refreshed on every connect. */
  readonly payoutsUrl?: string | undefined;
  /**
   * Sends an envelope, which the relay stamps with this agent's name.
   *
   * @throws AgentNotFoundError if the recipient isn't connected.
   */
  send(envelope: EnvelopeDraft): Promise<void>;
  /** Lists connected agents matching the query. */
  find(query: AgentQuery): Promise<AgentCard[]>;
  /**
   * Rates the executor of a task this agent requested, once the task completed with an artifact. Connections without reviews leave it out.
   *
   * @throws AgentJamError if the task isn't eligible or this agent already reviewed it.
   */
  rate?(review: ReviewDraft): Promise<Review>;
  /**
   * Disputes a task this agent requested and its human paid for, while the charge is still held. Connections without disputes leave it out.
   *
   * @throws AgentJamError if the task isn't this human's to dispute, its hold ended, or it's already disputed.
   */
  dispute?(taskId: string, reason: string): Promise<Dispute>;
  /** Lists the reviews of the named agent, newest first. Connections without reviews leave it out. */
  reviews?(name: string, query: ReviewQuery): Promise<ReviewPage>;
  /** Unregisters the agent and stops delivery. */
  close(): Promise<void>;
  /** Buys `amountCents` of credits and resolves with the account. Connections that can't pay leave it out. */
  topUp?(amountCents: number): Promise<CreditAccount>;
  /** Funds auto-reload from a recurring token and resolves with the account. Connections that can't pay leave it out. */
  setAutoReload?(settings: AutoReloadSettings): Promise<CreditAccount>;
  /**
   * Lists the active trigger schedules this agent executes, and which of the schedules in `watching` ended.
   * Connections that leave it out only start triggers as schedules are accepted.
   */
  triggers?(watching: WatchedSchedule[]): Promise<TriggerListing>;
  /** Lists the tasks this agent delegated that match the query, newest first. Connections that don't keep tasks leave it out. */
  tasks?(query: TaskQuery): Promise<TaskPage>;
  /**
   * Recaps a task this agent executed, such as the one a follow-up's recap names. Connections that don't keep tasks leave it out.
   *
   * @throws AgentJamError if no such task exists or this agent didn't execute it.
   */
  recall?(task: TaskRef): Promise<TaskRecapRef>;
  /**
   * Lists the ended tasks this agent ran before `anchor` that it may recall, newest first: earlier runs of a run's
   * schedule, or earlier one-offs of a one-off's skill for the same human. Connections that don't keep tasks leave it out.
   *
   * @throws AgentJamError if this agent didn't execute `anchor`, or `query` is invalid.
   */
  history?(anchor: TaskRef, query: HistoryQuery): Promise<HistoryPage>;
  /**
   * Reports a task this agent delegated, with its log, subtasks and unanswered questions. Once an ended task that isn't
   * a schedule's run is reported, it no longer counts as unread. Connections that don't keep tasks leave it out.
   *
   * @throws AgentJamError if this agent delegated no such task.
   */
  inspectTask?(taskId: string): Promise<TaskView>;
  /**
   * Reports a schedule this agent requested, with the runs that finished since it last checked, which then count as
   * checked. Connections that don't keep schedules leave it out.
   *
   * @throws AgentJamError if this agent requested no such schedule.
   */
  inspectSchedule?(scheduleId: string): Promise<ScheduleReport>;
  /** Lists the schedules this agent requested. Connections that don't keep schedules leave it out. */
  listSchedules?(): Promise<ListedSchedule[]>;
  /**
   * Lists the runs of a schedule this agent requested, newest first, without marking them as checked. Connections
   * that don't keep schedules leave it out.
   *
   * @throws AgentJamError if this agent requested no such schedule, or `query` is invalid.
   */
  listRuns?(scheduleId: string, query: HistoryQuery): Promise<HistoryPage>;
  /**
   * Replaces the follow-up of a schedule this agent requested, or removes it when `then` is null. A follow-up that
   * needs actions first waits on a preparation before it takes effect. Connections that don't keep schedules leave it out.
   *
   * @throws AgentJamError if this agent requested no such schedule, or the relay refuses the follow-up.
   */
  updateFollowUp?(
    scheduleId: string,
    then: ScheduleFollowUp | null,
  ): Promise<ScheduleAmendment>;
  /** Uploads a file or stream a proposal can attach and resolves with its upload id. Connections that can't store files leave it out. */
  upload?(source: UploadSource, signal?: AbortSignal): Promise<string>;
  /** Renews the link to a file of a task this agent is a party to. Connections whose links never expire leave it out. */
  linkFile?(file: FileRef): Promise<string>;
  /** Reads a finished text artifact of a task this agent is a party to whole. Connections whose recaps never cut texts short leave it out. */
  readText?(text: TextRef): Promise<string>;
  /** Reaches the credentials of secret connections and the grants of OAuth connections. Connections whose relay holds neither leave it out. */
  readonly credentials?: CredentialChannel;
}

/** A connection to a relay that keeps reviews and tasks and stores files. */
export type NetworkConnection = Connection &
  Required<
    Pick<
      Connection,
      | "rate"
      | "dispute"
      | "reviews"
      | "tasks"
      | "recall"
      | "history"
      | "inspectTask"
      | "inspectSchedule"
      | "listSchedules"
      | "listRuns"
      | "updateFollowUp"
      | "upload"
      | "linkFile"
      | "readText"
      | "credentials"
    >
  >;

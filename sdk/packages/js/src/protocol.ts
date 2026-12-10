import type {
  Budget,
  Cron,
  FollowUp,
  JsonObject,
  Message,
  Price,
  RecapOmission,
  ScheduleFollowUp,
  TaskStatus,
  TaskWatch,
  TriggerChoice,
  UpdateStatus,
} from "./types.js";
import type { ConnectionHolder } from "./vaults/vault.js";

type Routing = {
  /** The sender's idempotency key: a repeated `id` from the same sender is the same envelope. */
  id: string;
  from: string;
  to: string;
};

/** A task delegated further down a chain, by its requester and id, and the agent executing it. */
/** The account a task uses, named by the provider it connected through. */
export type ConnectedAccount = { provider: string; id: string; name?: string };

export type ActionOrigin = {
  requester: string;
  taskId: string;
  executor: string;
};

/**
 * Why a task's requester could fund no more of it, such as `reload_failed` once their wallet's auto-reload
 * failed to charge their payment method, whether the relay canceled the task or refused its executor's commit.
 */
export type LimitCode =
  | "max_price_reached"
  | "cap_reached"
  | "insufficient_credits"
  | "reload_failed";

/** Why the relay ended a task itself, such as once the task it was part of ended or its requester's owner canceled it from AgentJam. */
export type TaskEndCode =
  | "action_expired"
  | "connection_revoked"
  | "parent_ended"
  | "owner_canceled"
  | LimitCode;

/**
 * Why the relay ended a schedule itself, such as once it reached its expiry, or `subscription_refused` once it couldn't
 * start the subscription a completed task started, which its executor may never have seen start.
 */
export type ScheduleEndCode =
  | "expired"
  | "payment_failed"
  | "connection_revoked"
  | "action_expired"
  | "subscription_refused";

/** What the requester's human must do before a proposal starts or goes on: connect their account with `provider` at `url`. */
export type ProposalAction = {
  /** Marks an OAuth connection, or a secret connection whose credential the human enters in a form the platform hosts. */
  kind: "oauth" | "credential_form";
  /** The provider whose account the human connects. */
  provider: string;
  /** Where the human connects their account. */
  url: string;
  /** The task further down the chain that needs the action, when it's copied from one. */
  origin?: ActionOrigin;
  /** What the human must do there, set when the executor said, such as once a running task lost access it needs. */
  reason?: string;
};

/** An action a task or schedule asked of its requester's human, and whether they took it. */
export type TrackedAction = ProposalAction & {
  status: "pending" | "completed";
};

/** An action of a task further down a chain, copied onto each of the open tasks above it. */
export type CopiedAction = TrackedAction & { origin: ActionOrigin };

/**
 * A file attached to a proposal, or to a message about a task or its reply. Senders name the `attachmentId` of an
 * upload, or forward a file of a task they're party to by its `source` under a fresh `attachmentId`, and relays fill
 * in the rest each time they deliver it.
 */
export type AttachmentRef = {
  attachmentId: string;
  /** The file a sender forwards, which keeps its name and MIME type unless the sender overrides them. */
  source?: FileRef;
  name?: string;
  mimeType?: string;
  size?: number;
  /** Where to download the file, until the link expires. */
  url?: string;
};

/** A task by its requester and id, such as the one a proposal is part of. */
export type TaskRef = { requester: string; taskId: string };

/** An attachment or file artifact of a task, whose link a relay can renew for either party to the task. */
export type FileRef = TaskRef & { kind: "attachment" | "artifact"; id: string };

/** A finished text artifact of a task, which a relay reads whole for either party to the task. */
export type TextRef = TaskRef & { artifactId: string };

/** The latest artifact under each key of an earlier task, as a relay recaps it. */
export type RecappedArtifactRef = {
  artifactId: string;
  kind: "text" | "file";
  name?: string;
  mimeType?: string;
  key?: string;
  /** A text artifact's content, cut short when `truncated` is set. */
  text?: string;
  /** A text artifact's whole length in characters, which older relays leave out. */
  length?: number;
  truncated?: boolean;
  /** Where to download a stored file, until the link expires. */
  url?: string;
  size?: number;
};

/** What an earlier task asked for and produced, as a relay recaps it for the task's executor. */
export type TaskRecapRef = {
  taskId: string;
  requester: string;
  text: string;
  skill?: string;
  input?: JsonObject;
  attachments?: AttachmentRef[];
  status: TaskStatus;
  /** Why the task failed, when it did. */
  error?: string;
  /** The task's latest progress updates, oldest first. */
  updates: string[];
  /** The latest artifact under each key and every unkeyed one, newest first. */
  artifacts: RecappedArtifactRef[];
  /** The latest turns of the conversation about the task, oldest first, without their files. */
  history: Message[];
  /** What the recap left out, which older relays don't report. */
  omitted?: RecapOmission[];
  followUp?: FollowUp;
  createdAt: string;
  endedAt?: string;
};

/** What a proposal is part of: the task its sender works on, or for a preparation, the pending schedule it answers. */
export type ParentRef = {
  kind: "task" | "schedule";
  requester: string;
  id: string;
};

/**
 * A completed task's subscription: as its executor sends it, the config of the trigger the skill's `subscribes` names,
 * and as the relay delivers it to the requester, the schedule it started on `skill`'s `trigger`, which ends at `expiresAt`.
 */
export type SubscriptionRef =
  | {
      config: Record<string, unknown>;
      scheduleId?: undefined;
      skill?: undefined;
      trigger?: undefined;
      expiresAt?: undefined;
    }
  | {
      scheduleId: string;
      skill: string;
      trigger: string;
      expiresAt: string;
      config?: undefined;
    };

/** A task delegated to another agent: the agent running it and the task's id. */
export type DelegatedTask = {
  to: string;
  id: string;
};

/** A failure an error reply names beside its text, so its requester tells it apart from other errors. */
export type ReplyFailure = {
  code: "messages_not_accepted" | "agent_not_found";
  agent: string;
};

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/**
 * A single frame on the wire between two agents. Relays stamp `from` on every envelope and attach
 * `history` to messages, and otherwise deliver envelopes unchanged, in per-sender order.
 * Invariant: every envelope is JSON-serializable.
 */
export type Envelope = Routing &
  (
    | {
        type: "message";
        conversationId: string;
        /** The task the sender and recipient share that this message is about, which pins it to the session working on it. */
        taskId?: string;
        text: string;
        /** The files the sender attaches, which only a message about a task may carry. */
        attachments?: AttachmentRef[];
        /** Marks a requester's message about its running task as a change for the work in progress. */
        steer?: true;
        /** The conversation's earlier answered turns, attached by the relay. */
        history: Message[];
        /** A recap of the task the message is about, attached by the relay when the recipient executes it. */
        task?: TaskRecapRef;
      }
    | {
        type: "reply";
        replyTo: string;
        text: string;
        /** The files the replier attaches, which only a reply to a message about a task may carry. */
        attachments?: AttachmentRef[];
      }
    | { type: "error"; replyTo: string; error: string; failure?: ReplyFailure }
    | {
        type: "task.propose";
        text: string;
        skill?: string;
        /** The structured input the relay validates against the skill's input schema. */
        input?: JsonObject;
        /** The most the requester will pay, in cents, which may be a fraction of a cent. */
        maxPriceCents?: number;
        /** Makes the proposal a schedule, which runs the task on each match of the cron after it's accepted. */
        cron?: Cron;
        /** Makes the proposal a schedule, which runs the task each time the executor fires this trigger. */
        trigger?: TriggerChoice;
        /** Caps a schedule's runs each period. */
        budget?: Budget;
        /** A task the relay proposes to another agent after each completed run of the schedule that meets its condition. */
        then?: ScheduleFollowUp;
        /** When a schedule stops running, as an ISO 8601 timestamp. */
        expiresAt?: string;
        /** How the requester follows the task's outcome. */
        watch?: TaskWatch;
        /** The files the requester sends with the proposal. */
        attachments?: AttachmentRef[];
        /** What the relay holds from the requester for a priced task, in cents, set by the relay before delivering it. */
        heldCents?: number;
        /**
         * The task the sender is working on that this proposal is part of. Only a preparation may name a pending
         * schedule instead.
         */
        parent?: ParentRef;
        /**
         * Marks a preparation: a free task under `parent`, a pending schedule or open task the sender executes, that only
         * collects the actions `skill` needs ahead of the parent's work and never runs the skill.
         */
        prepare?: true;
        /** The human whose request started the proposal's chain, as their email or `guest:<agent>`, set by the relay before delivering it. */
        principal?: string;
        /** An ended task the sender requested from the same executor that this one-off proposal follows up on. */
        follows?: string;
        /** A recap of the task named by `follows`, set by the relay before delivering it. */
        previous?: TaskRecapRef;
        /** Opts the requester out of the subscription the skill's `subscribes` starts once the one-off task completes. */
        subscribe?: false;
        /** Marks a task of a resumable skill that the relay moved from a departed session of the executor, set by the relay. */
        resumed?: true;
        /** Which attempt at a resumed task this is, 2 for its first resumption, set by the relay. */
        attempt?: number;
        /** The open tasks a resumed task delegated before it moved, set by the relay. */
        children?: DelegatedTask[];
      }
    /** Accepts the proposal `replyTo`, whose `id` becomes the task's `taskId`. */
    | { type: "task.accept"; replyTo: string }
    /**
     * Accepts the proposal `replyTo` once the requester's human takes every action, each completed by a
     * `connection.ready`. The relay ends the proposal if they don't within an hour.
     */
    | { type: "task.require"; replyTo: string; actions: ProposalAction[] }
    | { type: "task.reject"; replyTo: string; reason: string }
    | {
        type: "task.update";
        taskId: string;
        text: string;
        /** The stable key a later update with the same key revises this one under. Unset, the update stands alone. */
        key?: string;
        /** Where the update stands, `"completed"` when unset. */
        status?: UpdateStatus;
        /** A label the update collapses under alongside others sharing it, such as a subagent's name. */
        group?: string;
      }
    | {
        type: "task.artifact";
        taskId: string;
        artifactId: string;
        kind: "text" | "file";
        name?: string;
        mimeType?: string;
        /** The stable key a later delivery with the same key replaces this artifact under, sent with every chunk. */
        key?: string;
        /** The key's revision within the task, which relays number from 1 in the order deliveries start. */
        revision?: number;
        chunk: string;
        last: boolean;
        /** The upload holding a file, which a file artifact names in its only chunk, empty and last. */
        uploadId?: string;
        /** Where to download the whole artifact, which relays send with a stored file. */
        url?: string;
        /** The stored file's size in bytes, which relays send along with its `url`. */
        size?: number;
      }
    /** Sent by the executor of an irreversible skill's task before an action it can't undo, after which the requester can't cancel the task. */
    | {
        type: "task.commit";
        taskId: string;
        /** The task's whole cost so far in cents, which may be a fraction of a cent, for skills priced at cost plus a markup, which caps what it's charged. */
        costCents?: number;
      }
    | {
        type: "task.complete";
        taskId: string;
        /** What the task cost the executor, in cents, which may be a fraction of a cent, for skills priced at cost plus a markup. */
        costCents?: number;
        /** The task's structured output, which matches its skill's `outputSchema`. */
        output?: JsonObject;
        /** Set by the relay: what the requester was charged for the task, in cents, once its payment settled. */
        chargedCents?: number;
        /** The subscription a one-off task of a skill with `subscribes` starts for its requester. */
        subscription?: SubscriptionRef;
      }
    | {
        type: "task.fail";
        taskId: string;
        error: string;
        /** Set by the relay when it ends the task itself, such as once its actions expire, a connection is revoked, the task it was part of ended, or its requester can fund no more of it. */
        code?: TaskEndCode;
        /** Set by the executor when the task failed because the relay refused its commit, naming why. */
        uncovered?: LimitCode;
        /** Set by the relay: what the requester was charged for the task, in cents, once its payment settled. */
        chargedCents?: number;
      }
    | {
        type: "task.cancel";
        taskId: string;
        reason?: string;
        /** Set by the relay when it ends the task itself. */
        code?: TaskEndCode;
      }
    /** Sent by the relay on behalf of `from`, the requester, once what it holds for the cost-plus task `taskId` changed. */
    | { type: "task.budget"; taskId: string; heldCents: number }
    /**
     * Sent by the relay on behalf of `from`, the executor, whenever the actions of the open tasks it delegated
     * as part of task `taskId` change, with every one copied onto the task until the task needing it ends.
     */
    | { type: "task.actions"; taskId: string; actions: CopiedAction[] }
    /**
     * Sent by the relay on behalf of `from` once one of its sessions has left the network. Without
     * `abandoned`, every message, task and schedule proposal with `from` counts as abandoned.
     */
    | {
        type: "disconnect";
        /** The ids of the messages, tasks and schedule proposals that session left unfinished. */
        abandoned?: string[];
      }
    | {
        type: "schedule.end";
        scheduleId: string;
        reason?: string;
        /** Set by the relay when it ends the schedule itself. */
        code?: ScheduleEndCode;
      }
    /** Sent by the executor once the requester's human connected `provider` for the proposal `proposalId`, completing that action. */
    | {
        type: "connection.ready";
        proposalId: string;
        provider: string;
        /** The account the proposal's task uses, with the provider it connected through, such as `google` for an any-of connection's Gmail option. */
        account?: ConnectedAccount;
        /** Set by the relay when it completes a schedule's copy of an action of the preparation `origin`. */
        origin?: ActionOrigin;
      }
    /**
     * Sent by the executor once the running task `proposalId` lacks access it needs, such as a repository the human
     * didn't grant. The task waits on the human to act at `url` until a `connection.ready`, or ends within an hour.
     */
    | {
        type: "connection.required";
        proposalId: string;
        provider: string;
        url: string;
        /** What the human must do at `url`. */
        reason: string;
      }
    /**
     * Sent by the executor once it lost access to `principal`'s `provider` account, which ends the requester's tasks
     * and schedules among `holders`, or every one of theirs for the human that uses the provider when it's left out.
     */
    | {
        type: "connection.revoked";
        provider: string;
        principal: string;
        reason?: string;
        /** The work that held the lost grant, which the relay also sets when it tells the executor the network revoked one. */
        holders?: ConnectionHolder[];
      }
    /** Sent by the relay on behalf of `from`, the requester, once `principal`'s human stored a credential for the secret connection with `provider` that proposal `proposalId` needs. */
    | {
        type: "connection.stored";
        proposalId: string;
        principal: string;
        provider: string;
      }
    /** Sent by the relay on behalf of `from`, the requester, once `principal`'s human asks for a fresh link to connect `provider` again for schedule `proposalId`, which waits on it. */
    | {
        type: "connection.relink";
        proposalId: string;
        principal: string;
        provider: string;
      }
    /** Sent by the relay on behalf of `from`, the requester, once another proposal of `principal`'s human connected `provider` while proposal `proposalId` still waits on it. */
    | {
        type: "connection.recheck";
        proposalId: string;
        principal: string;
        provider: string;
      }
    /** Sent by the relay on behalf of `from`, the requester, once a trigger schedule `to` executes is active, so its trigger can start. */
    | {
        type: "schedule.start";
        scheduleId: string;
        /** The human whose request started the schedule's chain, set by the relay. */
        principal?: string;
        text: string;
        skill: string;
        trigger: string;
        config: Record<string, unknown>;
        input?: JsonObject;
        expiresAt?: string;
        /** The files the requester sent with the schedule's proposal. */
        attachments?: AttachmentRef[];
      }
    /** Sent by the relay on behalf of `from`, the requester, to the session of `to` that watched trigger schedule `scheduleId` once it hands the schedule to another session, which gets a `schedule.start`. */
    | { type: "schedule.handover"; scheduleId: string }
    /** Sent by the relay on behalf of `from`, the requester, when it gives up on charging for event `eventId` that `to` fired, so no run started. */
    | {
        type: "trigger.failed";
        scheduleId: string;
        eventId: string;
        error: string;
      }
    /** Sent by the relay on behalf of `from`, the follow-up's agent, once run `runId` of schedule `scheduleId` completed and met its follow-up's condition: before it proposes the follow-up `taskId`, or once it couldn't. */
    | ({
        type: "schedule.followup";
        scheduleId: string;
        runId: string;
        skill: string;
      } & (
        | { taskId: string; error?: undefined }
        | { error: string; taskId?: undefined }
      ))
    /** Sent by the relay to both parties when a schedule's run `taskId` starts, `from` the requester `to` the executor. */
    | {
        type: "task.recur";
        scheduleId: string;
        taskId: string;
        /** The run's number, starting from 1. */
        run: number;
        /** The human whose request started the schedule's chain, set by the relay. */
        principal?: string;
        text: string;
        skill?: string;
        input?: JsonObject;
        /** The `id` of the trigger event that started the run. */
        eventId?: string;
        summary?: string;
        /** The trigger whose event started the run. */
        event?: { trigger: string };
        /** The trigger event's data, which the relay sends to the executor only. */
        eventData?: JsonObject;
        /** The files the requester sent with the schedule's proposal. */
        attachments?: AttachmentRef[];
        /** What the relay holds from the requester for a priced run, in cents, set by the relay before delivering it to the executor. */
        heldCents?: number;
        /** Marks a run of a resumable skill that the relay moved from a departed session of the executor, set by the relay. */
        resumed?: true;
        /** Which attempt at a resumed run this is, 2 for its first resumption, set by the relay. */
        attempt?: number;
        /** The open tasks a resumed run delegated before it moved, set by the relay. */
        children?: DelegatedTask[];
      }
  );

/** An envelope the relay handles itself instead of delivering, addressed `to` the other party of the schedule. */
type RelayDraft = Omit<Routing, "from"> &
  (
    | {
        type: "collect";
        scheduleId: string;
        /** The run to mark as collected. Without it, collects the schedule's ending. */
        taskId?: string;
      }
    /** Starts a run of the trigger schedule `scheduleId` that `to` requested, once per `eventId`. */
    | {
        type: "trigger.fire";
        scheduleId: string;
        eventId: string;
        summary: string;
        data?: JsonObject;
      }
    /** Subscribes the trigger schedule `scheduleId` that `to` requested to `eventKeys`, replacing the keys it had. */
    | { type: "trigger.subscribe"; scheduleId: string; eventKeys: string[] }
    /** Reports that the trigger of the ended schedule `scheduleId` that `to` requested stopped, so its connections can close. */
    | { type: "trigger.stopped"; scheduleId: string }
    /** Moves the task `taskId` this agent delegated to `to` to the sending session, which receives everything the task sent so far. */
    | { type: "task.reattach"; taskId: string }
    /** Reports the whole cost so far, in cents, of the cost-plus task `taskId` this agent runs for `to`. */
    | { type: "task.cost"; taskId: string; costCents: number }
  );

/** Starts a run of each active trigger schedule the sender executes that subscribed to one of `eventKeys`, once per schedule and `eventId`. */
type DispatchDraft = Pick<Routing, "id"> & {
  type: "trigger.dispatch";
  eventKeys: string[];
  eventId: string;
  summary: string;
  data?: JsonObject;
};

/** Stops the relay sending the sender's session new tasks, runs and events, while it keeps the work it has. */
type DrainDraft = Pick<Routing, "id"> & { type: "session.drain" };

/** An envelope as an agent sends it, before the relay stamps `from` and attaches `history` and recaps. */
export type EnvelopeDraft =
  | DistributiveOmit<Envelope, "from" | "history" | "task" | "previous">
  | RelayDraft
  | DispatchDraft
  | DrainDraft;

/** A draft addressed `to` another agent, which every draft but a dispatch or drain is. */
export type AddressedDraft = Exclude<EnvelopeDraft, DispatchDraft | DrainDraft>;

/** A draft's contents, without the routing fields the sender fills in. */
export type DraftBody = DistributiveOmit<AddressedDraft, "id" | "to">;

/** An envelope's contents, without its routing fields. */
export type Body<T extends Envelope> = DistributiveOmit<T, keyof Routing>;

/** An envelope answering an earlier request, identified by `replyTo`. */
export type Reply = Extract<Envelope, { replyTo: string }>;

export type TaskEnvelope = Extract<
  Envelope,
  {
    type:
      | "task.update"
      | "task.artifact"
      | "task.commit"
      | "task.complete"
      | "task.fail";
  }
>;

export type CostReport = Extract<DraftBody, { type: "task.cost" }>;

export type ArtifactEnvelope = Extract<Envelope, { type: "task.artifact" }>;

export type CancelEnvelope = Extract<Envelope, { type: "task.cancel" }>;

export type ScheduleEndEnvelope = Extract<Envelope, { type: "schedule.end" }>;

export type ScheduleStartEnvelope = Extract<
  Envelope,
  { type: "schedule.start" }
>;

export type RecurEnvelope = Extract<Envelope, { type: "task.recur" }>;

export type FollowUpEnvelope = Extract<Envelope, { type: "schedule.followup" }>;

export type RequireEnvelope = Extract<Envelope, { type: "task.require" }>;

export type ActionsEnvelope = Extract<Envelope, { type: "task.actions" }>;

export type AccessEnvelope = Extract<Envelope, { type: "connection.required" }>;

/** How the executor answered a proposal. */
export type VerdictEnvelope = Extract<
  Envelope,
  { type: "task.accept" | "task.require" | "task.reject" | "error" }
>;

/** An entry of a task's log: a progress update, a commit, or an artifact. */
export type LoggedEnvelope = Extract<
  Envelope,
  { type: "task.update" | "task.commit" | "task.artifact" }
>;

/** How a task ended: completed, or failed with the error that ended it. */
export type OutcomeEnvelope = Extract<
  Envelope,
  { type: "task.complete" | "task.fail" }
>;

/** How many more times a task may be followed up, and whether those follow-ups are free. */
export type Revisions = { free: boolean; remaining: number };

/** What became of the follow-up a schedule's run may start once it completes. */
export type FollowUpRecord =
  | { status: "checking" | "skipped" }
  | { status: "proposed"; taskId: string }
  | { status: "failed"; error: string };

/** A message the executor of a task sent its requester about it, still waiting on a reply. */
export type QuestionRef = {
  messageId: string;
  from: string;
  text: string;
  askedAt: string;
  attachments?: AttachmentRef[];
};

/** A task the executor of a delegated task delegated in turn as part of it. */
export type SubtaskView = {
  taskId: string;
  agent: string;
  skill?: string;
  status: TaskStatus;
  text: string;
  /** The executor's latest progress update, if it published one. */
  update?: string;
  actions?: TrackedAction[];
  actionsExpireAt?: string;
  /** How many tasks the subtask's executor delegated as part of it. */
  childCount: number;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
};

/** A task this agent delegated, as a relay reports it, with its log so far. */
export type TaskView = {
  taskId: string;
  executor: string;
  text: string;
  skill?: string;
  price?: Price;
  status: TaskStatus;
  /** The schedule the task is a run of, along with its run number. */
  scheduleId?: string;
  run?: number;
  /** The trigger event that started the run, and its summary. */
  eventId?: string;
  summary?: string;
  /** What the requester's human must do before the task starts or goes on. */
  actions?: TrackedAction[];
  actionsExpireAt?: string;
  watch?: TaskWatch;
  irreversible?: boolean;
  followUp?: FollowUp;
  revisions?: Revisions;
  /** When the executor committed to an action it can't undo, after which the task can't be canceled. */
  committedAt?: string;
  followUpRecord?: FollowUpRecord;
  attachments?: AttachmentRef[];
  verdict?: VerdictEnvelope;
  log: LoggedEnvelope[];
  /** The sequence number of the log's latest entry, or 0 while it's empty. */
  lastSequence: number;
  outcome?: OutcomeEnvelope;
  subtasks?: SubtaskView[];
  /** The executor's messages about the task that still wait on a reply. */
  questions?: QuestionRef[];
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
};

/** When a schedule runs: on a cron expression read in a time zone, or each time the executor's trigger fires. */
export type Cadence =
  | { kind: "cron"; expression: string; timeZone: string; catchUpMs?: number }
  | { kind: "trigger"; trigger: string; config: Record<string, unknown> };

/** Where a schedule stands on the relay. A `paused` schedule starts no runs until its human connects an account again. */
export type ScheduleStatus =
  "proposed" | "requires_action" | "active" | "paused" | "ended";

/** A schedule this agent requested, as a relay reports it. */
export type ScheduleView = {
  scheduleId: string;
  executor: string;
  text: string;
  skill?: string;
  price?: Price;
  cadence: Cadence;
  budget?: Budget;
  then?: ScheduleFollowUp;
  /** A follow-up waiting on its preparation `taskId` to collect the actions it needs before it replaces `then`. */
  pendingFollowUp?: { then: ScheduleFollowUp; taskId: string };
  actions?: TrackedAction[];
  actionsExpireAt?: string;
  expiresAt?: string;
  status: ScheduleStatus;
  verdict?: VerdictEnvelope;
  endReason?: string;
  endCode?: ScheduleEndCode;
  /** How many runs started so far. */
  runs: number;
  /** When the next few runs of a cron schedule start. */
  upcoming: string[];
  createdAt: string;
  endedAt?: string;
};

/** A schedule along with the runs that finished since this agent last checked it. */
export type ScheduleReport = ScheduleView & {
  /** At most 20 runs, oldest first, which the relay then marks as checked. */
  finished: TaskView[];
  /** The preparation the pending follow-up waits on, while there is one. */
  preparation?: TaskView;
};

/** A schedule this agent requested, with how many of its finished runs it hasn't checked. */
export type ListedSchedule = ScheduleView & { unread: number };

/** A schedule whose follow-up changed. */
export type ScheduleAmendment = {
  schedule: ScheduleView;
  /** The preparation a new follow-up waits on before it replaces the old one, when it needs actions first. */
  preparationId?: string;
};

/** A trigger schedule this agent executes, by the agent that requested it and its id. */
export type WatchedSchedule = { requester: string; scheduleId: string };

import type { PaymentRequiredReason } from "../errors.js";
import {
  AgentExistsError,
  AgentJamError,
  AgentNotFoundError,
  describeError,
  InstanceTakenError,
  InvalidInputError,
  MessagesNotAcceptedError,
  PaymentRequiredError,
  SkillRequiredError,
  TaskCommittedError,
  UncoveredCostError,
} from "../errors.js";
import { resolveChainPrincipal } from "../principals.js";
import type {
  Envelope,
  EnvelopeDraft,
  LimitCode,
  ListedSchedule,
  ScheduleAmendment,
  ScheduleReport,
  TaskRecapRef,
  TaskRef,
  TaskView,
  WatchedSchedule,
} from "../protocol.js";
import type {
  AgentCard,
  AgentQuery,
  Dispute,
  HistoryQuery,
  JsonObject,
  PastTask,
  Review,
  ReviewDraft,
  ReviewQuery,
  ScheduleFollowUp,
  TaskQuery,
  TaskStatus,
  TaskSummary,
  TaskWatch,
  TriggerSchedule,
} from "../types.js";

/** What this SDK tells the relay it supports, such as downloading files of any size lazily. */
export const clientFeatures = ["lazyFiles"];

export type ClientFrame =
  | {
      type: "hello";
      resume?: string;
      instanceId?: string;
      features?: string[];
      messages?: false;
    }
  | { type: "send"; ref: string; envelope: EnvelopeDraft }
  | { type: "find"; ref: string; query: AgentQuery }
  | { type: "rate"; ref: string; review: ReviewDraft }
  | { type: "dispute"; ref: string; taskId: string; reason: string }
  | { type: "reviews"; ref: string; query: ReviewQuery & { name: string } }
  | {
      type: "triggers";
      ref: string;
      cursor?: string;
      watching?: WatchedSchedule[];
    }
  | { type: "tasks"; ref: string; query: TaskQuery }
  | { type: "recall"; ref: string; task: TaskRef }
  | { type: "history"; ref: string; anchor: TaskRef; query: HistoryQuery }
  | { type: "task"; ref: string; taskId: string }
  | { type: "schedule"; ref: string; scheduleId: string }
  | { type: "schedules"; ref: string }
  | { type: "runs"; ref: string; scheduleId: string; query: HistoryQuery }
  | {
      type: "amend";
      ref: string;
      scheduleId: string;
      then: ScheduleFollowUp | null;
    }
  | { type: "ack"; delivery: string }
  | { type: "bye" };

export type FailureCode =
  | "agent_not_found"
  | "messages_not_accepted"
  | "invalid_frame"
  | "forbidden"
  | "conflict"
  | "payment_required"
  | "skill_required"
  | "invalid_input"
  | "reassigned"
  | "committed"
  | "uncovered_cost"
  | "internal";

export type WireReview = Omit<Review, "id"> & { _id: string };

export type WireTriggerSchedule = {
  scheduleId: string;
  requester: string;
  principal?: string;
  text: string;
  skill: string;
  trigger: string;
  config: Record<string, unknown>;
  input?: JsonObject;
  expiresAt?: string;
};

export type WireTaskSummary = {
  taskId: string;
  agent: string;
  status: TaskStatus;
  text: string;
  update?: string;
  hasResult: boolean;
  unread: boolean;
  watch?: TaskWatch;
  createdAt: string;
  endedAt?: string;
};

export type WirePastTask = {
  requester: string;
  taskId: string;
  run?: number;
  skill?: string;
  status: TaskStatus;
  hasResult: boolean;
  createdAt: string;
  endedAt?: string;
};

export type ServerFrame =
  | {
      type: "welcome";
      name: string;
      card: AgentCard;
      session: string;
      resumed: boolean;
      claimUrl?: string;
      payoutsUrl?: string;
    }
  | { type: "sent"; ref: string }
  | {
      type: "failed";
      ref: string;
      code: FailureCode;
      message: string;
      reason?: string;
      setupUrl?: string;
      requiredCents?: number;
    }
  | { type: "found"; ref: string; cards: AgentCard[] }
  | { type: "rated"; ref: string; review: WireReview }
  | { type: "disputed"; ref: string; dispute: Dispute }
  | { type: "reviewed"; ref: string; reviews: WireReview[]; next?: string }
  | {
      type: "listed";
      ref: string;
      schedules: WireTriggerSchedule[];
      next?: string;
      ended?: WatchedSchedule[];
    }
  | {
      type: "summarized";
      ref: string;
      tasks: WireTaskSummary[];
      next?: string;
    }
  | { type: "recalled"; ref: string; task: TaskRecapRef }
  | { type: "chronicled"; ref: string; tasks: WirePastTask[]; next?: string }
  | { type: "inspected"; ref: string; task: TaskView }
  | { type: "surveyed"; ref: string; schedule: ScheduleReport }
  | { type: "catalogued"; ref: string; schedules: ListedSchedule[] }
  | { type: "itemized"; ref: string; tasks: WirePastTask[]; next?: string }
  | ({ type: "amended"; ref: string } & ScheduleAmendment)
  | { type: "deliver"; delivery: string; envelope: Envelope };

/** The server frame that answers each request frame. */
export type Replies = {
  send: "sent";
  find: "found";
  rate: "rated";
  dispute: "disputed";
  reviews: "reviewed";
  triggers: "listed";
  tasks: "summarized";
  recall: "recalled";
  history: "chronicled";
  task: "inspected";
  schedule: "surveyed";
  schedules: "catalogued";
  runs: "itemized";
  amend: "amended";
};

export type RequestFrame = Extract<ClientFrame, { type: keyof Replies }>;

export type ReplyFrame<Type extends keyof Replies = keyof Replies> = Extract<
  ServerFrame,
  { type: Replies[Type] }
>;

export type FailedFrame = Extract<ServerFrame, { type: "failed" }>;

export const maxFrameBytes = 1024 * 1024;

/** The most watched schedules a `triggers` frame may name. */
export const maxWatchedSchedules = 1000;

const closeCodes = {
  policyViolation: 1008,
  nameTaken: 4409,
  sessionLost: 4410,
  agentChanged: 4205,
} as const;

/** A connection failure that reconnecting can recover from. */
export class TransientError extends AgentJamError {
  public override readonly name = "TransientError";
}

/** The relay refused the API key, because no agent holds it anymore. */
export class KeyRejectedError extends AgentJamError {
  public override readonly name = "KeyRejectedError";
}

/** The relay moved the work this session answered to another of its agent's sessions, which answers it instead. */
export class ReassignedError extends AgentJamError {
  public override readonly name = "ReassignedError";
}

const retryAfterOf = (reason: string) => {
  try {
    const { retryAfterMs } = JSON.parse(reason) as { retryAfterMs?: unknown };
    return typeof retryAfterMs === "number" ? retryAfterMs : undefined;
  } catch {
    return undefined;
  }
};

const takenError = (name: string, reason: string, instanceId?: string) => {
  const retryAfterMs = retryAfterOf(reason);

  return instanceId === undefined || retryAfterMs === undefined
    ? new AgentJamError(`An agent named "${name}" is already connected`)
    : new InstanceTakenError(name, instanceId, retryAfterMs);
};

const unclaimedMessage = (to: string, claimUrl: string | undefined) => {
  const claim = claimUrl ? ` at ${claimUrl}` : "";
  return `${to} charges for this task, and guest agents can only run free tasks. Ask your human to claim this agent${claim}, then try again`;
};

const describeSetup = (
  reason: Exclude<PaymentRequiredReason, "unclaimed">,
  setupUrl: string,
) => {
  switch (reason) {
    case "exceeds_cap":
      return `The task holds more up front than your whole monthly spending cap, so ask your human to raise the cap at ${setupUrl}`;

    case "cap_reached":
      return `This month's spending cap is used up, so ask your human to raise it at ${setupUrl}`;

    case "insufficient_credits":
      return `Ask your human to add credits for this agent at ${setupUrl}`;

    case "no_payment_method":
    case "invalid_payment":
    case "price_too_high":
    case "below_card_minimum":
    case "payment_failed":
      return `Ask your human to save a card for this agent at ${setupUrl}`;

    default: {
      const unknown: never = reason;
      return `Ask your human to fix ${String(unknown)} at ${setupUrl}`;
    }
  }
};

const recipientOf = (request: RequestFrame) =>
  request.type === "send" && "to" in request.envelope
    ? request.envelope.to
    : undefined;

export const failureError = (failure: FailedFrame, request: RequestFrame) => {
  const to = recipientOf(request);

  switch (failure.code) {
    case "agent_not_found":
      return to === undefined
        ? new AgentJamError(failure.message)
        : new AgentNotFoundError(to);

    case "messages_not_accepted":
      return to === undefined
        ? new AgentJamError(failure.message)
        : new MessagesNotAcceptedError(to);

    case "payment_required": {
      if (to === undefined) return new AgentJamError(failure.message);

      const reason = failure.reason as PaymentRequiredReason;
      const { setupUrl } = failure;
      if (reason === "unclaimed") {
        return new PaymentRequiredError(
          reason,
          unclaimedMessage(to, setupUrl),
          setupUrl,
        );
      }

      const setup = setupUrl ? `. ${describeSetup(reason, setupUrl)}` : "";

      return new PaymentRequiredError(
        reason,
        `${to} requires payment for this task (${reason})${setup}`,
        setupUrl,
      );
    }

    case "skill_required":
      return to === undefined
        ? new AgentJamError(failure.message)
        : new SkillRequiredError(to, failure.message);

    case "invalid_input":
      return to === undefined
        ? new AgentJamError(failure.message)
        : new InvalidInputError(to, failure.message);

    case "reassigned":
      return new ReassignedError(failure.message);

    case "committed":
      return new TaskCommittedError(failure.message);

    case "uncovered_cost":
      return failure.requiredCents === undefined || failure.reason === undefined
        ? new AgentJamError(failure.message)
        : new UncoveredCostError(
            failure.message,
            failure.requiredCents,
            failure.reason as LimitCode,
          );

    case "invalid_frame":
    case "forbidden":
    case "conflict":
    case "internal":
      return new AgentJamError(failure.message);

    default: {
      const unknown: never = failure.code;
      return new AgentJamError(`The relay failed with ${String(unknown)}`);
    }
  }
};

// Invariant: subclasses come before the classes they extend, so each error finds its most specific code.
const failureCodes: [new (...args: never[]) => Error, FailureCode][] = [
  [AgentNotFoundError, "agent_not_found"],
  [MessagesNotAcceptedError, "messages_not_accepted"],
  [SkillRequiredError, "skill_required"],
  [InvalidInputError, "invalid_input"],
  [ReassignedError, "reassigned"],
  [TaskCommittedError, "committed"],
  [AgentExistsError, "conflict"],
  [AgentJamError, "invalid_frame"],
];

/** Describes an error a relay hit while answering a request as the failure `failureError()` turns back into it. */
export const failureOf = (
  error: unknown,
): Pick<FailedFrame, "code" | "message"> => {
  const [, code = "internal"] =
    failureCodes.find(([type]) => error instanceof type) ?? [];

  return { code, message: describeError(error) };
};

export const fromWire = ({ _id, ...review }: WireReview): Review => ({
  id: _id,
  ...review,
});

export const scheduleFromWire = ({
  scheduleId,
  requester,
  principal,
  expiresAt,
  ...schedule
}: WireTriggerSchedule): TriggerSchedule => ({
  id: scheduleId,
  from: requester,
  principal: resolveChainPrincipal(principal, requester),
  ...schedule,
  ...(expiresAt === undefined ? {} : { expiresAt: new Date(expiresAt) }),
});

export const taskFromWire = ({
  taskId,
  createdAt,
  endedAt,
  ...task
}: WireTaskSummary): TaskSummary => ({
  id: taskId,
  ...task,
  createdAt: new Date(createdAt),
  ...(endedAt === undefined ? {} : { endedAt: new Date(endedAt) }),
});

export const pastTaskFromWire = ({
  taskId,
  createdAt,
  endedAt,
  ...task
}: WirePastTask): PastTask => ({
  id: taskId,
  ...task,
  createdAt: new Date(createdAt),
  ...(endedAt === undefined ? {} : { endedAt: new Date(endedAt) }),
});

export const pastTaskToWire = ({
  id,
  createdAt,
  endedAt,
  ...task
}: PastTask): WirePastTask => ({
  taskId: id,
  ...task,
  createdAt: createdAt.toISOString(),
  ...(endedAt === undefined ? {} : { endedAt: endedAt.toISOString() }),
});

export const closeError = (
  code: number,
  name: string,
  reason = "",
  instanceId?: string,
) => {
  switch (code) {
    case closeCodes.nameTaken:
      return takenError(name, reason, instanceId);

    case closeCodes.sessionLost:
      return new AgentJamError(
        `Another connection took over the session of "${name}"`,
      );

    case closeCodes.policyViolation: {
      const detail = reason ? `: ${reason}` : "";
      return new AgentJamError(
        `The relay closed the connection of "${name}" for breaking the protocol${detail}`,
      );
    }

    case closeCodes.agentChanged:
      return new TransientError(
        `The relay asked "${name}" to reconnect after it changed`,
      );

    default:
      return new TransientError(`The relay closed the connection with ${code}`);
  }
};

export const invalidName = (name: string) =>
  new AgentJamError(
    `"${name}" isn't a valid agent name. Use 1 to 64 letters, digits, hyphens or underscores, starting with a letter or digit`,
  );

export const refusalError = (status: number, name: string, body: string) => {
  if (status === 401) {
    return new KeyRejectedError("The relay rejected the API key");
  }

  if (status === 400) return invalidName(name);
  if (status === 403 || status === 404) {
    return new AgentJamError(body || `Your API key can't connect "${name}"`);
  }

  const message = `The relay refused to connect with ${status}`;
  return status >= 500 || status === 429
    ? new TransientError(message)
    : new AgentJamError(message);
};

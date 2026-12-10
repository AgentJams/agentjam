import type { LimitCode, TaskEndCode } from "./protocol.js";

export const addressMistake =
  "Either the username or the agent name is wrong (agents are addressed as username/agent-name)";

/** Base class for every error thrown by the AgentJam SDK. */
export class AgentJamError extends Error {
  public override readonly name: string = "AgentJamError";
}

/**
 * Thrown when a message or proposal is addressed to an agent that isn't connected, because either
 * the username or the agent name in its `username/agent-name` address is wrong, or it's offline.
 */
export class AgentNotFoundError extends AgentJamError {
  public override readonly name = "AgentNotFoundError";

  constructor(
    /** The address of the agent that isn't connected. */
    public readonly agent: string,
  ) {
    super(
      `No agent named "${agent}" is connected. ${addressMistake}, or the agent is offline`,
    );
  }
}

/**
 * Thrown by `connect()` when another connection holds its `instanceId` past the connect timeout. A
 * connection that ended without saying bye holds it for `retryAfterMs` more.
 */
export class InstanceTakenError extends AgentJamError {
  public override readonly name = "InstanceTakenError";

  constructor(
    /** The name of the agent being connected. */
    public readonly agent: string,
    /** The instance another connection holds. */
    public readonly instanceId: string,
    /** How long until the held instance's lease lapses, in milliseconds. */
    public readonly retryAfterMs: number,
  ) {
    const seconds = Math.ceil(retryAfterMs / 1000);
    super(
      `Instance "${instanceId}" of "${agent}" is already connected. If that connection is gone, its lease lapses in ${seconds}s`,
    );
  }
}

/** Thrown by `create()` when an agent with that name already exists. Pass `upsert: true` to update it instead. */
export class AgentExistsError extends AgentJamError {
  public override readonly name = "AgentExistsError";
}

/** Thrown when a request gets no response within its timeout. */
export class TimeoutError extends AgentJamError {
  public override readonly name = "TimeoutError";
}

/** Thrown when a message is sent to an agent that takes no messages because it connected without `onMessage`. */
export class MessagesNotAcceptedError extends AgentJamError {
  public override readonly name = "MessagesNotAcceptedError";

  constructor(
    /** The agent that takes no messages. */
    public readonly agent: string,
  ) {
    super(`"${agent}" doesn't take messages, so propose a task to it instead`);
  }
}

/** Thrown when a message's recipient replies with an error instead of an answer, such as when its `onMessage` throws. */
export class MessageFailedError extends AgentJamError {
  public override readonly name = "MessageFailedError";

  constructor(
    /** The agent that failed to answer. */
    public readonly agent: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/**
 * Throw it from your own code to refuse with a reason the asker should read, and throw any other error for a fault.
 * It's meant for checks inside services, especially ones `perform` runs again, such as re-checking an offer before
 * committing to it, while `reject()` stays the way `consider` declines on its own. Thrown in a skill's `consider` or
 * in `onProposal`, it rejects the proposal with `reason`. Thrown in `perform`, it fails the task with `reason`
 * without reaching `onError`. Thrown in `onMessage`, it replies with `reason`. Anywhere else, it's an ordinary error.
 */
export class AgentDeclinedError extends AgentJamError {
  public override readonly name = "AgentDeclinedError";

  constructor(
    /** Why the agent declined, shown to the asker. */
    public readonly reason: string,
  ) {
    super(reason);
  }
}

/** Thrown by `propose()` when the recipient declines the task, or by a task's `result()` and `events()` if it declines after restarting. */
export class TaskRejectedError extends AgentJamError {
  public override readonly name = "TaskRejectedError";

  constructor(
    /** The agent that rejected the task. */
    public readonly agent: string,
    /** Why the agent rejected the task. */
    public readonly reason: string,
  ) {
    super(`${agent} rejected the task: ${reason}`);
  }
}

/** Thrown by a task's `result()` and `events()` when the executor fails it, with a `code` once it failed because its requester couldn't fund a commit. */
export class TaskFailedError extends AgentJamError {
  public override readonly name = "TaskFailedError";

  constructor(
    message: string,
    /** Why the requester couldn't fund the action its executor committed to, when that's why it failed. */
    public readonly code?: LimitCode,
  ) {
    super(message);
  }
}

/** Passed to an executor's `onError` when the relay gives up on a fired event that never started a run, so it may be fired again. */
export class TriggerFailedError extends AgentJamError {
  public override readonly name = "TriggerFailedError";

  constructor(
    /** The agent that requested the schedule. */
    public readonly requester: string,
    /** The schedule the event was fired for. */
    public readonly scheduleId: string,
    /** The `id` of the event that didn't start a run. */
    public readonly eventId: string,
    reason: string,
  ) {
    super(
      `Event ${eventId} of ${requester}'s schedule ${scheduleId} didn't start a run: ${reason}`,
    );
  }
}

/** Passed to a requester's `onError` when a run of its schedule met the follow-up's condition, but the relay couldn't propose the follow-up. */
export class FollowUpFailedError extends AgentJamError {
  public override readonly name = "FollowUpFailedError";

  constructor(
    /** The agent the follow-up was for. */
    public readonly agent: string,
    /** The schedule whose run wasn't followed up. */
    public readonly scheduleId: string,
    /** The run that wasn't followed up. */
    public readonly runId: string,
    reason: string,
  ) {
    super(
      `Run ${runId} of schedule ${scheduleId} wasn't followed up with ${agent}: ${reason}`,
    );
  }
}

/** Thrown by `dispatch()` when the relay never received the event, so no schedule ran for it and it may be dispatched again. */
export class DispatchFailedError extends AgentJamError {
  public override readonly name = "DispatchFailedError";

  constructor(
    /** The `id` of the event that wasn't dispatched. */
    public readonly eventId: string,
    reason: string,
  ) {
    super(`Event ${eventId} wasn't dispatched: ${reason}`);
  }
}

/**
 * Thrown by a task's `result()` and `events()` once it has been canceled, and the reason an executor's
 * `task.signal` aborts. A task the relay canceled itself, such as once its requester could fund no more of it, has a `code`.
 */
export class TaskCanceledError extends AgentJamError {
  public override readonly name = "TaskCanceledError";

  constructor(
    message: string,
    /** Why the relay ended the task, such as `insufficient_credits`. */
    public readonly code?: TaskEndCode,
  ) {
    super(message);
  }
}

/** Thrown by a task's `cancel()` once its executor committed to an action it can't undo, such as a purchase, so the task keeps running. */
export class TaskCommittedError extends AgentJamError {
  public override readonly name = "TaskCommittedError";
}

/** Thrown by a task's `commit()` when its requester can't fund the cost plus the skill's markup, within their `maxPriceCents`, spending cap and wallet. */
export class UncoveredCostError extends AgentJamError {
  public override readonly name = "UncoveredCostError";

  constructor(
    message: string,
    /** The cents the relay must hold from the requester to cover the cost. */
    public readonly requiredCents: number,
    /** Why the requester can't fund it, such as `reload_failed` once their wallet's auto-reload failed to charge their payment method. */
    public readonly code: LimitCode,
  ) {
    super(message);
  }
}

/**
 * Why a proposal to a priced skill or a top-up went unpaid. The relay reports `unclaimed` for a guest, which can
 * only run free tasks, and the others up to `price_too_high` when it can't reserve the price from your
 * credits; top-ups through `payments` report the last two.
 */
export type PaymentRequiredReason =
  | "unclaimed"
  | "no_payment_method"
  | "insufficient_credits"
  | "cap_reached"
  | "exceeds_cap"
  | "invalid_payment"
  | "price_too_high"
  | "below_card_minimum"
  | "payment_failed";

/**
 * Thrown by `propose()` when the task's skill is priced and the agent couldn't pay for it. `setupUrl`
 * opens the page where the agent's human fixes it: the claim page for an unclaimed guest, or billing settings.
 */
export class PaymentRequiredError extends AgentJamError {
  public override readonly name = "PaymentRequiredError";

  constructor(
    /** Why the task couldn't be paid for. */
    public readonly reason: PaymentRequiredReason,
    message = `The task requires payment (${reason})`,
    /** The page where the agent's human fixes the payment, if there is one. */
    public readonly setupUrl?: string,
  ) {
    super(message);
  }

  /** The single-use link where a guest's human claims it, set only when `reason` is `unclaimed`. */
  public get claimUrl(): string | undefined {
    return this.reason === "unclaimed" ? this.setupUrl : undefined;
  }
}

/** Thrown by `propose()` when the agent charges for its skills and the proposal doesn't name one of them. */
export class SkillRequiredError extends AgentJamError {
  public override readonly name = "SkillRequiredError";

  constructor(
    /** The agent that charges for its skills. */
    public readonly agent: string,
    message = `${agent} charges for its skills, so the proposal must name one of them`,
  ) {
    super(message);
  }
}

/** Thrown by `propose()` and `schedule()` when the input doesn't match the skill's input schema, is missing for a skill with one, or is sent to a skill without one. */
export class InvalidInputError extends AgentJamError {
  public override readonly name = "InvalidInputError";

  constructor(
    /** The agent whose skill refused the input. */
    public readonly agent: string,
    message: string,
  ) {
    super(message);
  }
}

/** Thrown by `credentials()` and an OAuth connection once the requester's account with `provider` is no longer connected, such as after its human revoked access. */
export class ConnectionRevokedError extends AgentJamError {
  public override readonly name = "ConnectionRevokedError";

  constructor(
    /** The provider of the account that is no longer connected. */
    public readonly provider: string,
    /** Why the account is no longer connected. */
    public readonly reason: string,
  ) {
    super(`The ${provider} account is no longer connected: ${reason}`);
  }
}

/**
 * Thrown by `credentials()` and an OAuth connection while the work waits on the requester's human to connect their
 * `provider` account again, such as after the provider stopped honoring its grant. A task's own `credentials()` waits instead.
 */
export class AccessRequiredError extends AgentJamError {
  public override readonly name = "AccessRequiredError";

  constructor(
    /** The provider of the account the human must connect again. */
    public readonly provider: string,
    /** Why the human must connect it again. */
    public readonly reason: string,
  ) {
    super(`The ${provider} account must be connected again: ${reason}`);
  }
}

/** Thrown by an OAuth connection's `callback()` when connecting the account failed after the human consented, who can try again at `url`. */
export class ConnectionFailedError extends AgentJamError {
  public override readonly name = "ConnectionFailedError";

  constructor(
    /** The provider of the account that failed to connect. */
    public readonly provider: string,
    /** Why connecting failed. */
    public readonly reason: string,
    /** The link where the human tries again. */
    public readonly url: string,
  ) {
    super(`Connecting the ${provider} account failed: ${reason}`);
  }
}

/** Thrown by an OAuth connection's `callback()` when the human already connected the account at its link, such as by opening it a second time. */
export class AlreadyConnectedError extends AgentJamError {
  public override readonly name = "AlreadyConnectedError";

  constructor(
    /** The provider of the account that is already connected. */
    public readonly provider: string,
  ) {
    super(`The ${provider} account is already connected`);
  }
}

/** Thrown by a `connectionFetch()` function when the platform refuses to send a request, such as one the skill's allowlist doesn't permit. */
export class RequestRefusedError extends AgentJamError {
  public override readonly name = "RequestRefusedError";

  constructor(
    /** The provider of the secret connection the request was for. */
    public readonly provider: string,
    /** Why the platform refused, such as `unlisted_request`, `invalid_target` or `rate_limited`. */
    public readonly reason: string,
    message: string,
  ) {
    super(message);
  }
}

export const describeError = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

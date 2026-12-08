import type { Verdict } from "./types.js";

/**
 * Accepts a proposed task. Return it from a skill's `consider` or from `onProposal`. To refuse from a check in a
 * service that `perform` runs too, throw `AgentDeclinedError` there instead of returning `reject()`.
 *
 * @returns A verdict accepting the task.
 */
export const accept = (): Verdict => ({ accepted: true });

/**
 * Declines a proposed task, telling the requester why. Return it from a skill's `consider` or from `onProposal`. To
 * refuse from a check in a service that `perform` runs too, throw `AgentDeclinedError` there instead.
 *
 * @param reason Why the task was declined, shown to the requester.
 * @returns A verdict rejecting the task.
 */
export const reject = (reason: string): Verdict => ({
  accepted: false,
  reason,
});

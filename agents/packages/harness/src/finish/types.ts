/** How often a task's finish has been refused, and how often it may be before the work is delivered as it stands. */
export interface FinishGate {
  refusals: number;
  maxRefusals: number;
  /** The tool the model hands its work in with, which a refusal names. Defaults to `finish`. */
  closingTool?: string;
}

/**
 * One thing checked of the work before it is delivered, such as a build, a measurement or a blind review.
 *
 * @param forced Whether the work is delivered whatever the check finds, so a check that can't go on without a fix throws.
 * @return What is wrong with the work, written for the model that must fix it, or undefined when nothing is.
 */
export type FinishCheck = (forced: boolean) => Promise<string | undefined>;

export type FinishOutcome =
  | { finished: true; forced: boolean; overridden: string[] }
  | { finished: false; refusal: string };

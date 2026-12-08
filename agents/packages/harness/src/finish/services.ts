import type { Clock } from "../clock/types.js";
import { timeIsUp } from "../clock/utils.js";
import type { FinishCheck, FinishGate, FinishOutcome } from "./types.js";
import { refusalsNote } from "./utils.js";

class Services {
  public async attempt(
    gate: FinishGate,
    clock: Clock,
    outOfSteps: boolean,
    checks: FinishCheck[],
  ): Promise<FinishOutcome> {
    const forced =
      outOfSteps || timeIsUp(clock) || gate.refusals >= gate.maxRefusals;

    const overridden: string[] = [];

    for (const check of checks) {
      const problem = await check(forced);

      if (problem === undefined) continue;

      if (!forced) {
        gate.refusals += 1;

        return {
          finished: false,
          refusal: `${problem}\n${refusalsNote(gate)}`,
        };
      }

      overridden.push(problem);
    }

    return { finished: true, forced, overridden };
  }
}

export const FinishServices = new Services();

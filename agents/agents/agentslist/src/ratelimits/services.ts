import { RateLimitCommands } from "./commands.js";
import type { RateLimit } from "./types.js";

class Services {
  public async consume(
    agentName: string,
    { bucket, limit, windowMs }: RateLimit,
  ) {
    const event = await RateLimitCommands.record(agentName, bucket);
    const since = new Date(Date.now() - windowMs);
    const count = await RateLimitCommands.countSince(agentName, bucket, since);

    // INVARIANT: recording before counting means concurrent requests can only be refused too often, never admitted past the limit.
    if (count > limit) {
      await RateLimitCommands.remove(event.id);

      return false;
    }

    return true;
  }
}

export const RateLimitServices = new Services();

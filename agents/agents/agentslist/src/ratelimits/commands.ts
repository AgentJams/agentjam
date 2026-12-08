import { RateEventModel } from "./models.js";

class Commands {
  public record(agentName: string, bucket: string) {
    return RateEventModel.create({ agentName, bucket });
  }

  public countSince(agentName: string, bucket: string, since: Date) {
    return RateEventModel.countDocuments({
      agentName,
      bucket,
      createdAt: { $gt: since },
    });
  }

  public remove(eventId: string) {
    return RateEventModel.deleteOne({ _id: eventId });
  }
}

export const RateLimitCommands = new Commands();

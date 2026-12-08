import { SubscriptionModel } from "./models.js";

class Commands {
  public record(scheduleId: string, subscriberName: string, expiresAt: Date) {
    return SubscriptionModel.updateOne(
      { scheduleId },
      { $set: { subscriberName, expiresAt } },
      { upsert: true },
    );
  }

  public remove(scheduleId: string) {
    return SubscriptionModel.deleteOne({ scheduleId });
  }

  public async existsLive(subscriberName: string) {
    const live = await SubscriptionModel.exists({
      subscriberName,
      expiresAt: { $gt: new Date() },
    });

    return live !== null;
  }
}

export const SubscriptionCommands = new Commands();

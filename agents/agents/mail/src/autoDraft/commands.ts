import { isDuplicateKeyError } from "@agentjam/lib-database";
import { Redis } from "ioredis";
import type { QueryFilter } from "mongoose";
import {
  LEASE_TTL_MS,
  LEASES_KEY,
  LEASES_SEEDED_KEY,
  WATCH_CACHE_TTL_SECONDS,
} from "./constants.js";
import { EmailClaimModel, MailboxWatchModel } from "./models.js";
import type {
  AutoDraftRule,
  AutoDraftRuleChanges,
  EmailClaim,
  EventSubscription,
  Mailbox,
  WatchCursor,
  WatchDocument,
  WatchLease,
  WatchPull,
  WatchSnapshot,
} from "./types.js";
import { isWatching } from "./utils.js";

const redis = new Redis(process.env.REDIS_URL!, {
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  commandTimeout: 500,
});

redis.on("error", (error) => console.warn("Redis unavailable:", error.message));

const watchKey = (id: string) => `mail:watch:${id}`;

const toSnapshot = ({
  _id,
  leaseExpiresAt: _leaseExpiresAt,
  // WARNING: watches stored before event subscriptions existed have no `subscriptions` field.
  subscriptions = [],
  ...fields
}: WatchDocument): WatchSnapshot => ({
  ...fields,
  subscriptions,
  id: _id.toString(),
});

const fromCache = (cached: string): WatchSnapshot => {
  const snapshot = JSON.parse(cached);

  return {
    ...snapshot,
    watchingSince: new Date(snapshot.watchingSince),
    syncedThrough: new Date(snapshot.syncedThrough),
    subscriptions: (snapshot.subscriptions ?? []).map(
      (subscription: EventSubscription) => ({
        ...subscription,
        since: new Date(subscription.since),
      }),
    ),
  };
};

const newWatchFields = () => {
  const now = new Date();

  return {
    watchingSince: now,
    cursor: null,
    syncedThrough: now,
    owner: null,
    fencingToken: 0,
    leaseExpiresAt: new Date(0),
  };
};

const fromRedis = async <T>(read: () => Promise<T | undefined>) => {
  try {
    return await read();
  } catch {
    return undefined;
  }
};

const toRedis = async (write: () => Promise<unknown>) => {
  try {
    await write();

    return true;
  } catch {
    return false;
  }
};

const cache = (snapshot: WatchSnapshot) =>
  toRedis(() =>
    redis.set(
      watchKey(snapshot.id),
      JSON.stringify(snapshot),
      "EX",
      WATCH_CACHE_TTL_SECONDS,
    ),
  );

const evict = (id: string) => toRedis(() => redis.del(watchKey(id)));

/**
 * Looks up and updates mailbox watches and their leases. MongoDB is the source of truth for rules,
 * subscriptions, ownership, fencing tokens and lease expiries. Redis mirrors watches for fenced reads and lease
 * expiries in a sorted set, so expired leases are found with one range query. Reads go to Redis
 * first and fall back to MongoDB when Redis is unreachable or disagrees.
 */
class Commands {
  public async findFenced(id: string, fencingToken: number) {
    const cached = await fromRedis(async () => {
      const value = await redis.get(watchKey(id));

      return value === null ? undefined : fromCache(value);
    });

    if (cached?.fencingToken === fencingToken) {
      return cached;
    }

    const stored = await MailboxWatchModel.findOne({
      _id: id,
      fencingToken,
    }).lean<WatchDocument>();

    if (stored === null) {
      return undefined;
    }

    const snapshot = toSnapshot(stored);

    await cache(snapshot);

    return snapshot;
  }

  public async findMailbox(mailbox: Mailbox) {
    const stored =
      await MailboxWatchModel.findOne(mailbox).lean<WatchDocument>();

    return stored === null ? undefined : toSnapshot(stored);
  }

  public async addRule(
    mailbox: Mailbox,
    ownAddresses: string[],
    rule: AutoDraftRule,
  ) {
    const stored = await MailboxWatchModel.findOneAndUpdate(
      mailbox,
      {
        $set: { ownAddresses },
        $push: { rules: rule },
        $setOnInsert: { ...newWatchFields(), subscriptions: [] },
      },
      { upsert: true, returnDocument: "after" },
    ).lean<WatchDocument>();

    return this.refreshAdded(stored);
  }

  public async addSubscription(
    mailbox: Mailbox,
    ownAddresses: string[],
    subscription: EventSubscription,
  ): Promise<WatchSnapshot> {
    try {
      const stored = await MailboxWatchModel.findOneAndUpdate(
        {
          ...mailbox,
          "subscriptions.scheduleId": { $ne: subscription.scheduleId },
        },
        {
          $set: { ownAddresses },
          $push: { subscriptions: subscription },
          $setOnInsert: { ...newWatchFields(), rules: [] },
        },
        { upsert: true, returnDocument: "after" },
      ).lean<WatchDocument>();

      return await this.refreshAdded(stored);
    } catch (error) {
      // WARNING: the filter only misses a mailbox's existing watch when the schedule is already subscribed,
      // and then the upsert collides with that watch on the mailbox's unique index.
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
    }

    const watch = await this.findMailbox(mailbox);

    return watch?.subscriptions.some(
      ({ scheduleId }) => scheduleId === subscription.scheduleId,
    )
      ? watch
      : this.addSubscription(mailbox, ownAddresses, subscription);
  }

  public async updateRule(
    mailbox: Mailbox,
    principal: string,
    ruleId: string,
    changes: AutoDraftRuleChanges,
  ) {
    const stored = await MailboxWatchModel.findOneAndUpdate(
      { ...mailbox, rules: { $elemMatch: { ruleId, principal } } },
      {
        $set: Object.fromEntries(
          Object.entries(changes)
            .filter(([, value]) => value !== undefined)
            .map(([field, value]) => [`rules.$.${field}`, value]),
        ),
      },
      { returnDocument: "after" },
    ).lean<WatchDocument>();

    if (stored === null) {
      return undefined;
    }

    const snapshot = toSnapshot(stored);

    await evict(snapshot.id);

    return snapshot;
  }

  public async removeRules(
    mailbox: Mailbox,
    principal: string,
    ruleId?: string,
  ) {
    const watch = await this.pull(mailbox, {
      rules: { principal, ...(ruleId === undefined ? {} : { ruleId }) },
    });

    return watch?.rules;
  }

  public async removePrincipalFenced(
    id: string,
    fencingToken: number,
    principal: string,
  ) {
    const watch = await this.pull(
      { _id: id, fencingToken },
      { rules: { principal }, subscriptions: { principal } },
    );

    return watch !== undefined && isWatching(watch) ? watch : undefined;
  }

  public async removeSubscriptionFenced(
    id: string,
    fencingToken: number,
    scheduleId: string,
  ) {
    const watch = await this.pull(
      { _id: id, fencingToken },
      { subscriptions: { scheduleId } },
    );

    return watch !== undefined && isWatching(watch) ? watch : undefined;
  }

  public async advanceCursor(
    id: string,
    fencingToken: number,
    cursor: WatchCursor,
  ) {
    const stored = await MailboxWatchModel.findOneAndUpdate(
      { _id: id, fencingToken },
      { $set: cursor },
      { returnDocument: "after" },
    ).lean<WatchDocument>();

    if (stored === null) {
      await evict(id);

      return false;
    }

    await cache(toSnapshot(stored));

    return true;
  }

  public async claim(watch: WatchSnapshot, instanceId: string) {
    const now = Date.now();
    const leaseExpiresAt = now + LEASE_TTL_MS;

    const stored = await MailboxWatchModel.findOneAndUpdate(
      {
        _id: watch.id,
        fencingToken: watch.fencingToken,
        leaseExpiresAt: { $lt: new Date(now) },
      },
      {
        $set: { owner: instanceId, leaseExpiresAt: new Date(leaseExpiresAt) },
        $inc: { fencingToken: 1 },
      },
      { returnDocument: "after" },
    ).lean<WatchDocument>();

    if (stored === null) {
      return undefined;
    }

    const snapshot = toSnapshot(stored);

    await Promise.all([
      cache(snapshot),
      toRedis(() => redis.zadd(LEASES_KEY, "GT", leaseExpiresAt, watch.id)),
    ]);

    return snapshot;
  }

  public async renewLeases(leases: WatchLease[]) {
    if (leases.length === 0) {
      return true;
    }

    const leaseExpiresAt = Date.now() + LEASE_TTL_MS;

    const { matchedCount } = await MailboxWatchModel.bulkWrite(
      leases.map(({ id, fencingToken }) => ({
        updateOne: {
          filter: { _id: id, fencingToken },
          update: { $set: { leaseExpiresAt: new Date(leaseExpiresAt) } },
        },
      })),
    );

    await toRedis(() =>
      redis.zadd(
        LEASES_KEY,
        "GT",
        ...leases.flatMap(({ id }) => [leaseExpiresAt, id]),
      ),
    );

    return matchedCount === leases.length;
  }

  public async release({ id, fencingToken }: WatchLease) {
    const { matchedCount } = await MailboxWatchModel.updateOne(
      { _id: id, fencingToken },
      { $set: { owner: null, leaseExpiresAt: new Date(0) } },
    );

    if (matchedCount > 0) {
      await toRedis(() => redis.zadd(LEASES_KEY, 0, id));
    }

    await evict(id);
  }

  public async findExpired(excludedIds: string[], limit: number) {
    const now = Date.now();
    const excluded = new Set(excludedIds);
    const expiredIds = await this.findExpiredIdsInRedis(now, limit);

    const stored =
      expiredIds === undefined
        ? await MailboxWatchModel.find({
            leaseExpiresAt: { $lt: new Date(now) },
          })
            .sort({ leaseExpiresAt: 1 })
            .limit(limit)
            .lean<WatchDocument[]>()
        : await this.findAndRepairLeases(expiredIds, now);

    return stored
      .filter(
        ({ _id, leaseExpiresAt }) =>
          leaseExpiresAt.getTime() < now && !excluded.has(_id.toString()),
      )
      .map(toSnapshot);
  }

  private async refreshAdded(stored: WatchDocument) {
    const snapshot = toSnapshot(stored);

    await Promise.all([
      evict(snapshot.id),
      toRedis(() =>
        redis.zadd(
          LEASES_KEY,
          "NX",
          stored.leaseExpiresAt.getTime(),
          snapshot.id,
        ),
      ),
    ]);

    return snapshot;
  }

  private async pull(
    filter: QueryFilter<InstanceType<typeof MailboxWatchModel>>,
    pull: WatchPull,
  ) {
    const stored = await MailboxWatchModel.findOneAndUpdate(
      filter,
      { $pull: pull },
      { returnDocument: "after" },
    ).lean<WatchDocument>();

    if (stored === null) {
      return undefined;
    }

    const snapshot = toSnapshot(stored);

    if (!isWatching(snapshot)) {
      await MailboxWatchModel.deleteOne({
        _id: snapshot.id,
        "rules.0": { $exists: false },
        "subscriptions.0": { $exists: false },
      });

      await toRedis(() => redis.zrem(LEASES_KEY, snapshot.id));
    }

    await evict(snapshot.id);

    return snapshot;
  }

  private findExpiredIdsInRedis(now: number, limit: number) {
    return fromRedis(async () => {
      // WARNING: an orphaned watch's lease is only ever written to Redis by its claim or a renewal,
      // so after Redis restarts empty, orphans would never show up. The seeded marker vanishes with
      // the data, so its absence means the leases must be copied over from MongoDB first.
      if (!(await redis.exists(LEASES_SEEDED_KEY))) {
        await this.seedLeases();
      }

      return redis.zrangebyscore(LEASES_KEY, "-inf", now, "LIMIT", 0, limit);
    });
  }

  private async seedLeases() {
    const leases = await MailboxWatchModel.find({}, { leaseExpiresAt: 1 }).lean<
      Pick<WatchDocument, "_id" | "leaseExpiresAt">[]
    >();

    if (leases.length > 0) {
      await redis.zadd(
        LEASES_KEY,
        "GT",
        ...leases.flatMap(({ _id, leaseExpiresAt }) => [
          leaseExpiresAt.getTime(),
          _id.toString(),
        ]),
      );
    }

    await redis.set(LEASES_SEEDED_KEY, "1");
  }

  private async findAndRepairLeases(ids: string[], now: number) {
    const stored = await MailboxWatchModel.find({
      _id: { $in: ids },
    }).lean<WatchDocument[]>();

    const storedIds = new Set(stored.map(({ _id }) => _id.toString()));
    const deletedIds = ids.filter((id) => !storedIds.has(id));

    const liveLeases = stored.filter(
      ({ leaseExpiresAt }) => leaseExpiresAt.getTime() >= now,
    );

    await toRedis(async () => {
      if (deletedIds.length > 0) {
        await redis.zrem(LEASES_KEY, ...deletedIds);
      }

      if (liveLeases.length > 0) {
        await redis.zadd(
          LEASES_KEY,
          "GT",
          ...liveLeases.flatMap(({ _id, leaseExpiresAt }) => [
            leaseExpiresAt.getTime(),
            _id.toString(),
          ]),
        );
      }
    });

    return stored;
  }
}

export const WatchCommands = new Commands();

/**
 * Records which instance handles each email of a watched mailbox. A claim is fenced by the watch's fencing token,
 * so a newer owner of the watch takes over the claims an older one never finished, and an older owner can't take
 * back a claim. Claims expire a week after they're made.
 */
class Claims {
  public async claim(
    watchId: string,
    emailKey: string,
    fencingToken: number,
    receivedAt: Date,
  ) {
    try {
      await EmailClaimModel.updateOne(
        {
          watchId,
          emailKey,
          handledAt: null,
          fencingToken: { $lt: fencingToken },
        },
        {
          $set: { fencingToken, claimedAt: new Date() },
          $setOnInsert: { receivedAt },
        },
        { upsert: true },
      );

      return true;
    } catch (error) {
      // WARNING: the filter misses a claim that was handled or holds the same or a newer fencing token, and the
      // upsert then collides with that claim on the unique index.
      if (!isDuplicateKeyError(error)) {
        throw error;
      }

      return false;
    }
  }

  public async markHandled(
    watchId: string,
    emailKey: string,
    fencingToken: number,
  ) {
    const { matchedCount } = await EmailClaimModel.updateOne(
      { watchId, emailKey, fencingToken },
      { $set: { handledAt: new Date() } },
    );

    return matchedCount > 0;
  }

  public findUnhandled(watchId: string, claimedSince: Date) {
    return EmailClaimModel.find({
      watchId,
      handledAt: null,
      claimedAt: { $gte: claimedSince },
    })
      .sort({ receivedAt: 1 })
      .lean<EmailClaim[]>();
  }
}

export const ClaimCommands = new Claims();

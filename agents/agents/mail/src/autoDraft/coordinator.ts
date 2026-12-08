import type { LanguageModel } from "ai";
import { randomUUID } from "node:crypto";
import { WatchCommands } from "./commands.js";
import {
  LEASE_RENEW_INTERVAL_MS,
  MAX_WATCHES_PER_INSTANCE,
  SCAN_INTERVAL_MS,
  SELF_FENCE_AFTER_MS,
} from "./constants.js";
import type { DispatchEvent, WatchSnapshot } from "./types.js";
import { MailboxWatcher } from "./watcher.js";

/**
 * Runs this instance's share of mailbox watches. It renews the leases of the watches it runs, claims
 * watches whose lease expired, and stops its own watchers once it can't renew or loses them.
 */
class Coordinator {
  private readonly instanceId = randomUUID();
  private readonly watchers = new Map<string, MailboxWatcher>();
  private timers: NodeJS.Timeout[] = [];
  private lastRenewedAt = 0;
  private scanning = false;
  private dispatch: DispatchEvent | undefined;
  private replyModel: LanguageModel | undefined;

  public start(dispatch: DispatchEvent, replyModel: LanguageModel) {
    const scanIntervalMs = SCAN_INTERVAL_MS * (1 + Math.random() / 2);

    this.dispatch = dispatch;
    this.replyModel = replyModel;

    this.timers = [
      setInterval(() => void this.renewLeases(), LEASE_RENEW_INTERVAL_MS),
      setInterval(() => void this.scan(), scanIntervalMs),
    ];

    void this.renewLeases().then(() => this.scan());
  }

  public scanSoon() {
    void this.scan();
  }

  public async shutdown() {
    this.timers.forEach(clearInterval);

    await Promise.all(
      [...this.watchers.values()].map(async (watcher) => {
        await watcher.stop();
        await WatchCommands.release(watcher);
      }),
    );
  }

  private get leasesAreFresh() {
    return Date.now() - this.lastRenewedAt < SELF_FENCE_AFTER_MS;
  }

  private async renewLeases() {
    const startedAt = Date.now();

    try {
      const stillOwned = await WatchCommands.renewLeases([
        ...this.watchers.values(),
      ]);

      this.lastRenewedAt = startedAt;

      if (!stillOwned) {
        await this.stopLostWatchers();
      }
    } catch (error) {
      console.warn("Renewing leases failed:", error);

      if (!this.leasesAreFresh) {
        await Promise.all(
          [...this.watchers.values()].map((watcher) => watcher.stop()),
        );
      }
    }
  }

  private async scan() {
    if (
      this.scanning ||
      !this.leasesAreFresh ||
      this.dispatch === undefined ||
      this.replyModel === undefined
    ) {
      return;
    }

    this.scanning = true;

    try {
      const capacity = MAX_WATCHES_PER_INSTANCE - this.watchers.size;

      if (capacity <= 0) {
        return;
      }

      const expired = await WatchCommands.findExpired(
        [...this.watchers.keys()],
        capacity,
      );

      for (const watch of expired) {
        const claimed = await WatchCommands.claim(watch, this.instanceId);

        if (claimed !== undefined) {
          this.startWatcher(claimed, this.dispatch, this.replyModel);
        }
      }
    } catch (error) {
      console.warn("Scanning for expired leases failed:", error);
    } finally {
      this.scanning = false;
    }
  }

  private async stopLostWatchers() {
    await Promise.all(
      [...this.watchers.values()].map(async (watcher) => {
        const watch = await WatchCommands.findFenced(
          watcher.id,
          watcher.fencingToken,
        );

        if (watch === undefined) {
          await watcher.stop();
        }
      }),
    );
  }

  private startWatcher(
    watch: WatchSnapshot,
    dispatch: DispatchEvent,
    replyModel: LanguageModel,
  ) {
    const watcher = new MailboxWatcher(watch, dispatch, replyModel, (ended) => {
      if (this.watchers.get(ended.id) === ended) {
        this.watchers.delete(ended.id);
      }
    });

    this.watchers.set(watch.id, watcher);
    watcher.start();
  }
}

export const AutoDraftCoordinator = new Coordinator();

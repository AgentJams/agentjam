import {
  AccessRequiredError,
  ConnectionRevokedError,
  type ConnectionHolder,
} from "@agentjam/sdk";
import type { LanguageModel } from "ai";
import { setTimeout as sleep } from "node:timers/promises";
import { emailConnection } from "../connections/constants.js";
import { emailReceivedEvent, emailReceivedEventKey } from "../events/utils.js";
import { createMailboxSource } from "../mail/commands.js";
import { ClaimCommands, WatchCommands } from "./commands.js";
import {
  CLAIM_TTL_MS,
  RESYNC_SLACK_MS,
  WATCH_POLL_INTERVAL_MS,
  WATCH_START_GRACE_MS,
} from "./constants.js";
import { AutoDraftServices } from "./services.js";
import type {
  DispatchEvent,
  EventSubscription,
  IncomingEmail,
  MailboxChanges,
  MailboxEmail,
  MailboxSource,
  WatchSnapshot,
} from "./types.js";
import {
  CursorExpiredError,
  draftMessageId,
  parseIncomingEmail,
  subscriptionHolder,
} from "./utils.js";

class WatchEndedError extends Error {}

class AccessAwaitedError extends Error {}

type WatchAccess = {
  holder: ConnectionHolder;
  removeHolder: () => Promise<WatchSnapshot | undefined>;
};

/**
 * Polls a watched mailbox for new emails. For each one, it dispatches an event to every subscribed trigger
 * schedule, then drafts a reply following the first of the mailbox's rules whose filter matches. Every write it
 * makes, to the database, the mailbox or the relay, is fenced by the token it claimed the watch with, so an
 * instance that lost the watch can't act on it.
 */
export class MailboxWatcher {
  private readonly stopController = new AbortController();
  private running: Promise<void> | undefined;
  private retryPending = true;

  public constructor(
    private watch: WatchSnapshot,
    private readonly dispatch: DispatchEvent,
    private readonly replyModel: LanguageModel,
    private readonly onEnd: (watcher: MailboxWatcher) => void,
  ) {}

  public get id() {
    return this.watch.id;
  }

  public get fencingToken() {
    return this.watch.fencingToken;
  }

  public start() {
    this.running = this.run();
  }

  public async stop() {
    this.stopController.abort();
    await this.running;
  }

  private get stopped() {
    return this.stopController.signal.aborted;
  }

  private async run() {
    while (!this.stopped) {
      try {
        await this.poll();
      } catch (error) {
        if (error instanceof WatchEndedError) {
          break;
        }

        if (!(error instanceof AccessAwaitedError)) {
          console.warn(`Polling watch ${this.watch.id} failed:`, error);
        }
      }

      await sleep(WATCH_POLL_INTERVAL_MS, undefined, {
        signal: this.stopController.signal,
      }).catch(() => undefined);
    }

    this.onEnd(this);
  }

  private async poll() {
    const startedAt = new Date();

    await this.refreshWatch();

    const source = createMailboxSource(this.watch, await this.accessToken());

    if (this.retryPending) {
      await this.retryUnhandled(source);
      this.retryPending = false;
    }

    const changes = await this.changes(source);

    const candidates = changes.emails
      .filter((email) => this.isCandidate(email))
      .toSorted(
        (first, second) =>
          first.receivedAt.getTime() - second.receivedAt.getTime(),
      );

    for (const email of candidates) {
      if (this.stopped) {
        return;
      }

      if (
        await ClaimCommands.claim(
          this.watch.id,
          email.id,
          this.fencingToken,
          email.receivedAt,
        )
      ) {
        await this.handle(source, email);
      }
    }

    if (
      !(await WatchCommands.advanceCursor(this.watch.id, this.fencingToken, {
        cursor: changes.cursor,
        syncedThrough: startedAt,
      }))
    ) {
      throw new WatchEndedError();
    }
  }

  private async refreshWatch() {
    const watch = await WatchCommands.findFenced(
      this.watch.id,
      this.fencingToken,
    );

    if (watch === undefined) {
      throw new WatchEndedError();
    }

    this.watch = watch;
  }

  private async accessToken(): Promise<string> {
    const accesses = this.listAccesses();

    if (accesses.length === 0) {
      throw new WatchEndedError();
    }

    for (const { holder, removeHolder } of accesses) {
      try {
        return await emailConnection.token(holder);
      } catch (error) {
        if (error instanceof ConnectionRevokedError) {
          return this.dropAccess(removeHolder);
        }

        if (!(error instanceof AccessRequiredError)) {
          throw error;
        }
      }
    }

    throw new AccessAwaitedError();
  }

  private listAccesses(): WatchAccess[] {
    return [
      ...this.watch.rules.map((rule) => ({
        holder: { requester: rule.requester, id: rule.grantId },
        removeHolder: () =>
          WatchCommands.removePrincipalFenced(
            this.watch.id,
            this.fencingToken,
            rule.principal,
          ),
      })),
      ...this.watch.subscriptions.map((subscription) => ({
        holder: subscriptionHolder(subscription),
        removeHolder: () => this.removeSubscription(subscription),
      })),
    ];
  }

  private async dropAccess(removeHolder: WatchAccess["removeHolder"]) {
    const watch = await removeHolder();

    if (watch === undefined) {
      throw new WatchEndedError();
    }

    this.watch = watch;

    return this.accessToken();
  }

  private removeSubscription({ scheduleId }: EventSubscription) {
    return WatchCommands.removeSubscriptionFenced(
      this.watch.id,
      this.fencingToken,
      scheduleId,
    );
  }

  private async retryUnhandled(source: MailboxSource) {
    const claims = await ClaimCommands.findUnhandled(
      this.watch.id,
      new Date(Date.now() - CLAIM_TTL_MS),
    );

    for (const { emailKey, receivedAt } of claims) {
      if (
        await ClaimCommands.claim(
          this.watch.id,
          emailKey,
          this.fencingToken,
          receivedAt,
        )
      ) {
        await this.handle(source, { id: emailKey, receivedAt });
      }
    }
  }

  private async changes(source: MailboxSource): Promise<MailboxChanges> {
    const { cursor, syncedThrough } = this.watch;

    const resync = () =>
      source.resync(new Date(syncedThrough.getTime() - RESYNC_SLACK_MS));

    if (cursor === null) {
      return resync();
    }

    try {
      return await source.changesSince(cursor);
    } catch (error) {
      if (!(error instanceof CursorExpiredError)) {
        throw error;
      }

      return resync();
    }
  }

  private isCandidate({ receivedAt, from, isDraft }: MailboxEmail) {
    return (
      !isDraft &&
      receivedAt.getTime() >=
        this.watch.watchingSince.getTime() - WATCH_START_GRACE_MS &&
      from.length > 0 &&
      !from.some((address) =>
        this.watch.ownAddresses.includes(address.toLowerCase()),
      )
    );
  }

  private async handle(
    source: MailboxSource,
    { id, receivedAt }: Pick<MailboxEmail, "id" | "receivedAt">,
  ) {
    try {
      const email = await parseIncomingEmail(await source.fetchRaw(id));
      const eventId = email.messageId ?? id;

      await this.dispatchEvents(email, eventId, receivedAt);

      const rule = await this.firstMatchingRule(email);

      if (rule !== undefined) {
        await source.createDraftOnce(
          draftMessageId(this.watch, eventId),
          { id, email },
          async () => {
            const body = await AutoDraftServices.writeReply(
              this.replyModel,
              email,
              rule.instructions,
            );

            await this.refreshWatch();

            return body;
          },
        );
      }

      if (
        !(await ClaimCommands.markHandled(this.watch.id, id, this.fencingToken))
      ) {
        throw new WatchEndedError();
      }
    } catch (error) {
      if (error instanceof WatchEndedError) {
        throw error;
      }

      console.warn(
        `Watch ${this.watch.id} couldn't handle email ${id}, retrying when the watch next starts:`,
        error,
      );
    }
  }

  private async dispatchEvents(
    email: IncomingEmail,
    eventId: string,
    receivedAt: Date,
  ) {
    const event = emailReceivedEvent(email, eventId);

    const subscriptions = this.watch.subscriptions.filter(
      ({ since }) =>
        receivedAt.getTime() >= since.getTime() - WATCH_START_GRACE_MS,
    );

    for (const subscription of subscriptions) {
      if (!(await this.isSubscribed(subscription))) {
        continue;
      }

      if (!(await WatchCommands.findFenced(this.watch.id, this.fencingToken))) {
        throw new WatchEndedError();
      }

      await this.dispatch({
        ...event,
        eventKeys: [emailReceivedEventKey(subscription.scheduleId)],
      });
    }
  }

  private async isSubscribed(subscription: EventSubscription) {
    try {
      await emailConnection.account(subscriptionHolder(subscription));

      return true;
    } catch (error) {
      if (error instanceof AccessRequiredError) {
        return false;
      }

      if (!(error instanceof ConnectionRevokedError)) {
        throw error;
      }

      const watch = await this.removeSubscription(subscription);

      if (watch === undefined) {
        throw new WatchEndedError();
      }

      this.watch = watch;

      return false;
    }
  }

  private async firstMatchingRule(email: IncomingEmail) {
    for (const rule of this.watch.rules) {
      if (await AutoDraftServices.shouldDraftReply(email, rule.filter)) {
        return rule;
      }
    }

    return undefined;
  }
}

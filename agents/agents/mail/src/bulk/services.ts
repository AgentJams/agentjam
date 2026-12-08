import { AgentDeclinedError } from "@agentjam/sdk";
import { randomUUID } from "node:crypto";
import type {
  MailAdapter,
  MailChange,
  MailMatch,
  MailMessageState,
  MailSearch,
} from "../mail/types.js";
import { chunksOf, sameLabel } from "../mail/utils.js";
import { BulkCommands } from "./commands.js";
import {
  BULK_CHUNK_SIZE,
  BULK_LIST_SIZE,
  BULK_PREVIEW_TTL_MS,
  BULK_SAMPLE_SIZE,
  MAX_BULK_MESSAGES,
} from "./constants.js";
import type {
  BulkContext,
  BulkCounts,
  BulkGrouping,
  BulkListing,
  BulkMatches,
  BulkOutcome,
  BulkPlanRecord,
  BulkPlanSummary,
  BulkPreview,
  BulkReadContext,
  BulkTally,
  BulkUndoOutcome,
} from "./types.js";
import {
  largestGroups,
  reversalOf,
  tallyGroups,
  toListed,
  toPlanSummary,
  toSample,
} from "./utils.js";

const threadCount = (matches: MailMatch[]) =>
  new Set(matches.map(({ threadId }) => threadId)).size;

/**
 * Runs a bulk request over every message a search matches, where a tool call reaches one page of them. A
 * request is a plan: a search in the provider's own syntax, and one change to make to each match. A plan is
 * previewed first, which changes nothing and stores the matches, then applied to exactly those matches, and
 * can be undone from the log each change is written to before it's made.
 */
class Services {
  public async matches(
    adapter: MailAdapter,
    search: MailSearch,
    signal: AbortSignal,
  ): Promise<BulkMatches> {
    const matchesById = new Map<string, MailMatch>();
    let pageToken: string | undefined;

    do {
      signal.throwIfAborted();

      const page = await adapter.searchPage(search, pageToken);

      for (const match of page.matches) {
        matchesById.set(match.id, match);
      }

      pageToken = page.nextPageToken;
    } while (pageToken !== undefined && matchesById.size < MAX_BULK_MESSAGES);

    return {
      matches: [...matchesById.values()].slice(0, MAX_BULK_MESSAGES),
      capped: pageToken !== undefined || matchesById.size > MAX_BULK_MESSAGES,
    };
  }

  /**
   * Dry-runs a plan: finds every message its search matches and stores them as the plan, changing nothing.
   *
   * Postcondition: the mailbox is untouched, and no label is created. When a message matched, the plan is
   * stored for its owner with the matches' ids, ready for `apply`.
   *
   * @param context The mailbox, the plan's owner, and the changes the task's skill may make.
   * @param search The search choosing the messages, in the provider's own syntax.
   * @param change The change to make to each match.
   * @return How many messages and threads matched, the newest and oldest of them, and the plan's id.
   * @throws {AgentDeclinedError} If the skill may not make the change, or it removes a label the mailbox lacks.
   */
  public async preview(
    context: BulkContext,
    search: MailSearch,
    change: MailChange,
  ): Promise<BulkPreview> {
    const { adapter, owner, signal } = context;

    this.assertAllowed(context, change);

    const createsLabels = await this.missingLabels(adapter, change);
    const { matches, capped } = await this.matches(adapter, search, signal);
    const ids = matches.map(({ id }) => id);

    const [newest, oldest] = await Promise.all([
      adapter.describeMessages(ids.slice(0, BULK_SAMPLE_SIZE)),
      adapter.describeMessages(
        ids.slice(BULK_SAMPLE_SIZE).slice(-BULK_SAMPLE_SIZE),
      ),
    ]);

    const report = {
      matched: matches.length,
      threads: threadCount(matches),
      capped,
      newest: newest.map(toSample),
      oldest: oldest.map(toSample),
      createsLabels,
    };

    if (matches.length === 0) {
      return { ...report, planId: undefined, expiresAt: undefined };
    }

    const planId = randomUUID();
    const previewedAt = new Date();

    await BulkCommands.create({
      ...owner,
      planId,
      query: search.query,
      folder: search.folder,
      change,
      messageIds: ids,
      previewedAt,
    });

    return {
      ...report,
      planId,
      expiresAt: new Date(previewedAt.getTime() + BULK_PREVIEW_TTL_MS),
    };
  }

  /**
   * Applies a previewed plan to exactly the messages its dry run matched.
   *
   * Precondition: the plan was previewed by the same owner on the same mailbox.
   *
   * Postcondition: every match that isn't a draft is the way the change leaves it, the plan is `applied`, and
   * its undo log holds what the change altered on each message. If the change fails partway the plan stays
   * `applying`, and `undo` reverses the part that was made.
   *
   * @param context The mailbox, the plan's owner, and the changes the task's skill may make.
   * @param planId The id `preview` returned.
   * @return How many messages were changed, were already that way, are drafts, or are gone.
   * @throws {AgentDeclinedError} If the owner has no such plan, it isn't fresh from a dry run, or the skill may not
   * make its change.
   */
  public async apply(
    context: BulkContext,
    planId: string,
  ): Promise<BulkOutcome> {
    const { adapter, owner, signal } = context;
    const previewed = await this.ownPlan(context, planId);

    if (
      previewed.status === "previewed" &&
      previewed.previewedAt.getTime() + BULK_PREVIEW_TTL_MS < Date.now()
    ) {
      throw new AgentDeclinedError(
        `The dry run of plan ${planId} is out of date, so preview the change again before applying it`,
      );
    }

    const plan = await BulkCommands.claim(
      owner,
      planId,
      ["previewed"],
      "applying",
    );

    if (plan === undefined) {
      throw new AgentDeclinedError(
        `Plan ${planId} is ${previewed.status}, and a plan is only applied once. ` +
          "Preview the change again to apply it to the emails that match now",
      );
    }

    const counts: BulkCounts = {
      changed: 0,
      unchanged: 0,
      drafts: 0,
      missing: 0,
    };

    for (const ids of chunksOf(plan.messageIds, BULK_CHUNK_SIZE)) {
      signal.throwIfAborted();

      const states = await adapter.describeMessages(ids);
      const changed = await this.changeLogged(adapter, plan, states);
      const drafts = states.filter(({ draft }) => draft).length;

      counts.changed += changed;
      counts.drafts += drafts;
      counts.unchanged += states.length - changed - drafts;
      counts.missing += ids.length - states.length;
    }

    await BulkCommands.finishApply(planId, counts);

    return { planId, ...counts };
  }

  public async undo(
    context: BulkContext,
    planId: string,
  ): Promise<BulkUndoOutcome> {
    const { adapter, owner, signal } = context;
    const applied = await this.ownPlan(context, planId);

    const plan = await BulkCommands.claim(
      owner,
      planId,
      ["applying", "applied", "undoing"],
      "undoing",
    );

    if (plan === undefined) {
      throw new AgentDeclinedError(
        applied.status === "undone"
          ? `Plan ${planId} was already undone`
          : `Plan ${planId} was never applied, so there is nothing to undo`,
      );
    }

    for (const reversals of chunksOf(plan.reversals, BULK_CHUNK_SIZE)) {
      signal.throwIfAborted();

      await adapter.restoreMessages(reversals);
    }

    await BulkCommands.finishUndo(planId);

    return { planId, restored: plan.reversals.length };
  }

  public async recent({ owner }: BulkContext): Promise<BulkPlanSummary[]> {
    const plans = await BulkCommands.recent(owner);

    return plans.map(toPlanSummary);
  }

  public async tally(
    { adapter, signal }: BulkReadContext,
    search: MailSearch,
    grouping?: BulkGrouping,
  ): Promise<BulkTally> {
    const { matches, capped } = await this.matches(adapter, search, signal);

    const groups =
      grouping === undefined
        ? []
        : tallyGroups(await this.states(adapter, matches, signal), grouping);

    return {
      matched: matches.length,
      threads: threadCount(matches),
      capped,
      groupCount: groups.length,
      groups: largestGroups(groups),
    };
  }

  public async list(
    { adapter, signal }: BulkReadContext,
    search: MailSearch,
  ): Promise<BulkListing> {
    const { matches, capped } = await this.matches(adapter, search, signal);

    const states = await this.states(
      adapter,
      matches.slice(0, BULK_LIST_SIZE),
      signal,
    );

    return {
      matched: matches.length,
      threads: threadCount(matches),
      capped,
      emails: states.map(toListed),
    };
  }

  public async states(
    adapter: MailAdapter,
    matches: MailMatch[],
    signal: AbortSignal,
  ) {
    const states: MailMessageState[] = [];

    for (const chunk of chunksOf(matches, BULK_CHUNK_SIZE)) {
      signal.throwIfAborted();

      states.push(
        ...(await adapter.describeMessages(chunk.map(({ id }) => id))),
      );
    }

    return states;
  }

  private async changeLogged(
    adapter: MailAdapter,
    { planId, change }: BulkPlanRecord,
    states: MailMessageState[],
  ) {
    const reversals = states.flatMap(
      (state) => reversalOf(change, state) ?? [],
    );

    const changing = new Set(reversals.map(({ messageId }) => messageId));

    // INVARIANT: a message's reversal is logged before the message is changed, so a change that fails
    // partway can always be undone.
    await BulkCommands.logReversals(planId, reversals);

    await adapter.changeMessages(
      states.filter(({ id }) => changing.has(id)),
      change,
    );

    return reversals.length;
  }

  private async ownPlan(context: BulkContext, planId: string) {
    const plan = await BulkCommands.find(context.owner, planId);

    if (plan === undefined) {
      throw new AgentDeclinedError(
        `There is no plan ${planId} for this mailbox. Preview the change to make one`,
      );
    }

    this.assertAllowed(context, plan.change);

    return plan;
  }

  private assertAllowed(
    { allowedActions }: BulkContext,
    { action }: MailChange,
  ) {
    if (!allowedActions.includes(action)) {
      throw new AgentDeclinedError(
        `This skill can't "${action}" emails in bulk. ` +
          (allowedActions.length === 0
            ? "It only reads the mailbox"
            : `Its bulk changes are: ${allowedActions.join(", ")}`),
      );
    }
  }

  private async missingLabels(adapter: MailAdapter, change: MailChange) {
    if (change.action !== "addLabels" && change.action !== "removeLabels") {
      return [];
    }

    const existing = await adapter.listLabels();

    const missing = change.labels.filter(
      (name) => !existing.some((label) => sameLabel(label, name)),
    );

    if (change.action === "removeLabels" && missing.length > 0) {
      throw new AgentDeclinedError(
        `The mailbox has no label named ${missing.map((name) => `"${name}"`).join(", ")}. ` +
          `Its labels are: ${existing.join(", ")}`,
      );
    }

    return missing;
  }
}

export const BulkServices = new Services();

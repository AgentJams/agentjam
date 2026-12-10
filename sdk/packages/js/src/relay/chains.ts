import { resolveChainPrincipal } from "../principals.js";
import type {
  ActionOrigin,
  ActionsEnvelope,
  CopiedAction,
  DelegatedTask,
  Envelope,
  EnvelopeDraft,
  ProposalAction,
  RecurEnvelope,
} from "../protocol.js";
import type { HeldWork } from "./grantBook.js";

type Stamped = EnvelopeDraft & { from: string };

type Draft<Type extends Stamped["type"]> = Extract<Stamped, { type: Type }>;

type TrackedAction = ProposalAction & { status: "pending" | "completed" };

type ReadyEnvelope = Extract<Envelope, { type: "connection.ready" }>;

type RecheckEnvelope = Extract<Envelope, { type: "connection.recheck" }>;

// Invariant: a link serves its parent's principal, its parent was recorded before it, `actions` holds every action
// the task waits on, its own and those copied from below, and `copies` the actions of the open tasks below it.
type Link = ActionOrigin & {
  principal: string;
  parent: Link | undefined;
  open: boolean;
  actions: TrackedAction[];
  copies: CopiedAction[];
};

/** The envelopes an action's completion sends up its chain, and the tasks and schedules it left waiting on nothing. */
export type Completion = {
  notices: Envelope[];
  done: ActionOrigin[];
};

const keyOf = (requester: string, id: string) => `${requester}/${id}`;

const originOf = ({ requester, taskId, executor }: Link): ActionOrigin => ({
  requester,
  taskId,
  executor,
});

const isFrom = (action: ProposalAction, origin: ActionOrigin | undefined) =>
  action.origin?.requester === origin?.requester &&
  action.origin?.taskId === origin?.taskId;

const isDone = ({ actions }: Link) =>
  actions.every(({ status }) => status === "completed");

const listAwaited = ({ actions }: Link) =>
  actions
    .filter(
      ({ kind, status, origin }) =>
        kind === "oauth" && status === "pending" && !origin,
    )
    .map(({ provider }) => provider);

/**
 * The chains of tasks delegated through a `MemoryRelay`: the human each task serves, and the actions of each
 * open task, copied onto every task above it so the requester at the top learns which accounts to connect.
 */
export class ChainBook {
  private readonly links = new Map<string, Link>();

  /** @param humans The email of the human behind each agent, by agent name, whose chains serve that human. */
  constructor(private readonly humans: ReadonlyMap<string, string>) {}

  /** Records a proposal under the parent it names, or as the start of a chain, and returns its principal. */
  public propose({ from, to, id, parent }: Draft<"task.propose">) {
    const above = parent && this.links.get(keyOf(parent.requester, parent.id));
    const link = this.links.get(keyOf(from, id)) ?? {
      requester: from,
      taskId: id,
      executor: to,
      principal:
        above?.principal ?? resolveChainPrincipal(this.humans.get(from), from),
      parent: above,
      open: true,
      actions: [],
      copies: [],
    };

    this.links.set(keyOf(from, id), link);

    return link.principal;
  }

  /** Records a schedule's run in its schedule's place in the chain. */
  public recur({ from, to, scheduleId, taskId }: RecurEnvelope) {
    const schedule = this.links.get(keyOf(from, scheduleId));
    if (!schedule || this.links.has(keyOf(from, taskId))) return;

    this.links.set(keyOf(from, taskId), {
      ...schedule,
      taskId,
      executor: to,
      open: true,
      actions: [],
      copies: [],
    });
  }

  public require({ to, replyTo, actions }: Draft<"task.require">) {
    return this.track(to, replyTo, (link) => {
      link.actions = actions.map((action) => ({
        ...action,
        status: "pending",
      }));
    });
  }

  /** Replaces the action for `provider` of a task whose executor lost access it needs. */
  public requireAccess({
    to,
    proposalId,
    provider,
    url,
    reason,
  }: Draft<"connection.required">) {
    return this.track(to, proposalId, (link) => {
      const kept = link.actions.filter(
        (action) => action.origin || action.provider !== provider,
      );

      link.actions = [
        ...kept,
        { kind: "oauth", provider, url, reason, status: "pending" },
      ];
    });
  }

  /** Completes a task's own action, then the copy of it on each task above, telling each one's requester. */
  public complete({ to, proposalId, provider }: Draft<"connection.ready">) {
    const link = this.links.get(keyOf(to, proposalId));
    const completion: Completion = { notices: [], done: [] };
    if (!link || !this.settle(link, provider, undefined)) return completion;

    const origin = originOf(link);
    completion.notices.push(...this.mirror(link));
    if (isDone(link)) completion.done.push(origin);

    for (const ancestor of this.listAncestors(link)) {
      if (!this.settle(ancestor, provider, origin)) continue;

      completion.notices.push(this.forward(ancestor, provider, origin));
      if (isDone(ancestor)) completion.done.push(originOf(ancestor));
    }

    return completion;
  }

  /** Lists the open tasks that the task `id` of `requester` delegated. */
  public listOpenChildren(requester: string, id: string): DelegatedTask[] {
    const parent = this.links.get(keyOf(requester, id));
    if (!parent) return [];

    return [...this.links.values()]
      .filter((link) => link.parent === parent && link.open)
      .map(({ executor, taskId }) => ({ to: executor, id: taskId }));
  }

  /** Finds the human the task or schedule `id` of `requester` serves through `executor`, and the providers whose own action it waits on. */
  public findWork(
    executor: string,
    { requester, id }: { requester: string; id: string },
  ): HeldWork | undefined {
    const link = this.links.get(keyOf(requester, id));
    if (link?.executor !== executor) return undefined;

    return { principal: link.principal, awaiting: listAwaited(link) };
  }

  /** Asks the executor of a task whose action for a provider completed to recheck its human's other open work still awaiting that provider. */
  public recheck({
    from,
    to,
    proposalId,
    provider,
  }: Draft<"connection.ready">): RecheckEnvelope[] {
    const ready = this.links.get(keyOf(to, proposalId));
    if (!ready) return [];

    const isSibling = (link: Link) =>
      link !== ready &&
      link.open &&
      link.executor === from &&
      link.principal === ready.principal &&
      listAwaited(link).includes(provider);

    return [...this.links.values()]
      .filter(isSibling)
      .map(({ requester, taskId, principal }) => ({
        type: "connection.recheck",
        id: crypto.randomUUID(),
        from: requester,
        to: from,
        proposalId: taskId,
        principal,
        provider,
      }));
  }

  public end(requester: string, id: string) {
    return this.track(requester, id, (link) => {
      link.open = false;
    });
  }

  private track(requester: string, id: string, change: (link: Link) => void) {
    const link = this.links.get(keyOf(requester, id));
    if (!link) return [];

    change(link);

    return this.mirror(link);
  }

  /** Completes the pending action for `provider` from `origin`, or the task's own one, and reports whether there was one. */
  private settle(
    link: Link,
    provider: string,
    origin: ActionOrigin | undefined,
  ) {
    const action = link.actions.find(
      (candidate) =>
        candidate.provider === provider &&
        candidate.status === "pending" &&
        isFrom(candidate, origin),
    );
    if (action) action.status = "completed";

    return action !== undefined;
  }

  private forward(
    { requester, taskId, executor }: Link,
    provider: string,
    origin: ActionOrigin,
  ): ReadyEnvelope {
    return {
      type: "connection.ready",
      id: crypto.randomUUID(),
      from: executor,
      to: requester,
      proposalId: taskId,
      provider,
      origin,
    };
  }

  /** Replaces the copies of a task's own actions on each task above it, returning the `task.actions` notice for each. */
  private mirror(link: Link): ActionsEnvelope[] {
    const own = link.actions.filter(({ origin }) => !origin);
    if (own.length === 0) return [];

    const origin = originOf(link);
    const copied = own.map(({ kind, provider, url, status, reason }) => ({
      kind,
      provider,
      url,
      status,
      origin,
      ...(reason === undefined ? {} : { reason }),
    }));

    return this.listAncestors(link).map((ancestor) => {
      const kept = ancestor.copies.filter((copy) => !isFrom(copy, origin));
      ancestor.copies = [...kept, ...(link.open ? copied : [])];

      return {
        type: "task.actions",
        id: crypto.randomUUID(),
        from: ancestor.executor,
        to: ancestor.requester,
        taskId: ancestor.taskId,
        actions: ancestor.copies,
      };
    });
  }

  private listAncestors(link: Link) {
    const ancestors: Link[] = [];
    for (let above = link.parent; above; above = above.parent) {
      ancestors.push(above);
    }

    return ancestors;
  }
}

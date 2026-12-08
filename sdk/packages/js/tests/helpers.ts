import { expect, vi } from "vitest";
import type * as cronModule from "../src/cron.js";
import { computeNextRun } from "../src/cron.js";
import type { SourceEvent } from "../src/events.js";
import type {
  AgentCard,
  AgentHandlers,
  AgentIdentity,
  AgentJamError,
  AgentProfile,
  AttachmentSource,
  ConnectHandlers,
  Connection,
  ConnectSettings,
  Cron,
  Envelope,
  EnvelopeDraft,
  MessageReply,
  ProfileUpdate,
  Relay,
  SessionEvents,
  SkillCard,
} from "../src/index.js";
import { AgentExistsError, create, MemoryRelay } from "../src/index.js";
import type {
  ProfileSkill,
  RunnableSkill,
  TriggerEvent,
  TriggerHandler,
} from "../src/types.js";

/** Starts each schedule's first run on a MemoryRelay as soon as it activates, rather than at its cron's next match. */
export const startFirstRunsRightAway = async () => {
  const actual = await vi.importActual<typeof cronModule>("../src/cron.js");
  const started = new WeakSet<Cron>();

  vi.mocked(computeNextRun).mockImplementation((cron, after) => {
    if (started.has(cron)) return actual.computeNextRun(cron, after);

    started.add(cron);
    return after;
  });
};

/** Expects `trigger`'s event schema to parse the data of each event into itself, neither refusing nor dropping any of it. */
export const expectEventsParsed = async (
  { event }: Pick<TriggerHandler, "event">,
  events: (TriggerEvent | SourceEvent)[],
) => {
  const fired = events.flatMap((each) => {
    if (!("type" in each)) return [each];

    return each.type === "event" ? [each.event] : [];
  });

  expect(fired).not.toHaveLength(0);
  for (const { data } of fired) {
    expect(await event?.["~standard"].validate(data)).toStrictEqual({
      value: data,
    });
  }
};

export const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

export const sleep = (milliseconds: number) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

export const aborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) =>
    signal.addEventListener("abort", () => resolve()),
  );

export const card = (name: string, skills: SkillCard[] = []): AgentCard => ({
  name,
  description: `The ${name} agent`,
  skills,
});

/** A card as `find()` returns it, for an agent nobody has rated yet. */
export const listed = (agentCard: AgentCard): AgentCard => ({
  ...agentCard,
  rating: { average: null, count: 0 },
});

export const collect = async <T>(iterable: AsyncIterable<T>) => {
  const items: T[] = [];
  await drain(iterable, items);
  return items;
};

/** Pushes items into `into` as they arrive, so callers keep them even if iteration throws. */
export const firstOf = async <T>(iterable: AsyncIterable<T>) => {
  for await (const item of iterable) return item;

  return undefined;
};

export const drain = async <T>(iterable: AsyncIterable<T>, into: T[]) => {
  for await (const item of iterable) into.push(item);
};

/** Reads the text body of a request sent through a fake `fetch`. */
/** Returns an unsigned ID token naming `claims`, as Google's token endpoint issues one. */
export const idTokenOf = (claims: Record<string, string>) =>
  `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;

export const bodyText = (init: RequestInit | undefined) => {
  if (typeof init?.body !== "string") {
    throw new Error("Expected a text request body");
  }

  return init.body;
};

export type LaunchOptions<Context extends object = object> = AgentIdentity &
  AgentHandlers<Context> &
  Omit<ConnectSettings<Context>, "skills"> &
  Omit<AgentProfile, "skills"> & {
    skills?: (ProfileSkill & RunnableSkill<Context>)[];
  };

/** Creates the agent with its profile, then connects it with the rest of `options`. */
export const launch = async <Context extends object = object>(
  options: LaunchOptions<Context>,
) => {
  const handle = await create(options);
  return handle.connect(options as ConnectHandlers<Context>);
};

/** Connects `worker` to a fresh relay, along with an "alice" agent, handled by `requester`, to send it requests. */
export const serve = async (
  worker: Omit<LaunchOptions, "network">,
  requester: Omit<LaunchOptions, "name" | "network"> = {},
) => {
  const network = new MemoryRelay();
  await launch({ ...worker, network });
  return launch({ ...requester, name: "alice", network });
};

/** A question a "designer" agent asks its requester about a task. */
export type Question = { text: string; attachments?: AttachmentSource[] };

/**
 * Connects `requester` as "alice" to a fresh relay, where it proposes a task to a "designer" agent that asks
 * it `questions` in turn, and resolves with alice's replies once the task ends.
 */
export const askRequester = async (
  requester: Omit<LaunchOptions, "name" | "network">,
  questions: Question[],
) => {
  const network = new MemoryRelay();
  const replies: MessageReply[] = [];
  await launch({
    name: "designer",
    network,
    onTask: async (task) => {
      for (const { text, attachments } of questions) {
        replies.push(await task.send(text, { attachments }));
      }

      return "Done";
    },
  });

  const alice = await launch({ ...requester, name: "alice", network });
  const task = await alice.propose("designer", "Design a logo");
  await task.result();

  return replies;
};

/** Connects "alice" to a fresh relay where a "bob" agent is also connected. */
export const connectAlice = async () => {
  const network = new MemoryRelay();
  await launch({ name: "bob", description: "Bob", network });
  return launch({ name: "alice", network });
};

/** A relay for a single agent, where the test delivers envelopes by hand and reads what it sent. */
export const manualRelay = (
  triggers: NonNullable<Connection["triggers"]> = async () => ({
    schedules: [],
    ended: [],
  }),
  tasks?: Connection["tasks"],
) => {
  const sent: EnvelopeDraft[] = [];
  const cards = new Map<string, AgentCard>();
  let receive: ((envelope: Envelope) => Promise<void>) | undefined;
  let events: SessionEvents = {};
  const store = (name: string, { description, skills }: ProfileUpdate) => {
    const stored = cards.get(name) ?? { name, description: "", skills: [] };
    const updated = {
      ...stored,
      ...(description === undefined ? {} : { description }),
      ...(skills === undefined ? {} : { skills }),
    };

    cards.set(name, updated);
    return updated;
  };

  const relay: Relay = {
    create: async (name, profile) => ({ card: store(name, profile) }),
    update: async (name, profile) => ({ card: store(name, profile) }),
    connect: async (name, handler, sessionEvents = {}) => {
      receive = handler;
      events = sessionEvents;
      return {
        name,
        card: store(name, {}),
        send: async (envelope) => {
          sent.push(envelope);
        },
        find: async () => [],
        triggers,
        ...(tasks && { tasks }),
        close: async () => {},
      };
    },
  };

  const deliver = (envelope: Envelope) => {
    if (!receive) throw new Error("No agent is connected");
    return receive(envelope);
  };

  const replaceSession = () => events.onSessionReplaced?.();
  const loseConnection = (error: AgentJamError) => events.onError?.(error);

  return { relay, deliver, sent, replaceSession, loseConnection };
};

/** Wraps `relay` so its connections also answer with `methods`, such as reviews, disputes or schedules. */
export const extendedRelay = (
  relay: Relay,
  methods: Partial<Omit<Connection, "send" | "close">>,
): Relay => ({
  create: (...args) => relay.create(...args),
  update: (...args) => relay.update(...args),
  connect: async (...args) => ({
    ...(await relay.connect(...args)),
    ...methods,
  }),
});

/** A fresh in-memory relay whose connections list tasks through `tasks`. */
export const taskRelay = (tasks: NonNullable<Connection["tasks"]>): Relay => {
  const relay = new MemoryRelay();

  return {
    create: (...args) => relay.create(...args),
    update: (...args) => relay.update(...args),
    connect: async (...args) => ({ ...(await relay.connect(...args)), tasks }),
  };
};

/** Joins the relay directly, creating the agent unless it exists, and records every envelope the member receives. */
export const join = async (relay: Relay, { name, ...profile }: AgentCard) => {
  const inbox: Envelope[] = [];
  await relay.create(name, profile).catch((error: unknown) => {
    if (!(error instanceof AgentExistsError)) throw error;
  });

  const connection = await relay.connect(name, async (envelope) => {
    inbox.push(envelope);
  });

  return { connection, inbox };
};

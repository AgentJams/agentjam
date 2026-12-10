import { Buffer } from "node:buffer";
import { readRange } from "../content.js";
import {
  AgentExistsError,
  AgentJamError,
  AgentNotFoundError,
  InvalidInputError,
  MessagesNotAcceptedError,
  SkillRequiredError,
} from "../errors.js";
import { inputProblem } from "../inputs.js";
import type {
  AttachmentRef,
  ConnectedAccount,
  Envelope,
  FileRef,
  RecurEnvelope,
  TaskRecapRef,
} from "../protocol.js";
import {
  assertSkillCards,
  describeMissingSkill,
  findProposalProblem,
  listOfferedFiles,
  listVisibleSkills,
} from "../skillChecks.js";
import type {
  AgentCard,
  AgentQuery,
  Message,
  ProfileUpdate,
  StoredAgent,
} from "../types.js";
import { ChainBook } from "./chains.js";
import type { RevocationNotice } from "./grantBook.js";
import { GrantBook } from "./grantBook.js";
import { TaskHistory } from "./history.js";
import type {
  Connection,
  CredentialChannel,
  Relay,
  SessionEvents,
  SessionOptions,
} from "./relay.js";
import type { Started } from "./resumes.js";
import { ResumeLedger } from "./resumes.js";
import { RevisionLedger } from "./revisions.js";
import { ScheduleBook } from "./schedules.js";
import type { SecretStub } from "./secrets.js";
import { constructStubChannel } from "./secrets.js";
import type { Member, PeerStamped, Stamped } from "./sessions.js";
import { conversationKey, requestKey, SessionBook } from "./sessions.js";
import type { StartedSubscription } from "./subscriptions.js";
import { SubscriptionBook } from "./subscriptions.js";
import { TextLedger } from "./texts.js";
import type { UploadSource } from "./uploads.js";
import { defaultMimeType, isSized } from "./uploads.js";

type Proposed = Extract<PeerStamped, { type: "task.propose" }>;

type Verdict = Extract<
  Stamped,
  { type: "task.accept" | "task.require" | "task.reject" | "error" }
>;

type LinkedFile = Required<Omit<AttachmentRef, "source">>;

/** An envelope as the relay delivers it, and the subscription it starts, if any. */
type Stamping = {
  routed: PeerStamped;
  started?: StartedSubscription | undefined;
};

/** Options for a `MemoryRelay`. */
export type MemoryRelayOptions = {
  /** Stand-ins for the credentials of secret connections, by provider, which tasks reach through `connectionFetch()`. */
  secrets?: Record<string, SecretStub>;
  /** The email of the human behind each agent, by agent name, which the chains that agent starts carry as `principal` instead of `guest:<agent>`. */
  humans?: Record<string, string>;
};

const roundTrip = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const matches = (card: AgentCard, { skill, query }: AgentQuery) => {
  const text = [
    card.name,
    card.description,
    ...card.skills.flatMap((cardSkill) => [
      cardSkill.name,
      cardSkill.description,
    ]),
  ]
    .join(" ")
    .toLowerCase();

  return (
    (!skill || card.skills.some((cardSkill) => cardSkill.name === skill)) &&
    (!query || text.includes(query.toLowerCase()))
  );
};

/** Merges a follow-up's input over its earlier task's, when both call for the same skill, so it names only what changes. */
const reuseInput = (
  proposal: Proposed,
  previous: TaskRecapRef | undefined,
): Proposed =>
  previous?.input !== undefined && previous.skill === proposal.skill
    ? { ...proposal, input: { ...previous.input, ...proposal.input } }
    : proposal;

/**
 * Throws what the network fails a proposal with before its executor sees it, which never fails a preparation.
 *
 * @throws {SkillRequiredError} If it names no skill of an agent that charges for any of them.
 * @throws {InvalidInputError} If its input doesn't suit its skill's input schema.
 */
const assertProposable = (
  card: AgentCard,
  { from, skill, input, prepare }: Proposed,
) => {
  if (prepare) return;

  const skills = listVisibleSkills(card, from);
  if (skill === undefined && skills.some(({ price }) => price !== undefined)) {
    throw new SkillRequiredError(
      card.name,
      describeMissingSkill(card.name, skills),
    );
  }

  const problem = inputProblem(
    input,
    skills.find(({ name }) => name === skill),
  );
  if (problem) throw new InvalidInputError(card.name, problem);
};

const isVerdict = (envelope: Stamped): envelope is Verdict =>
  envelope.type === "task.accept" ||
  envelope.type === "task.require" ||
  envelope.type === "task.reject" ||
  envelope.type === "error";

const isAttaching = (
  envelope: Stamped,
): envelope is Extract<Stamped, { attachments?: AttachmentRef[] }> & {
  attachments: AttachmentRef[];
} =>
  (envelope.type === "task.propose" ||
    envelope.type === "message" ||
    envelope.type === "reply") &&
  envelope.attachments !== undefined;

const keyOf = (agent: string, id: string) => `${agent}/${id}`;

const readUpload = async (source: UploadSource) => {
  if (isSized(source)) {
    const blob = await readRange(source, 0, source.size);

    return Buffer.from(await blob.arrayBuffer());
  }

  const pieces: Uint8Array[] = [];
  for await (const piece of source.stream) pieces.push(piece);

  return Buffer.concat(pieces);
};

const missing = (name: string) =>
  new AgentJamError(`No agent named "${name}" exists. Create it with create()`);

/**
 * An in-process relay for tests and local prototypes whose agents all trust each other. Envelopes are
 * delivered asynchronously and round-tripped through JSON while their recipient is connected, and
 * nothing is kept for an agent that isn't. An agent may connect many sessions, and each piece of work
 * stays with the session it went to, so a task whose requester's session left keeps running unheard,
 * except that a resumable task whose executor's session drains or closes moves to the executor's next
 * session, as on the network. Uploads stay in memory and reach their recipients as data URLs, as do the
 * received files agents forward, secret connections reach the stubs in `secrets`, and OAuth connections
 * keep their grants in the relay's memory, shared by every session of their agent. Schedules run on
 * their cron or trigger until either agent has no session left, as do the subscriptions completed tasks
 * start, and the actions of a delegated task are copied up its chain. Like the network, it rejects a
 * proposal its executor's card rules out before the executor sees it, including one naming no skill to
 * an agent that prices any and input its skill's schema doesn't accept, refuses text past the network's
 * caps on a text artifact and on a task's text, refuses messages to a session connected without
 * `onMessage`, leaves an agent's private skills out of what other agents find, recaps an ended
 * one-off task for the follow-ups that name it, and keeps the tasks and schedule runs that
 * `listHistory()`, `recallTask()` and `lastRun()` read.
 *
 * Every task runs for free and every agent is public. There are no reviews, disputes, task lists or
 * schedule follow-ups.
 */
export class MemoryRelay implements Relay {
  private readonly profiles = new Map<string, AgentCard>();
  private readonly sessions = new SessionBook();
  private readonly conversations = new Map<string, Message[]>();
  private readonly unanswered = new Map<string, Message>();
  private readonly chains: ChainBook;
  private readonly revisions = new RevisionLedger();
  private readonly resumes = new ResumeLedger();
  private readonly taskHistory = new TaskHistory();
  private readonly texts = new TextLedger();
  private readonly subscriptions = new SubscriptionBook();
  private readonly uploads = new Map<string, LinkedFile>();
  private readonly files = new Map<string, LinkedFile>();
  private readonly secrets: CredentialChannel;
  private readonly grants = new GrantBook(
    (executor, holder) => this.chains.findWork(executor, holder),
    (executor, notice) => this.deliverRevocation(executor, notice),
  );
  private readonly accounts = new Map<string, ConnectedAccount[]>();
  private readonly book = new ScheduleBook((recipient, envelope) => {
    if (envelope.type === "task.recur") this.deliverRun(envelope, recipient);
    else this.deliverTo(envelope, recipient);
  });

  /**
   * Creates an empty relay.
   *
   * @param options Stand-ins for the credentials of secret connections, and the humans behind agents.
   */
  constructor({ secrets = {}, humans = {} }: MemoryRelayOptions = {}) {
    this.secrets = constructStubChannel(secrets);
    this.chains = new ChainBook(new Map(Object.entries(humans)));
  }

  public async create(
    name: string,
    { description = "", skills = [] }: ProfileUpdate,
  ): Promise<StoredAgent> {
    if (this.profiles.has(name)) {
      throw new AgentExistsError(`An agent named "${name}" already exists`);
    }

    assertSkillCards(skills);
    const card = roundTrip({ name, description, skills });
    this.profiles.set(name, card);
    return { card: roundTrip(card) };
  }

  public async update(
    name: string,
    { description, skills }: ProfileUpdate,
  ): Promise<StoredAgent> {
    if (skills) assertSkillCards(skills);

    const updated = roundTrip({
      ...this.profileOf(name),
      ...(description === undefined ? {} : { description }),
      ...(skills === undefined ? {} : { skills }),
    });
    this.profiles.set(name, updated);
    return { card: roundTrip(updated) };
  }

  public async connect(
    name: string,
    receive: (envelope: Envelope) => Promise<void>,
    _events?: SessionEvents,
    { instanceId, messages = true }: SessionOptions = {},
  ): Promise<Connection> {
    if (!this.profiles.has(name)) throw missing(name);

    const member: Member = { name, instanceId, messages, receive };
    const profile = () => roundTrip(this.profileOf(name));
    const assertOpen = () => {
      if (!this.sessions.isLive(member)) {
        throw new AgentJamError(`The connection for "${name}" is closed`);
      }
    };

    this.sessions.join(member);
    this.resumeOn(member);

    return {
      name,
      get card() {
        return profile();
      },
      send: async (envelope) => {
        assertOpen();
        this.route(this.linkUploads({ ...envelope, from: name }), member);
      },
      find: async (query) => this.find(query, name),
      upload: async (source) => {
        assertOpen();
        return this.storeUpload(name, source);
      },
      credentials: { ...this.secrets, oauth: this.grants.channelFor(name) },
      recall: async (task) => roundTrip(this.taskHistory.recall(name, task)),
      readText: async (text) => this.taskHistory.readText(name, text),
      history: async (anchor, query) =>
        this.taskHistory.listPage(name, anchor, query),
      close: async () => {
        if (this.sessions.isLive(member)) this.leave(member);
      },
    };
  }

  /**
   * Returns the accounts the executor connected for a task or schedule, in the order it reported them ready.
   *
   * @param requester The agent that proposed the work.
   * @param id The task's or schedule's id.
   * @returns The accounts, each with the provider it's of.
   */
  public accountsOf(requester: string, id: string): ConnectedAccount[] {
    return roundTrip(this.accounts.get(keyOf(requester, id)) ?? []);
  }

  /**
   * Delivers an envelope the relay sends itself to the session of `name` its work is bound to.
   *
   * @internal
   */
  protected deliverTo(envelope: Envelope, name: string) {
    const recipient = this.sessions.findRecipient(envelope, name);
    if (!recipient) return undefined;

    this.sessions.track(envelope, recipient);
    this.deliver(envelope, recipient);

    return recipient;
  }

  private async storeUpload(agent: string, source: UploadSource) {
    const uploadId = crypto.randomUUID();
    const mimeType = source.type || defaultMimeType;
    const bytes = await readUpload(source);

    this.uploads.set(keyOf(agent, uploadId), {
      attachmentId: uploadId,
      name: source.name,
      mimeType,
      size: bytes.byteLength,
      url: `data:${mimeType};base64,${bytes.toString("base64")}`,
    });

    return uploadId;
  }

  /**
   * Links the uploads and forwarded files a proposal, message or reply attaches or a file artifact names, each as a
   * data URL, keeping each linked file for later forwards.
   */
  private linkUploads(envelope: Stamped): Stamped {
    if (envelope.type === "task.artifact" && envelope.uploadId) {
      const upload = this.findUpload(envelope.from, envelope.uploadId);
      this.files.set(keyOf("artifact", envelope.artifactId), {
        ...upload,
        attachmentId: envelope.artifactId,
        name: envelope.name ?? upload.name,
        mimeType: envelope.mimeType ?? upload.mimeType,
      });

      return { ...envelope, url: upload.url, size: upload.size };
    }

    if (!isAttaching(envelope)) return envelope;

    const attachments = envelope.attachments.map((ref) =>
      this.linkAttachment(envelope.from, ref),
    );

    return { ...envelope, attachments };
  }

  private linkAttachment(
    agent: string,
    { attachmentId, source, name, mimeType }: AttachmentRef,
  ) {
    const linked: LinkedFile = source
      ? {
          ...this.findFile(source),
          attachmentId,
          ...(name === undefined ? {} : { name }),
          ...(mimeType === undefined ? {} : { mimeType }),
        }
      : this.findUpload(agent, attachmentId);

    this.files.set(keyOf("attachment", attachmentId), linked);

    return linked;
  }

  private findUpload(agent: string, uploadId: string) {
    const upload = this.uploads.get(keyOf(agent, uploadId));
    if (!upload) throw new AgentJamError(`No upload ${uploadId} by ${agent}`);

    return upload;
  }

  private findFile({ kind, id, taskId }: FileRef) {
    const file = this.files.get(keyOf(kind, id));
    if (!file) throw new AgentJamError(`No ${kind} ${id} of task ${taskId}`);

    return file;
  }

  private profileOf(name: string) {
    const card = this.profiles.get(name);
    if (!card) throw missing(name);

    return card;
  }

  private leave(member: Member) {
    const { name } = member;
    for (const { requester, id } of this.resumes.release(member)) {
      this.sessions.hold(requester, id);
    }

    const abandoned = this.sessions.leave(member);
    if (!this.sessions.isConnected(name)) this.book.leave(name);

    const heir = this.sessions.findSession(name);
    if (heir) this.resumeOn(heir);

    for (const [peer, ids] of abandoned) {
      this.deliver(
        {
          type: "disconnect",
          id: crypto.randomUUID(),
          from: name,
          to: peer.name,
          abandoned: ids,
        },
        peer,
      );
    }
  }

  private route(envelope: Stamped, sender: Member) {
    this.resumes.assertCurrent(envelope, sender);
    if (envelope.type === "session.drain") return this.drain(sender);
    if (
      envelope.type === "collect" ||
      envelope.type === "task.reattach" ||
      envelope.type === "task.cost" ||
      envelope.type === "trigger.stopped"
    ) {
      return;
    }

    if (envelope.type === "trigger.fire") return this.book.trigger(envelope);
    if (envelope.type === "trigger.subscribe") {
      return this.book.subscribe(envelope);
    }
    if (envelope.type === "trigger.dispatch") {
      return this.book.dispatch(envelope);
    }

    this.routeToPeer(envelope, sender);
  }

  private routeToPeer(sent: PeerStamped, sender: Member) {
    if (sent.type === "task.propose" && sent.then) {
      throw new AgentJamError(
        "MemoryRelay doesn't run schedule follow-ups, so propose the schedule without then",
      );
    }

    if (sent.type === "task.artifact") this.texts.count(sent);

    const recipient = this.sessions.findRecipient(sent, sent.to, sender);
    if (!recipient) throw new AgentNotFoundError(sent.to);

    const previous =
      sent.type === "task.propose" ? this.recapFollowed(sent) : undefined;
    const envelope =
      sent.type === "task.propose" ? reuseInput(sent, previous) : sent;

    if (envelope.type === "task.propose") {
      const card = this.profileOf(envelope.to);
      const problem = findProposalProblem(
        card,
        envelope,
        listOfferedFiles({ ...envelope, previous }),
      );
      if (problem) return this.refuse(envelope, problem, sender);

      assertProposable(card, envelope);
    }

    if (envelope.type === "message") {
      if (!recipient.messages) throw new MessagesNotAcceptedError(envelope.to);

      return this.deliverMessage(envelope, recipient, sender);
    }

    if (envelope.type === "reply") this.record(envelope);
    if (envelope.type === "error") {
      this.unanswered.delete(requestKey(envelope.to, envelope.replyTo));
    }

    const { routed, started } = this.stamp(envelope, previous);

    if (routed.type === "task.propose" && this.isResumable(routed)) {
      this.resumes.start(routed, recipient);
    }
    this.observe(routed, previous);
    this.sessions.track(routed, recipient, sender);
    this.deliver(this.revisions.revise(routed), recipient);
    if (isVerdict(routed)) this.book.respond(routed);
    if (routed.type === "connection.ready") this.completeAction(routed);
    if (started) this.startSubscription(started);
  }

  /** Stops sending a session new work, and marks the resumable tasks it runs to move to the next session to connect. */
  private drain(member: Member) {
    this.sessions.drain(member);
    this.resumes.release(member);
  }

  /** Moves the resumable tasks and runs waiting for another session of `member`'s agent to it, each as its next attempt. */
  private resumeOn(member: Member) {
    for (const { requester, id, envelope } of this.resumes.claim(member)) {
      const children = this.chains.listOpenChildren(requester, id);

      for (const child of children) {
        this.sessions.rebind(member.name, child.id, "requester", member);
      }
      this.sessions.rebind(requester, id, "executor", member);
      this.revisions.end(requester, id);
      this.deliver(
        { ...envelope, ...(children.length > 0 && { children }) },
        member,
      );
    }
  }

  /** Delivers a schedule's run, following it to move once its executor's session leaves if its skill is resumable. */
  private deliverRun(run: RecurEnvelope, recipient: string) {
    this.chains.recur(run);
    this.taskHistory.recur(run);

    const member = this.deliverTo(run, recipient);
    if (member && recipient === run.to && this.isResumable(run)) {
      this.resumes.start(run, member);
    }
  }

  private isResumable(started: Started) {
    const { to, skill } = started;
    const card = this.profileOf(to).skills.find(({ name }) => name === skill);
    if (card?.resumable !== true) return false;

    return (
      started.type === "task.recur" ||
      (!started.cron && !started.trigger && !started.prepare)
    );
  }

  /** Rejects a proposal on its executor's behalf, as the network does for one its card rules out. */
  private refuse(
    { id, from, to }: Extract<Stamped, { type: "task.propose" }>,
    reason: string,
    sender: Member,
  ) {
    this.deliver(
      {
        type: "task.reject",
        id: crypto.randomUUID(),
        from: to,
        to: from,
        replyTo: id,
        reason,
      },
      sender,
    );
  }

  /**
   * Recaps the ended task a proposal follows up on, when its requester proposed it to the same executor.
   *
   * @internal
   */
  protected recapFollowed(proposal: Proposed): TaskRecapRef | undefined {
    return this.taskHistory.recapFollowed(proposal);
  }

  /** Adds what the relay sets on an envelope before delivering it, and checks the subscription a completion starts. */
  private stamp(
    envelope: PeerStamped,
    previous: TaskRecapRef | undefined,
  ): Stamping {
    if (envelope.type === "task.propose") {
      const principal = this.chains.propose(envelope);

      return {
        routed: { ...envelope, principal, ...(previous && { previous }) },
      };
    }

    if (envelope.type !== "task.complete") return { routed: envelope };

    const { completion, started } = this.subscriptions.complete(
      envelope,
      this.profileOf(envelope.from),
    );

    return { routed: completion, started };
  }

  private startSubscription({ taskId, ...schedule }: StartedSubscription) {
    const { requester, id } = schedule;
    this.grants.handOver({ requester, id: taskId }, { requester, id });
    this.sessions.bindStarted(requester, taskId, id);
    this.book.start(schedule);
  }

  private observe(envelope: PeerStamped, previous: TaskRecapRef | undefined) {
    switch (envelope.type) {
      case "task.propose":
        this.subscriptions.propose(envelope);
        this.taskHistory.propose(envelope, previous);
        return this.book.propose(envelope);

      case "task.require":
        return this.deliverAll(this.chains.require(envelope));

      case "connection.required":
        return this.deliverAll(this.chains.requireAccess(envelope));

      case "task.accept":
        this.resumes.accept(envelope.to, envelope.replyTo);
        this.taskHistory.start(envelope.to, envelope.replyTo);
        return this.revisions.end(envelope.to, envelope.replyTo);

      case "task.reject":
      case "error":
        this.taskHistory.forget(envelope.to, envelope.replyTo);
        return this.endWork(envelope.to, envelope.replyTo);

      case "task.complete":
        this.taskHistory.end(envelope.to, envelope.taskId, "completed");
        return this.endWork(envelope.to, envelope.taskId);

      case "task.fail":
        this.taskHistory.end(
          envelope.to,
          envelope.taskId,
          "failed",
          envelope.error,
        );
        return this.endWork(envelope.to, envelope.taskId);

      case "task.cancel":
        this.taskHistory.end(envelope.from, envelope.taskId, "canceled");
        return this.endWork(envelope.from, envelope.taskId);

      case "task.update":
        return this.taskHistory.update(envelope);

      case "task.artifact":
        return this.taskHistory.deliver(envelope);

      case "task.commit":
        return this.resumes.commit(envelope.to, envelope.taskId);

      case "schedule.end":
        return this.book.end(envelope);

      case "message":
      case "reply":
      case "task.budget":
      case "task.actions":
      case "task.recur":
      case "disconnect":
      case "schedule.start":
      case "schedule.handover":
      case "trigger.failed":
      case "schedule.followup":
      case "connection.stored":
      case "connection.relink":
      case "connection.recheck":
        return;

      case "connection.revoked":
        return this.endRevoked(envelope);

      case "connection.ready":
        return this.recordAccount(envelope);

      default: {
        const unknown: never = envelope;
        throw new AgentJamError(
          `Unknown envelope type: ${JSON.stringify(unknown)}`,
        );
      }
    }
  }

  /** Completes an action up its chain, starting each schedule it left waiting on nothing, then rechecks the human's other work awaiting it. */
  private completeAction(
    ready: Extract<Stamped, { type: "connection.ready" }>,
  ) {
    const { notices, done } = this.chains.complete(ready);
    this.deliverAll(notices);
    for (const { requester, taskId } of done) {
      this.book.activate(requester, taskId);
    }

    this.deliverAll(this.chains.recheck(ready));
  }

  /** Ends the requester's tasks and schedules among the holders of a grant its executor lost. */
  private endRevoked({
    from,
    to,
    holders = [],
    reason = "The executor lost access to an account the work needs",
  }: Extract<Stamped, { type: "connection.revoked" }>) {
    for (const { id } of holders.filter((held) => held.requester === to)) {
      if (this.book.revoke(to, id, reason)) continue;

      const routing = { taskId: id, code: "connection_revoked" } as const;
      this.endWork(to, id);
      this.deliverTo(
        {
          ...routing,
          type: "task.fail",
          id: crypto.randomUUID(),
          from,
          to,
          error: reason,
        },
        to,
      );
      this.deliverTo(
        {
          ...routing,
          type: "task.cancel",
          id: crypto.randomUUID(),
          from: to,
          to: from,
          reason,
        },
        from,
      );
    }
  }

  /** Tells each live session of `executor` that a grant its work held was revoked, as the network does. */
  private deliverRevocation(executor: string, notice: RevocationNotice) {
    for (const member of this.sessions.listSessions(executor)) {
      this.deliver(
        {
          ...notice,
          type: "connection.revoked",
          id: crypto.randomUUID(),
          from: executor,
          to: executor,
        },
        member,
      );
    }
  }

  private recordAccount({
    to,
    proposalId,
    account,
  }: Extract<Stamped, { type: "connection.ready" }>) {
    if (!account) return;

    const key = keyOf(to, proposalId);
    this.accounts.set(key, [...(this.accounts.get(key) ?? []), account]);
  }

  private endWork(requester: string, id: string) {
    this.texts.end(requester, id);
    this.revisions.end(requester, id);
    this.resumes.end(requester, id);
    this.deliverAll(this.chains.end(requester, id));
  }

  private deliverMessage(
    envelope: Extract<Stamped, { type: "message" }>,
    recipient: Member,
    sender: Member,
  ) {
    const { id, from, to, conversationId, text } = envelope;
    const history = this.findConversation(from, to, conversationId);

    if (!history.some((turn) => turn.id === id)) {
      this.unanswered.set(requestKey(from, id), {
        id,
        from,
        to,
        conversationId,
        text,
      });
    }

    this.sessions.track(envelope, recipient, sender);
    this.deliver({ ...envelope, history }, recipient);
  }

  private record(reply: Extract<Stamped, { type: "reply" }>) {
    const request = requestKey(reply.to, reply.replyTo);
    const message = this.unanswered.get(request);
    if (!message) return;

    this.unanswered.delete(request);
    this.findConversation(
      message.from,
      message.to,
      message.conversationId,
    ).push(message, {
      id: reply.id,
      from: reply.from,
      to: reply.to,
      conversationId: message.conversationId,
      text: reply.text,
    });
  }

  private findConversation(
    first: string,
    second: string,
    conversationId: string,
  ) {
    const id = conversationKey(first, second, conversationId);
    const turns = this.conversations.get(id) ?? [];
    this.conversations.set(id, turns);
    return turns;
  }

  private deliverAll(envelopes: Envelope[]) {
    for (const envelope of envelopes) this.deliverTo(envelope, envelope.to);
  }

  private deliver(envelope: Envelope | Stamped, recipient: Member) {
    const wire = JSON.stringify(envelope);
    queueMicrotask(() => {
      if (!this.sessions.isLive(recipient)) return;

      void recipient.receive(JSON.parse(wire) as Envelope);
    });
  }

  private find(query: AgentQuery, viewer: string) {
    return this.sessions
      .listNames()
      .map((name) => this.profileOf(name))
      .map((card) => ({ ...card, skills: listVisibleSkills(card, viewer) }))
      .filter((card) => matches(card, query))
      .map((card) => roundTrip(card));
  }
}

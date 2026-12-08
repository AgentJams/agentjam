import { AgentDeclinedError, artifact, type IncomingTask } from "@agentjam/sdk";
import type { MailAdapter } from "../mail/types.js";
import {
  EMAILS_ARTIFACT_KEY,
  EMAILS_ARTIFACT_NAME,
  MAX_SENT_PER_TASK,
} from "./constants.js";
import type { DraftFields, WrittenEmail } from "./types.js";
import { oneLine } from "./utils.js";

class Services {
  private readonly commits = new WeakMap<IncomingTask, Promise<void>>();
  private readonly sendsReserved = new WeakMap<IncomingTask, number>();

  private readonly written = new WeakMap<
    IncomingTask,
    Map<string, WrittenEmail>
  >();

  private readonly deliveries = new WeakMap<IncomingTask, Promise<void>>();

  public async saveDraft(
    task: IncomingTask,
    adapter: MailAdapter,
    fields: DraftFields,
  ) {
    const { id, ...draft } = await adapter.readDraft(
      await this.save(adapter, fields),
    );

    return this.record(task, id, {
      status: "drafted",
      draftId: id,
      ...draft,
      body: fields.body,
    });
  }

  public async sendEmail(
    task: IncomingTask,
    adapter: MailAdapter,
    fields: DraftFields,
  ) {
    if (fields.threadId === undefined && fields.to.length === 0) {
      throw new AgentDeclinedError(
        "A new email needs at least one recipient in `to`",
      );
    }

    return this.sending(task, async () =>
      this.sendSaved(
        task,
        adapter,
        await this.save(adapter, fields),
        fields.body,
      ),
    );
  }

  public async sendDraft(
    task: IncomingTask,
    adapter: MailAdapter,
    draftId: string,
  ) {
    return this.sending(task, async () =>
      this.sendSaved(task, adapter, draftId),
    );
  }

  private save(
    adapter: MailAdapter,
    { to, subject, body, threadId }: DraftFields,
  ) {
    // INVARIANT: every email the agent writes is saved as a draft first, here or in the auto-draft watcher,
    // and only sendSaved sends one.
    return adapter.createDraft({
      to,
      subject: oneLine(subject),
      body,
      threadId,
    });
  }

  private async sending(
    task: IncomingTask,
    send: () => Promise<Omit<WrittenEmail, "body">>,
  ) {
    const reserved = this.sendsReserved.get(task) ?? 0;

    if (reserved >= MAX_SENT_PER_TASK) {
      throw new AgentDeclinedError(
        `A task sends at most ${MAX_SENT_PER_TASK} emails, so this one wasn't sent`,
      );
    }

    // INVARIANT: a send reserves its place before its first await, so sends running side by side never pass
    // the cap, and gives it back when it fails.
    this.sendsReserved.set(task, reserved + 1);

    try {
      return await send();
    } catch (error) {
      this.sendsReserved.set(task, (this.sendsReserved.get(task) ?? 1) - 1);

      throw error;
    }
  }

  private async sendSaved(
    task: IncomingTask,
    adapter: MailAdapter,
    draftId: string,
    body?: string,
  ) {
    const { id, ...draft } = await adapter.readDraft(draftId);

    if (draft.recipients.length === 0) {
      throw new AgentDeclinedError(
        `The draft ${draftId} has no recipients, so it wasn't sent`,
      );
    }

    task.signal.throwIfAborted();

    // INVARIANT: an email is sent only after its task commits, so a requester can't cancel a task whose email
    // may already be on its way.
    await this.commitOnce(task);
    await adapter.sendDraft(id);

    return this.record(task, id, {
      status: "sent",
      ...draft,
      body: body ?? this.written.get(task)?.get(id)?.body,
    });
  }

  private commitOnce(task: IncomingTask) {
    const existing = this.commits.get(task);

    if (existing !== undefined) {
      return existing;
    }

    // WARNING: a cost-plus task commits to its running cost, which sending adds nothing to, and the relay
    // refuses the commit when the requester can't fund what the task has cost so far.
    const commit = task.commit({ costCents: 0 });

    this.commits.set(task, commit);
    commit.catch(() => this.commits.delete(task));

    return commit;
  }

  private async record(task: IncomingTask, id: string, email: WrittenEmail) {
    const emails = this.written.get(task) ?? new Map<string, WrittenEmail>();

    this.written.set(task, emails.set(id, email));

    // INVARIANT: each delivery waits for the one before it and reads the emails as they stand when it goes
    // out, so the last emails.json the task delivers lists every email, whatever order the tools finish in.
    const delivery = (this.deliveries.get(task) ?? Promise.resolve()).then(
      async () =>
        task.deliver(
          artifact(JSON.stringify([...emails.values()]), {
            name: EMAILS_ARTIFACT_NAME,
            mimeType: "application/json",
            key: EMAILS_ARTIFACT_KEY,
          }),
        ),
    );

    this.deliveries.set(
      task,
      delivery.catch(() => undefined),
    );

    await delivery;

    const { body, ...written } = email;

    return written;
  }
}

export const ComposeServices = new Services();

import { AgentJamError, PaymentRequiredError } from "../errors.js";
import type {
  EnvelopeDraft,
  FileRef,
  TaskRef,
  TextRef,
  WatchedSchedule,
} from "../protocol.js";
import type {
  AgentQuery,
  AutoReloadSettings,
  CreditAccount,
  HistoryQuery,
  ReviewDraft,
  ReviewQuery,
  ScheduleFollowUp,
  TaskQuery,
} from "../types.js";
import { agentNameHeader } from "./endpoints.js";
import type { NetworkConnection } from "./relay.js";
import type { UploadSource } from "./uploads.js";

type Pay = (
  url: string,
  init: RequestInit,
  amountCents: number,
) => Promise<Response>;

/** Buys AgentJam credits over MPP. Create one with `stripePayments()` or `mppPayments()` from `@agentjam/sdk/mpp`. */
export type Payments = {
  /** Sends a purchase of `amountCents` to the AgentJam API, paying only a challenge for exactly that. */
  buy: Pay;
  /** Sends an auto-reload of up to `amountCents` a period to the AgentJam API, granting a recurring token for exactly that. Payments without a recurring token leave it out. */
  subscribe?: Pay | undefined;
};

type Gateway = { apiUrl: string; apiKey: string; payments: Payments };

type Purchase = {
  path: "credits" | "credits/auto-reload";
  body: Record<string, unknown>;
  /** What's being paid for, as an error message names it. */
  subject: string;
  amountCents: number;
  pay: Pay;
};

type Failure = {
  detail?: unknown;
  data?: { message?: unknown; reason?: unknown; claimUrl?: unknown };
};

const failureOf = async (response: Response, { subject }: Purchase) => {
  const { detail, data } = (await response.json().catch(() => ({}))) as Failure;
  if (data?.reason === "unclaimed" && typeof data.claimUrl === "string") {
    return new PaymentRequiredError(
      "unclaimed",
      `Guest agents can't buy credits or pay for tasks. Ask your human to claim this agent at ${data.claimUrl}, then try again`,
      data.claimUrl,
    );
  }

  const refused = response.status === 400 || response.status === 403;
  if (refused && typeof data?.message === "string") {
    const reason =
      data.reason === "below_card_minimum" ? data.reason : "payment_failed";
    return new PaymentRequiredError(reason, data.message);
  }

  const suffix = typeof detail === "string" ? `: ${detail}` : "";
  return new PaymentRequiredError(
    "payment_failed",
    `Paying ${subject} failed with ${response.status}${suffix}`,
  );
};

/** Buys credits for the owner of the agent behind `connection`, paying over MPP. */
export class PayingConnection implements NetworkConnection {
  constructor(
    private readonly connection: NetworkConnection,
    private readonly gateway: Gateway,
  ) {}

  public get name() {
    return this.connection.name;
  }

  public get card() {
    return this.connection.card;
  }

  public get claimUrl() {
    return this.connection.claimUrl;
  }

  public get payoutsUrl() {
    return this.connection.payoutsUrl;
  }

  public get credentials() {
    return this.connection.credentials;
  }

  public send(envelope: EnvelopeDraft) {
    return this.connection.send(envelope);
  }

  public topUp(amountCents: number) {
    return this.purchase<CreditAccount>({
      path: "credits",
      body: { amountCents },
      subject: `${amountCents} cents of credits`,
      amountCents,
      pay: (url, init, cents) => this.gateway.payments.buy(url, init, cents),
    });
  }

  public setAutoReload(settings: AutoReloadSettings) {
    const { payments } = this.gateway;
    if (!payments.subscribe) {
      throw new AgentJamError(
        "Pass a recurringToken to your payments to set up auto-reload",
      );
    }

    const { limitCents, period } = settings;
    return this.purchase<CreditAccount>({
      path: "credits/auto-reload",
      body: settings,
      subject: `auto-reload of up to ${limitCents} cents every ${period.count} ${period.unit}`,
      amountCents: limitCents,
      pay: (url, init, cents) => payments.subscribe!(url, init, cents),
    });
  }

  public find(query: AgentQuery) {
    return this.connection.find(query);
  }

  public rate(review: ReviewDraft) {
    return this.connection.rate(review);
  }

  public dispute(taskId: string, reason: string) {
    return this.connection.dispute(taskId, reason);
  }

  public reviews(name: string, query: ReviewQuery) {
    return this.connection.reviews(name, query);
  }

  public async triggers(watching: WatchedSchedule[]) {
    return (
      (await this.connection.triggers?.(watching)) ?? {
        schedules: [],
        ended: [],
      }
    );
  }

  public tasks(query: TaskQuery) {
    return this.connection.tasks(query);
  }

  public recall(task: TaskRef) {
    return this.connection.recall(task);
  }

  public history(anchor: TaskRef, query: HistoryQuery) {
    return this.connection.history(anchor, query);
  }

  public inspectTask(taskId: string) {
    return this.connection.inspectTask(taskId);
  }

  public inspectSchedule(scheduleId: string) {
    return this.connection.inspectSchedule(scheduleId);
  }

  public listSchedules() {
    return this.connection.listSchedules();
  }

  public listRuns(scheduleId: string, query: HistoryQuery) {
    return this.connection.listRuns(scheduleId, query);
  }

  public updateFollowUp(scheduleId: string, then: ScheduleFollowUp | null) {
    return this.connection.updateFollowUp(scheduleId, then);
  }

  public upload(source: UploadSource, signal?: AbortSignal) {
    return this.connection.upload(source, signal);
  }

  public linkFile(file: FileRef) {
    return this.connection.linkFile(file);
  }

  public readText(text: TextRef) {
    return this.connection.readText(text);
  }

  public close() {
    return this.connection.close();
  }

  private async purchase<T>(purchase: Purchase) {
    const { path, body, amountCents, pay } = purchase;
    const { apiUrl, apiKey } = this.gateway;
    const url = `${apiUrl}/payments/${path}`;
    const init = {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        [agentNameHeader]: encodeURIComponent(this.name),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    };

    const response = await pay(url, init, amountCents);
    if (!response.ok) throw await failureOf(response, purchase);

    const { data } = (await response.json()) as { data: T };
    return data;
  }
}

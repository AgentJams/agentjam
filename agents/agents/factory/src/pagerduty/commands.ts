import { PAGERDUTY_ACCEPT, PAGERDUTY_API_URL } from "./constants.js";
import { PagerDutyWatchModel } from "./models.js";
import type { PagerDutyAlert, PagerDutyIncident } from "./types.js";

class PagerDuty {
  public async getIncident(token: string, incidentId: string) {
    const { incident } = await this.request<{ incident: PagerDutyIncident }>(
      token,
      "GET",
      `/incidents/${incidentId}`,
    );

    return incident;
  }

  public async listAlerts(token: string, incidentId: string) {
    const { alerts } = await this.request<{ alerts: PagerDutyAlert[] }>(
      token,
      "GET",
      `/incidents/${incidentId}/alerts`,
    );

    return alerts;
  }

  public async deleteWebhookSubscription(
    token: string,
    subscriptionId: string,
  ) {
    const path = `/webhook_subscriptions/${subscriptionId}`;
    const response = await this.send(token, "DELETE", path);

    if (!response.ok && response.status !== 404) {
      throw await this.refusal("DELETE", path, response);
    }
  }

  private async request<T>(
    token: string,
    method: string,
    path: string,
  ): Promise<T> {
    const response = await this.send(token, method, path);

    if (!response.ok) {
      throw await this.refusal(method, path, response);
    }

    return (await response.json()) as T;
  }

  private send(token: string, method: string, path: string) {
    return fetch(new URL(path, PAGERDUTY_API_URL), {
      method,
      headers: { accept: PAGERDUTY_ACCEPT, authorization: `Bearer ${token}` },
    });
  }

  private async refusal(method: string, path: string, response: Response) {
    const { pathname } = new URL(path, PAGERDUTY_API_URL);

    return new Error(
      `PagerDuty answered ${response.status} for ${method} ${pathname}: ${await response.text()}`,
    );
  }
}

class PagerDutyWatches {
  public find(scheduleId: string) {
    return PagerDutyWatchModel.findOne({ scheduleId }).lean();
  }

  public remove(scheduleId: string) {
    return PagerDutyWatchModel.deleteOne({ scheduleId });
  }
}

export const PagerDutyCommands = new PagerDuty();

export const PagerDutyWatchCommands = new PagerDutyWatches();

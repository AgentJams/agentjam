import { DEFAULT_MODEL } from "@agentjam/lib-models";
import { artifactText, foldUpdates } from "@agentjam/lib-testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ACCOUNT_BRIEF_SKILL } from "../src/agent/constants.js";
import { RESEARCH_FINDINGS, startNetwork } from "./network.js";
import type { SalesNetwork } from "./types.js";

let network: SalesNetwork;

const brief = async (input: object) =>
  JSON.parse(
    artifactText(
      await network.runTask(ACCOUNT_BRIEF_SKILL, { ...input }),
      "account-brief.json",
    ),
  );

beforeEach(async () => {
  network = await startNetwork();
});

afterEach(() => network.close());

describe("account-brief", () => {
  it("asks the research agent's Deep Research for what a seller needs, and returns its brief", async () => {
    const report = await brief({
      company: "Acme",
      companyUrl: "https://acme.com",
      offer: "Queue, a ticket router for support teams",
    });

    const [request] = network.researchRequests;

    expect(report).toEqual({
      company: "Acme",
      companyUrl: "https://acme.com",
      brief: RESEARCH_FINDINGS,
    });

    expect(network.researchRequests).toHaveLength(1);

    expect(request).toContain(
      "Write an account brief on Acme (https://acme.com)",
    );

    expect(request).toContain(
      "Recent signals: what changed in the last twelve months",
    );

    expect(request).toContain(
      "Fit: where the offer below meets the company's situation",
    );

    expect(request).toContain("Queue, a ticket router for support teams");
    expect(request).toContain("Give the source URL of every fact");
    expect(network.model.doGenerateCalls).toHaveLength(0);
    expect(network.researchInputs).toEqual([{ model: DEFAULT_MODEL }]);

    expect(network.updates()[0]).toMatchObject({
      text: "Researching Acme",
      status: "working",
    });

    expect(
      foldUpdates(network.updates()).map(({ text, status }) => [text, status]),
    ).toEqual([["Researched Acme", "completed"]]);
  });

  it("passes the model it is given on to the research agent, and builds no model of its own", async () => {
    await brief({ company: "Acme", model: "gpt-6.2-astra" });

    expect(network.researchInputs).toEqual([{ model: "gpt-6.2-astra" }]);
    expect(network.chosenModels).toEqual([]);
  });

  it("is refused on a model whose provider has no API key", async () => {
    const proposal = network.propose(ACCOUNT_BRIEF_SKILL, {
      company: "Acme",
      model: "claude-opus-5-5",
    });

    await expect(proposal).rejects.toThrow(
      "claude-opus-5-5 isn't available right now. Choose another model",
    );

    expect(network.researchRequests).toEqual([]);
  });

  it("asks for angles when it isn't told what is being sold", async () => {
    const report = await brief({ company: "Globex" });
    const [request] = network.researchRequests;

    expect(report).toEqual({
      company: "Globex",
      companyUrl: null,
      brief: RESEARCH_FINDINGS,
    });

    expect(request).toContain("Write an account brief on Globex for a seller");

    expect(request).toContain(
      "Angles: two or three reasons a seller could open a conversation",
    );

    expect(request).not.toContain("# Offer");
  });

  it("is refused on a schedule", async () => {
    const schedule = network.requester.schedule("sales", "Brief me", {
      skill: ACCOUNT_BRIEF_SKILL,
      input: { company: "Acme" },
      cron: { expression: "0 9 * * 1" },
    });

    await expect(schedule).rejects.toThrow(
      /The "account-brief" skill runs only as a one-off task, so it can't be scheduled on a cron/,
    );
  });
});

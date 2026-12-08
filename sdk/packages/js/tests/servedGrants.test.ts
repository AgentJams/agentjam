import { describe, expect, it } from "vitest";
import { AccessRequiredError, ConnectionRevokedError } from "../src/index.js";
import type { OAuthChannel } from "../src/relay/grants.js";
import { answerGrantApi, answerGrantProxy } from "../src/relay/servedGrants.js";
import { UnknownStateError } from "../src/vaults/vault.js";

const holder = { requester: "alice", id: "task-1", provider: "google" };

const query = new URLSearchParams();

/** A channel whose every method throws `error`, except those `overrides` answers. */
const constructChannel = (
  overrides: Partial<OAuthChannel> = {},
  error: Error = new Error("Unexpected call"),
) =>
  new Proxy(overrides, {
    get: (target, method: keyof OAuthChannel) =>
      target[method] ??
      (async () => {
        throw error;
      }),
  }) as OAuthChannel;

describe("a served grant API", () => {
  it("answers with the channel's result as data", async () => {
    const channel = constructChannel({
      authorize: async () => ({ status: "ready" }),
    });

    await expect(
      answerGrantApi(channel, "POST authorize", holder, query),
    ).resolves.toEqual({ status: 200, body: { data: { status: "ready" } } });
  });

  it("answers a stale refresh with 409", async () => {
    const channel = constructChannel({ storeRefreshed: async () => false });

    await expect(
      answerGrantApi(
        channel,
        "POST grants/refreshed",
        { ...holder, version: 1, tokens: {} },
        query,
      ),
    ).resolves.toMatchObject({ status: 409 });
  });

  it.each([
    [
      "a state it never kept",
      new UnknownStateError(),
      404,
      "The OAuth callback answers no pending authorization",
    ],
    [
      "a revoked grant",
      new ConnectionRevokedError("google", "Gone"),
      404,
      "Gone",
    ],
    [
      "work that waits on its human",
      new AccessRequiredError("google", "Wait"),
      409,
      "Wait",
    ],
    ["anything else", new Error("Broken"), 400, "Broken"],
  ])("answers %s with %i and why", async (_case, error, status, message) => {
    const channel = constructChannel({}, error);

    await expect(
      answerGrantApi(channel, "POST grants/account", holder, query),
    ).resolves.toEqual({ status, body: { error: { message } } });
  });

  it("answers a route it doesn't serve with 404", async () => {
    await expect(
      answerGrantApi(constructChannel(), "POST unknown", holder, query),
    ).resolves.toMatchObject({ status: 404 });
  });
});

describe("a served credential proxy", () => {
  it("answers with the channel's result itself", async () => {
    const lease = {
      status: "fresh",
      accessToken: "a",
      expiresAt: null,
    } as const;
    const channel = constructChannel({ leaseToken: async () => lease });

    await expect(
      answerGrantProxy(channel, "POST token", { ...holder, token: "default" }),
    ).resolves.toEqual({ status: 200, body: lease });
  });

  it.each([
    [
      "a revoked grant",
      new ConnectionRevokedError("google", "Gone"),
      "grant_closed",
    ],
    [
      "work that waits on its human",
      new AccessRequiredError("google", "Wait"),
      "access_required",
    ],
  ])("refuses %s in the refusal header", async (_case, error, refusal) => {
    const channel = constructChannel({}, error);

    await expect(
      answerGrantProxy(channel, "POST token", holder),
    ).resolves.toEqual({
      status: 403,
      body: { error: { message: error.reason } },
      headers: { "x-agentjam-refusal": refusal },
    });
  });

  it("answers any other failure with 400", async () => {
    const channel = constructChannel({}, new Error("Broken"));

    await expect(
      answerGrantProxy(channel, "POST release", holder),
    ).resolves.toMatchObject({ status: 400 });
  });
});

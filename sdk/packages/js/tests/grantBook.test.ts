import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccessRequiredError, ConnectionRevokedError } from "../src/index.js";
import type { HeldWork, RevocationNotice } from "../src/relay/grantBook.js";
import { GrantBook } from "../src/relay/grantBook.js";
import type { OAuthChannel } from "../src/relay/grants.js";
import { UnknownStateError } from "../src/vaults/vault.js";

const provider = "google";

const gmail = { default: ["gmail"] };

const calendar = { default: ["calendar"] };

const both = { default: ["gmail", "calendar"] };

const request = (requested = gmail) => ({ requested, impliedScopes: {} });

const task = { requester: "alice", id: "task-1", provider };

const second = { requester: "alice", id: "task-2", provider };

const bobs = { requester: "bob", id: "task-3", provider };

const ada = { id: "ada", name: "ada@example.com" };

const work: Record<string, HeldWork> = {
  alice: { principal: "alice@example.com", awaiting: [] },
  bob: { principal: "bob@example.com", awaiting: [] },
};

let states = 0;

describe("GrantBook", () => {
  let book: GrantBook;
  let channel: OAuthChannel;
  let notices: [string, RevocationNotice][];

  /** Stores a link minted for `holder`, consumes it as the callback does, and returns its state. */
  const link = async (
    holder = task,
    scopes = gmail,
    placement: { bound?: boolean } = {},
  ) => {
    const state = `state-${++states}`;
    const placed = await channel.storeLink({
      provider,
      state,
      verifier: "verifier",
      scopes,
      url: `https://accounts.example/${state}`,
      impliedScopes: {},
      holder: { requester: holder.requester, id: holder.id, requested: scopes },
      ...placement,
    });

    return { state, placed };
  };

  /** Connects `account` for `holder`, as the human consenting at a fresh link does. */
  const connect = async (
    holder = task,
    {
      scopes = gmail,
      account = ada,
      tokens = { accessToken: "access-1" },
    } = {},
  ) => {
    const { state } = await link(holder, scopes);
    await channel.consumeLink(provider, state);

    return channel.storeGrant({
      provider,
      state,
      tokens: { default: tokens },
      scopes,
      account,
      revokeOnEnd: true,
    });
  };

  beforeEach(() => {
    notices = [];
    book = new GrantBook(
      (_executor, { requester }) => work[requester],
      (executor, notice) => notices.push([executor, notice]),
    );
    channel = book.channelFor("inbox");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("authorizing", () => {
    it("asks for a link with the requested scopes while the human has no grant", async () => {
      await expect(channel.authorize(task, request())).resolves.toEqual({
        status: "mint",
        scopes: gmail,
      });
    });

    it("holds the waiting holder on the grant its link's consent stores", async () => {
      await expect(connect()).resolves.toEqual({
        principal: "alice@example.com",
        ready: [{ requester: "alice", id: "task-1" }],
        unready: [],
        relink: null,
        discard: null,
      });

      await expect(channel.leaseToken(task, "default")).resolves.toEqual({
        status: "fresh",
        accessToken: "access-1",
        expiresAt: null,
      });
      await expect(channel.readAccount(task)).resolves.toEqual(ada);
    });

    it("pins later holders to the human's only grant once it covers them", async () => {
      await connect();

      await expect(channel.authorize(second, request())).resolves.toEqual({
        status: "ready",
      });
      await expect(channel.listHolders(provider)).resolves.toEqual([
        { requester: "alice", id: "task-1", principal: "alice@example.com" },
        { requester: "alice", id: "task-2", principal: "alice@example.com" },
      ]);
    });

    it("widens the only grant's scopes when it covers too little", async () => {
      await connect();

      await expect(
        channel.authorize(second, request(calendar)),
      ).resolves.toEqual({
        status: "mint",
        scopes: both,
      });
    });

    it("shares the pending link with another holder it covers", async () => {
      const { placed } = await link();

      await expect(channel.authorize(second, request())).resolves.toEqual({
        status: "required",
        url: placed.status === "linked" ? placed.url : "",
      });
    });

    it("carries the holders of a link a wider one replaces onto it", async () => {
      const first = await link();
      const wider = await link(second, both);
      await channel.consumeLink(provider, wider.state);

      const stored = await channel.storeGrant({
        provider,
        state: wider.state,
        tokens: { default: { accessToken: "access-1" } },
        scopes: both,
        account: ada,
        revokeOnEnd: true,
      });

      expect(stored.ready).toEqual([
        { requester: "alice", id: "task-1" },
        { requester: "alice", id: "task-2" },
      ]);
      await expect(
        channel.consumeLink(provider, first.state),
      ).resolves.toMatchObject({
        status: "pending",
      });
    });

    it("lets a superseded link's consent ready the holders that moved to its replacement", async () => {
      const first = await link();
      await link(second, both);
      await channel.consumeLink(provider, first.state);

      const stored = await channel.storeGrant({
        provider,
        state: first.state,
        tokens: { default: { accessToken: "access-1" } },
        scopes: gmail,
        account: ada,
        revokeOnEnd: true,
      });

      expect(stored).toMatchObject({
        ready: [{ requester: "alice", id: "task-1" }],
        unready: [{ requester: "alice", id: "task-2" }],
        relink: null,
      });
    });

    it("asks for a replacement link for the holders a partial consent left waiting", async () => {
      const { state } = await link(task, both);
      await channel.consumeLink(provider, state);

      const stored = await channel.storeGrant({
        provider,
        state,
        tokens: { default: { accessToken: "access-1" } },
        scopes: gmail,
        account: ada,
        revokeOnEnd: true,
      });

      expect(stored).toEqual({
        principal: "alice@example.com",
        ready: [],
        unready: [{ requester: "alice", id: "task-1" }],
        relink: { scopes: both, replaces: state },
        discard: { keepShared: false },
      });
      await expect(
        channel.storeLink({
          provider,
          state: "relinked",
          verifier: null,
          scopes: both,
          url: "https://accounts.example/relinked",
          impliedScopes: {},
          replaces: state,
        }),
      ).resolves.toEqual({
        status: "linked",
        url: "https://accounts.example/relinked",
      });
      await expect(channel.authorize(task, request(both))).resolves.toEqual({
        status: "required",
        url: "https://accounts.example/relinked",
      });
    });

    it("keeps a bound link to its own holder", async () => {
      await link(task, gmail, { bound: true });

      await expect(channel.authorize(second, request())).resolves.toEqual({
        status: "mint",
        scopes: gmail,
      });
    });

    it("refuses holders the relay knows no work of", async () => {
      const stranger = { requester: "mallory", id: "task-9", provider };

      await expect(channel.authorize(stranger, request())).rejects.toThrow(
        "inbox executes no task or schedule task-9 for mallory",
      );
    });

    it("keeps each executor's grants apart", async () => {
      await connect();

      await expect(
        book.channelFor("planner").authorize(second, request()),
      ).resolves.toEqual({ status: "mint", scopes: gmail });
    });
  });

  describe("several accounts", () => {
    const office = { id: "work", name: "ada@work.example" };

    it("lists every account the human connected and leaves the pick to the SDK", async () => {
      await connect(task);
      await connect(second, { account: office });

      await expect(channel.listAccounts(task)).resolves.toEqual([
        { account: ada, scopes: gmail },
        { account: office, scopes: gmail },
      ]);
      await expect(
        channel.authorize({ ...task, id: "task-4" }, request()),
      ).resolves.toEqual({ status: "mint", scopes: gmail });
    });

    it("pins a holder to the account it picks, moving it off the other", async () => {
      await connect(task);
      await connect(second, { account: office });

      await expect(channel.pin(task, "work", request())).resolves.toEqual({
        status: "ready",
      });
      await expect(channel.readAccount(task)).resolves.toEqual(office);
    });

    it("asks to widen a picked account's grant that covers too little", async () => {
      await connect(task);

      await expect(channel.pin(second, "ada", request(both))).resolves.toEqual({
        status: "mint",
        scopes: both,
        loginHint: "ada@example.com",
      });
      await expect(channel.pin(second, "nobody", request())).resolves.toEqual({
        status: "unknown",
      });
    });
  });

  describe("callbacks", () => {
    it("answers a link already connected as settled, and one never minted as unknown", async () => {
      const { state } = await link();
      await channel.consumeLink(provider, state);
      await channel.storeGrant({
        provider,
        state,
        tokens: { default: { accessToken: "access-1" } },
        scopes: gmail,
        account: ada,
        revokeOnEnd: true,
      });

      await expect(channel.consumeLink(provider, state)).resolves.toEqual({
        status: "settled",
      });
      await expect(channel.consumeLink(provider, "forged")).resolves.toEqual({
        status: "unknown",
      });
    });

    it("lets a callback racing another's exchange wait for it to settle", async () => {
      const { state } = await link();
      await channel.consumeLink(provider, state);

      const racing = channel.consumeLink(provider, state);
      await channel.storeGrant({
        provider,
        state,
        tokens: { default: { accessToken: "access-1" } },
        scopes: gmail,
        account: ada,
        revokeOnEnd: true,
      });

      await expect(racing).resolves.toEqual({ status: "settled" });
    });

    it("answers a link opened after it expired as expired, then forgets it", async () => {
      vi.useFakeTimers();
      const { state } = await link();

      vi.advanceTimersByTime(60 * 60_000);

      await expect(channel.consumeLink(provider, state)).resolves.toEqual({
        status: "expired",
      });
      await expect(channel.consumeLink(provider, state)).resolves.toEqual({
        status: "unknown",
      });
    });

    it("reopens the link of an exchange that failed", async () => {
      const { state } = await link();
      await channel.consumeLink(provider, state);

      await expect(channel.abandonLink(provider, state)).resolves.toEqual({
        status: "reopened",
        url: `https://accounts.example/${state}`,
      });
      await expect(channel.consumeLink(provider, state)).resolves.toMatchObject(
        {
          status: "pending",
        },
      );
    });

    it("hands back the holders of a denied link, and refuses a state it never kept", async () => {
      const { state } = await link();
      await channel.authorize(second, request());

      await expect(channel.denyLink(provider, state)).resolves.toEqual({
        principal: "alice@example.com",
        holders: [
          { requester: "alice", id: "task-1" },
          { requester: "alice", id: "task-2" },
        ],
      });
      await expect(channel.denyLink(provider, "forged")).rejects.toThrow(
        UnknownStateError,
      );
    });
  });

  describe("tokens", () => {
    const expired = {
      accessToken: "access-0",
      refreshToken: "refresh-0",
      expiresAt: 1,
    };

    it("leases an expired token's refresh to one holder at a time", async () => {
      await connect(task, { tokens: expired });
      await channel.authorize(second, request());

      await expect(channel.leaseToken(task, "default")).resolves.toEqual({
        status: "refresh",
        refreshToken: "refresh-0",
        version: 1,
      });
      await expect(channel.leaseToken(second, "default")).resolves.toEqual({
        status: "busy",
        retryAfterMs: expect.any(Number),
      });
    });

    it("stores a refresh only at the version it was leased at, keeping the refresh token", async () => {
      await connect(task, { tokens: expired });
      await channel.leaseToken(task, "default");

      await expect(
        channel.storeRefreshed(task, 1, {
          default: { accessToken: "access-2" },
        }),
      ).resolves.toBe(true);
      await expect(
        channel.storeRefreshed(task, 1, {
          default: { accessToken: "access-3" },
        }),
      ).resolves.toBe(false);
      await expect(channel.leaseToken(task, "default")).resolves.toEqual({
        status: "fresh",
        accessToken: "access-2",
        expiresAt: null,
      });
    });

    it("ends a lease early once its refresh is abandoned", async () => {
      await connect(task, { tokens: expired });
      await channel.leaseToken(task, "default");

      await channel.abandonLease(task, 1);

      await expect(channel.leaseToken(task, "default")).resolves.toMatchObject({
        status: "refresh",
      });
    });

    it("refuses a token name the grant doesn't hold", async () => {
      await connect();

      await expect(channel.leaseToken(task, "user")).rejects.toThrow(
        'The google grant has no token named "user"',
      );
    });
  });

  describe("losing and ending grants", () => {
    it("drops a lost grant, and tells work that waits on its human apart from work that lost access", async () => {
      await connect();
      await channel.authorize(second, request());

      await expect(channel.reportLost(task, "invalid_grant")).resolves.toEqual({
        principal: "alice@example.com",
        holders: [
          { requester: "alice", id: "task-1" },
          { requester: "alice", id: "task-2" },
        ],
        account: ada,
      });

      work.alice!.awaiting = ["google"];
      await expect(channel.leaseToken(task, "default")).rejects.toThrow(
        AccessRequiredError,
      );
      work.alice!.awaiting = [];
      await expect(channel.readAccount(task)).rejects.toThrow(
        ConnectionRevokedError,
      );
    });

    it("revokes an idle grant once its last holder is released, unless it outlives its holders", async () => {
      await connect();

      await expect(channel.release(task)).resolves.toEqual({
        status: "released",
        revoke: {
          tokens: { default: { accessToken: "access-1" } },
          keepShared: false,
        },
      });
      await expect(channel.listAccounts(second)).resolves.toEqual([]);
    });

    it("keeps an account's shared tokens while another human still connects it", async () => {
      await connect(task);
      await connect(bobs);

      await expect(channel.release(task)).resolves.toMatchObject({
        revoke: { keepShared: true },
      });
    });

    it("revokes the human's grants and tells the executor's sessions which work held them", async () => {
      await connect();

      await expect(
        channel.revoke(provider, "alice@example.com"),
      ).resolves.toEqual({
        revoke: {
          tokens: { default: { accessToken: "access-1" } },
          keepShared: false,
        },
        holders: [{ requester: "alice", id: "task-1" }],
        revoked: [
          {
            revoke: {
              tokens: { default: { accessToken: "access-1" } },
              keepShared: false,
            },
            holders: [{ requester: "alice", id: "task-1" }],
            account: ada,
          },
        ],
      });
      expect(notices).toEqual([
        [
          "inbox",
          {
            provider,
            principal: "alice@example.com",
            reason: "inbox revoked its google access",
            holders: [{ requester: "alice", id: "task-1" }],
          },
        ],
      ]);
    });

    it("revokes every human's grant of an account the provider ended", async () => {
      await connect(task);
      await connect(bobs);

      const revoked = await channel.revokeAccount(provider, {
        id: "ada",
        reason: "The workspace uninstalled the app",
      });

      expect(revoked.map(({ principal }) => principal)).toEqual([
        "alice@example.com",
        "bob@example.com",
      ]);
      await expect(channel.listHolders(provider)).resolves.toEqual([]);
    });
  });

  it("hands a completed task's grants to the subscription it starts", async () => {
    await connect();
    const subscription = { requester: "alice", id: "task-1:subscription" };

    book.handOver(task, subscription);
    await channel.release(task);

    await expect(
      channel.leaseToken({ ...subscription, provider }, "default"),
    ).resolves.toMatchObject({ status: "fresh" });
    await expect(
      channel.authorize({ ...subscription, provider }, request()),
    ).resolves.toEqual({ status: "ready" });
  });
});

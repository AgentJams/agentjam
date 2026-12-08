import { useMemoryMongo } from "@agentjam/lib-testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { database } from "../src/database/models.js";
import { SNAPSHOT_IDLE_TTL_MS } from "../src/snapshots/constants.js";
import { RepoSnapshotModel } from "../src/snapshots/models.js";
import { RepoSnapshotServices } from "../src/snapshots/services.js";

const e2b = vi.hoisted(() => ({
  deleteSnapshot: vi.fn(async (_snapshotId: string) => true),
}));

vi.mock("e2b", () => ({ Sandbox: { deleteSnapshot: e2b.deleteSnapshot } }));

const ALICE = "alice@example.com";
const BOB = "bob@example.com";
const CAROL = "carol@example.com";
const TEMPLATE = "0123456789ab";

useMemoryMongo(database);

beforeEach(async () => {
  await RepoSnapshotModel.deleteMany({});
  e2b.deleteSnapshot.mockClear();
});

describe("RepoSnapshotServices", () => {
  it("replaces a principal's snapshot of a repository and deletes the old one", async () => {
    await RepoSnapshotServices.replace(ALICE, 42, "snapshot-1", TEMPLATE);
    await RepoSnapshotServices.replace(ALICE, 42, "snapshot-2", TEMPLATE);

    expect(await RepoSnapshotServices.claim(ALICE, 42, TEMPLATE)).toBe(
      "snapshot-2",
    );

    expect(await RepoSnapshotModel.countDocuments()).toBe(1);
    expect(e2b.deleteSnapshot).toHaveBeenCalledExactlyOnceWith("snapshot-1");
  });

  it("keeps snapshots separate per principal", async () => {
    await RepoSnapshotServices.replace(ALICE, 42, "alice-snapshot", TEMPLATE);
    await RepoSnapshotServices.replace(BOB, 42, "bob-snapshot", TEMPLATE);

    expect(await RepoSnapshotServices.claim(ALICE, 42, TEMPLATE)).toBe(
      "alice-snapshot",
    );

    expect(await RepoSnapshotServices.claim(BOB, 42, TEMPLATE)).toBe(
      "bob-snapshot",
    );

    expect(
      await RepoSnapshotServices.claim(CAROL, 42, TEMPLATE),
    ).toBeUndefined();

    expect(e2b.deleteSnapshot).not.toHaveBeenCalled();
  });

  it("skips a snapshot made with another pi version until a new one replaces it", async () => {
    await RepoSnapshotModel.create({
      principal: ALICE,
      repositoryId: 42,
      snapshotId: "old-pi-snapshot",
      piPackage: "@earendil-works/pi-coding-agent@1.5.2",
      template: TEMPLATE,
      lastUsedAt: new Date(),
    });

    expect(
      await RepoSnapshotServices.claim(ALICE, 42, TEMPLATE),
    ).toBeUndefined();

    await RepoSnapshotServices.replace(ALICE, 42, "new-pi-snapshot", TEMPLATE);

    expect(await RepoSnapshotServices.claim(ALICE, 42, TEMPLATE)).toBe(
      "new-pi-snapshot",
    );

    expect(e2b.deleteSnapshot).toHaveBeenCalledExactlyOnceWith(
      "old-pi-snapshot",
    );
  });

  it("skips a snapshot recorded before snapshots tracked their pi version", async () => {
    await RepoSnapshotModel.create({
      principal: ALICE,
      repositoryId: 42,
      snapshotId: "unversioned-snapshot",
      template: TEMPLATE,
      lastUsedAt: new Date(),
    });

    expect(
      await RepoSnapshotServices.claim(ALICE, 42, TEMPLATE),
    ).toBeUndefined();
  });

  it("hands out no snapshot taken on another build of the template, and replaces it", async () => {
    await RepoSnapshotModel.create({
      principal: ALICE,
      repositoryId: 42,
      snapshotId: "unlabelled",
      lastUsedAt: new Date(),
    });

    await RepoSnapshotServices.replace(BOB, 42, "older-build", "ba9876543210");

    expect(
      await RepoSnapshotServices.claim(ALICE, 42, TEMPLATE),
    ).toBeUndefined();

    expect(await RepoSnapshotServices.claim(BOB, 42, TEMPLATE)).toBeUndefined();

    await RepoSnapshotServices.replace(ALICE, 42, "current-build", TEMPLATE);

    expect(await RepoSnapshotServices.claim(ALICE, 42, TEMPLATE)).toBe(
      "current-build",
    );

    expect(e2b.deleteSnapshot).toHaveBeenCalledExactlyOnceWith("unlabelled");
  });

  it("sweeps snapshots idle past the TTL", async () => {
    const now = new Date();

    await RepoSnapshotModel.create([
      {
        principal: ALICE,
        repositoryId: 1,
        snapshotId: "stale",
        lastUsedAt: new Date(now.getTime() - SNAPSHOT_IDLE_TTL_MS - 1000),
      },
      {
        principal: ALICE,
        repositoryId: 2,
        snapshotId: "fresh",
        lastUsedAt: now,
      },
    ]);

    await RepoSnapshotServices.sweepIdle(now);

    expect(await RepoSnapshotModel.distinct("snapshotId")).toEqual(["fresh"]);
    expect(e2b.deleteSnapshot).toHaveBeenCalledExactlyOnceWith("stale");
  });

  it("deletes every snapshot of a principal who revoked their connection", async () => {
    await RepoSnapshotServices.replace(ALICE, 1, "alice-1", TEMPLATE);
    await RepoSnapshotServices.replace(ALICE, 2, "alice-2", TEMPLATE);
    await RepoSnapshotServices.replace(BOB, 1, "bob-1", TEMPLATE);

    await RepoSnapshotServices.deleteForPrincipal(ALICE);

    expect(await RepoSnapshotModel.distinct("snapshotId")).toEqual(["bob-1"]);

    expect(e2b.deleteSnapshot.mock.calls.flat().toSorted()).toEqual([
      "alice-1",
      "alice-2",
    ]);
  });
});

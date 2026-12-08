import { beforeEach, describe, expect, it, vi } from "vitest";
import { implementChangeInputSchema } from "../src/agent/skills/implementChange.js";
import { GitHubServices } from "../src/github/services.js";

const octokit = vi.hoisted(() => ({
  rest: { pulls: { get: vi.fn() } },
}));

vi.mock("@octokit/rest", () => ({
  Octokit: class {
    public rest = octokit.rest;
  },
}));

const REPOSITORY = { owner: "acme", name: "widgets" };

const pullRequestData = (overrides: object = {}) => ({
  data: {
    state: "open",
    html_url: "https://github.com/acme/widgets/pull/7",
    head: { ref: "feature", repo: { full_name: "acme/widgets" } },
    base: { ref: "main" },
    ...overrides,
  },
});

beforeEach(() => {
  vi.resetAllMocks();
});

describe("GitHubServices.getPullRequest", () => {
  it("returns an open pull request's branches", async () => {
    octokit.rest.pulls.get.mockResolvedValue(pullRequestData());

    await expect(
      GitHubServices.getPullRequest("token", REPOSITORY, 7),
    ).resolves.toEqual({
      number: 7,
      url: "https://github.com/acme/widgets/pull/7",
      headBranch: "feature",
      baseBranch: "main",
    });
  });

  it("rejects a closed pull request", async () => {
    octokit.rest.pulls.get.mockResolvedValue(
      pullRequestData({ state: "closed" }),
    );

    await expect(
      GitHubServices.getPullRequest("token", REPOSITORY, 7),
    ).rejects.toThrow("isn't open");
  });

  it("rejects a pull request from a fork", async () => {
    octokit.rest.pulls.get.mockResolvedValue(
      pullRequestData({
        head: { ref: "feature", repo: { full_name: "someone/widgets" } },
      }),
    );

    await expect(
      GitHubServices.getPullRequest("token", REPOSITORY, 7),
    ).rejects.toThrow("comes from a fork");
  });

  it("explains a missing pull request", async () => {
    octokit.rest.pulls.get.mockRejectedValue(
      Object.assign(new Error("Not Found"), { status: 404 }),
    );

    await expect(
      GitHubServices.getPullRequest("token", REPOSITORY, 7),
    ).rejects.toThrow("Pull request #7 doesn't exist in acme/widgets.");
  });
});

describe("implementChangeInputSchema", () => {
  it("accepts one way of choosing the base", () => {
    expect(
      implementChangeInputSchema.safeParse({
        repository: "acme/widgets",
        stackOn: 7,
      }).success,
    ).toBe(true);
  });

  it("rejects more than one way of choosing the base", () => {
    expect(
      implementChangeInputSchema.safeParse({
        repository: "acme/widgets",
        baseBranch: "main",
        pullRequest: 7,
      }).success,
    ).toBe(false);
  });
});

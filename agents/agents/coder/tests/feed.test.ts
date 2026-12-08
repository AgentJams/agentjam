import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProgressFeed } from "../src/pi/feed.js";
import { describeToolCall } from "../src/pi/utils.js";
import { REPO_DIRECTORY } from "../src/sandbox/constants.js";
import { parseStatusPaths } from "../src/sandbox/utils.js";

const bash = (command: string) => describeToolCall("bash", { command });

const followFeed = (listEdits = vi.fn(async (): Promise<string[]> => [])) => {
  const post = vi.fn();
  const feed = new ProgressFeed(post, listEdits);

  const start = (
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown>,
  ) =>
    feed.startTool({
      type: "tool_execution_start",
      toolCallId,
      toolName,
      args,
    });

  const end = (toolCallId: string, toolName: string, isError = false) =>
    feed.endTool({ type: "tool_execution_end", toolCallId, toolName, isError });

  return { feed, post, listEdits, start, end };
};

const postedTexts = (post: ReturnType<typeof vi.fn>) =>
  post.mock.calls.map(([text]) => text);

describe("describeToolCall", () => {
  it.each([
    ["cd /home/user/repo && pnpm test", "Running tests", "Ran tests"],
    [
      "CI=1 pnpm exec vitest run tests/x.test.ts 2>&1 | tail -40",
      "Running tests",
      "Ran tests",
    ],
    ["uv run pytest -q", "Running tests", "Ran tests"],
    ["go test ./...", "Running tests", "Ran tests"],
    ["dev check", "Running checks", "Ran checks"],
    [
      "dev prove",
      "Proving the new tests fail without the fix",
      "Proved the new tests fail without the fix",
    ],
    ["dev scan --secrets", "Scanning for secrets", "Scanned for secrets"],
    ['git add -A && git commit -m "Fix; the bug"', "Committing", "Committed"],
    ["git push origin HEAD", "Pushing", "Pushed"],
    ["cat src/app.ts", "Reading src/app.ts", "Read src/app.ts"],
    [
      `sed -n '1,40p' ${REPO_DIRECTORY}/src/app.ts`,
      "Reading src/app.ts",
      "Read src/app.ts",
    ],
    ["head -n 20 README.md", "Reading README.md", "Read README.md"],
    [
      'rg -n -g "*.ts" "createUser|deleteUser" src',
      "Searching for createUser|deleteUser",
      "Searched for createUser|deleteUser",
    ],
    ["grep -rn -e TODO .", "Searching for TODO", "Searched for TODO"],
    ["ls -la src", "Listing src", "Listed src"],
    ["timeout 600 pnpm build", "Running pnpm build", "Ran pnpm build"],
  ])("describes %s as %s, then %s", (command, working, done) => {
    expect(bash(command)).toMatchObject({ working, done });
  });

  it("says nothing for a heredoc or a script read from stdin", () => {
    expect(bash("cat > x.py <<'EOF'\nprint(1)\nEOF")).toBeUndefined();
    expect(bash("cd repo && python3 - < script.py")).toBeUndefined();
  });

  it("describes only a command's first line", () => {
    expect(bash("pnpm lint\npnpm test")?.working).toBe("Running pnpm lint");
  });

  it("marks reading and searching as browsing, and names edited files relative to the checkout", () => {
    expect(
      describeToolCall("read", { path: `${REPO_DIRECTORY}/a.ts` }),
    ).toEqual({
      working: "Reading a.ts",
      done: "Read a.ts",
      browsing: true,
    });

    expect(describeToolCall("grep", { pattern: "foo", path: "." })).toEqual({
      working: "Searching for foo",
      done: "Searched for foo",
      browsing: true,
    });

    expect(
      describeToolCall("edit", { path: `${REPO_DIRECTORY}/a.ts` }),
    ).toEqual({
      working: "Editing a.ts",
      done: "Edited a.ts",
      browsing: false,
    });
  });
});

describe("ProgressFeed", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keys each tool call's update by its id, working until the call ends, then completed or failed", () => {
    const { post, start, end } = followFeed();

    start("first", "edit", { path: "a.ts" });
    start("second", "bash", { command: "pnpm lint" });
    end("first", "edit");
    end("second", "bash", true);

    expect(post.mock.calls).toEqual([
      ["Editing a.ts", { key: "first", status: "working" }],
      ["Running pnpm lint", { key: "second", status: "working" }],
      ["Edited a.ts", { key: "first", status: "completed" }],
      ["Running pnpm lint", { key: "second", status: "failed" }],
    ]);
  });

  it("shows at most one reading or searching call every 15 seconds, and leaves the others unposted", () => {
    const { post, start, end } = followFeed();

    start("a", "read", { path: "a.ts" });
    start("b", "read", { path: "b.ts" });
    end("b", "read");
    start("check", "bash", { command: "dev check" });
    start("foo", "grep", { pattern: "foo" });
    vi.advanceTimersByTime(15_000);
    start("c", "read", { path: "c.ts" });

    expect(postedTexts(post)).toEqual([
      "Reading a.ts",
      "Running checks",
      "Reading c.ts",
    ]);
  });

  it("revises a long command's update with a heartbeat after a minute, then every two minutes, until it ends", () => {
    const { post, start, end } = followFeed();

    start("test", "bash", { command: "pnpm test" });
    vi.advanceTimersByTime(5 * 60_000);
    end("test", "bash");
    vi.advanceTimersByTime(10 * 60_000);

    expect(post.mock.calls).toEqual([
      ["Running tests", { key: "test", status: "working" }],
      ["Still running tests (1 min)", { key: "test", status: "working" }],
      ["Still running tests (3 min)", { key: "test", status: "working" }],
      ["Still running tests (5 min)", { key: "test", status: "working" }],
      ["Ran tests", { key: "test", status: "completed" }],
    ]);
  });

  it("shows a script it doesn't describe once it runs past a minute", () => {
    const { post, start, end } = followFeed();

    start("script", "bash", { command: "python3 - <<'EOF'" });
    vi.advanceTimersByTime(60_000);
    end("script", "bash");

    expect(post.mock.calls).toEqual([
      ["Still running a script (1 min)", { key: "script", status: "working" }],
      ["Ran a script", { key: "script", status: "completed" }],
    ]);
  });

  it("posts nothing once stopped", () => {
    const { feed, post, start, end } = followFeed();

    start("test", "bash", { command: "pnpm test" });
    post.mockClear();
    feed.stop();
    vi.advanceTimersByTime(5 * 60_000);
    end("test", "bash");

    expect(post).not.toHaveBeenCalled();
  });

  it("names the files a command changed that weren't reported yet, at most every 10 seconds", async () => {
    const edits = [
      ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"],
      ["a.ts", "f.ts"],
    ];

    const { post, listEdits, start, end } = followFeed(
      vi.fn(async () => edits.shift() ?? []),
    );

    start("edit", "edit", { path: `${REPO_DIRECTORY}/a.ts` });
    end("edit", "edit");
    start("script", "bash", { command: "python3 - <<'EOF'" });
    end("script", "bash");
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(3));

    start("format", "bash", { command: "pnpm format" });
    end("format", "bash");
    vi.advanceTimersByTime(10_000);
    start("lint", "bash", { command: "pnpm lint" });
    end("lint", "bash");
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(8));

    expect(listEdits).toHaveBeenCalledTimes(2);

    expect(postedTexts(post)).toEqual([
      "Editing a.ts",
      "Edited a.ts",
      "Edited b.ts, c.ts, d.ts and 1 more",
      "Running pnpm format",
      "Ran pnpm format",
      "Running pnpm lint",
      "Ran pnpm lint",
      "Edited f.ts",
    ]);

    expect(post).toHaveBeenLastCalledWith("Edited f.ts", {});
  });

  it("skips the edited files when listing them fails", async () => {
    const { post, start, end } = followFeed(
      vi.fn(async () => Promise.reject(new Error("git"))),
    );

    start("format", "bash", { command: "pnpm format" });
    end("format", "bash");
    await vi.runAllTimersAsync();

    expect(postedTexts(post)).toEqual([
      "Running pnpm format",
      "Ran pnpm format",
    ]);
  });
});

describe("parseStatusPaths", () => {
  it("reads changed, untracked, renamed and quoted paths", () => {
    expect(
      parseStatusPaths(
        ' M src/a.ts\n?? new.ts\nR  old.ts -> moved.ts\n?? "with space.ts"\n',
      ),
    ).toEqual(["src/a.ts", "new.ts", "moved.ts", "with space.ts"]);
  });
});

import type { TaskUpdateOptions } from "@agentjam/sdk";
import {
  BROWSING_UPDATE_INTERVAL_MS,
  EDIT_CHECK_INTERVAL_MS,
  EDITING_TOOLS,
  HEARTBEAT_DELAY_MS,
  HEARTBEAT_INTERVAL_MS,
  SCRIPT_PROGRESS,
} from "./constants.js";
import type {
  ToolActivity,
  ToolEnd,
  ToolProgress,
  ToolStart,
} from "./types.js";
import {
  describeEdits,
  describeHeartbeat,
  describeToolCall,
  relativePath,
} from "./utils.js";

/**
 * Turns pi's tool calls into the task's progress updates: what each call does, the files its
 * commands changed, and a heartbeat while a command runs long. Each call it shows is one update keyed
 * by its call id, working until the call ends and then completed or failed, and it shows at most one
 * call reading or searching the checkout every `BROWSING_UPDATE_INTERVAL_MS`.
 *
 * Invariant: at most one heartbeat runs, for the command that started last, and none once stopped.
 */
export class ProgressFeed {
  private readonly shown = new Map<string, ToolProgress>();
  private browsedAtMs = Number.NEGATIVE_INFINITY;
  private editsCheckedAtMs = Number.NEGATIVE_INFINITY;
  private readonly reportedEdits = new Set<string>();
  private heartbeat: NodeJS.Timeout | undefined;
  private stopped = false;

  public constructor(
    private readonly post: (text: string, options: TaskUpdateOptions) => void,
    private readonly listEdits: () => Promise<string[]>,
  ) {}

  public startTool({ toolCallId, toolName, args = {} }: ToolStart) {
    const activity = describeToolCall(toolName, args);

    this.stopHeartbeat();

    if (EDITING_TOOLS.has(toolName) && typeof args.path === "string") {
      this.reportedEdits.add(relativePath(args.path));
    }

    if (toolName === "bash") {
      this.startHeartbeat(toolCallId, activity ?? SCRIPT_PROGRESS);
    }

    if (!activity || this.isThrottled(activity)) return;
    if (activity.browsing) this.browsedAtMs = Date.now();

    this.shown.set(toolCallId, activity);
    this.send(activity.working, { key: toolCallId, status: "working" });
  }

  public endTool({ toolCallId, toolName, isError }: ToolEnd) {
    const progress = this.shown.get(toolCallId);

    this.stopHeartbeat();
    this.shown.delete(toolCallId);

    if (progress) {
      this.send(isError ? progress.working : progress.done, {
        key: toolCallId,
        status: isError ? "failed" : "completed",
      });
    }

    if (toolName === "bash") void this.reportEdits();
  }

  public stop() {
    this.stopped = true;
    this.stopHeartbeat();
  }

  private isThrottled({ browsing }: ToolActivity) {
    return (
      browsing && Date.now() - this.browsedAtMs < BROWSING_UPDATE_INTERVAL_MS
    );
  }

  private send(text: string, options: TaskUpdateOptions = {}) {
    if (!this.stopped) this.post(text, options);
  }

  private startHeartbeat(toolCallId: string, progress: ToolProgress) {
    const startedAtMs = Date.now();

    const beat = () => {
      this.shown.set(toolCallId, progress);

      this.send(describeHeartbeat(progress.working, Date.now() - startedAtMs), {
        key: toolCallId,
        status: "working",
      });
    };

    this.heartbeat = setTimeout(() => {
      beat();
      this.heartbeat = setInterval(beat, HEARTBEAT_INTERVAL_MS);
    }, HEARTBEAT_DELAY_MS);
  }

  private stopHeartbeat() {
    clearTimeout(this.heartbeat);
    this.heartbeat = undefined;
  }

  private async reportEdits() {
    if (Date.now() - this.editsCheckedAtMs < EDIT_CHECK_INTERVAL_MS) return;

    this.editsCheckedAtMs = Date.now();

    // WARNING: a failed listing only costs the requester an update, so it never fails the run.
    const edits = await this.listEdits().catch(() => []);
    const unreported = edits.filter((path) => !this.reportedEdits.has(path));

    if (unreported.length === 0) return;

    unreported.forEach((path) => this.reportedEdits.add(path));
    this.send(describeEdits(unreported));
  }
}

import { Buffer } from "node:buffer";
import { maxTextArtifactBytes } from "../artifacts.js";
import { AgentJamError } from "../errors.js";
import type { PeerStamped } from "./sessions.js";

type Delivered = Extract<PeerStamped, { type: "task.artifact" }>;

type TaskTexts = { total: number; artifacts: Map<string, number> };

const mebibyte = 1024 * 1024;

const maxTaskTextBytes = 4 * maxTextArtifactBytes;

const oversizedText = `A task's text artifact can be at most ${maxTextArtifactBytes / mebibyte} MiB, and all its text ${maxTaskTextBytes / mebibyte} MiB. Send larger results as Files`;

const keyOf = (requester: string, taskId: string) => `${requester}/${taskId}`;

/** Counts the bytes of text each task delivers, refusing what takes an artifact or a task past the network's caps. */
export class TextLedger {
  private readonly tasks = new Map<string, TaskTexts>();

  /**
   * Counts a chunk of a task's artifact.
   *
   * @throws {AgentJamError} If the chunk takes its text artifact or its task's text past the caps.
   */
  public count({ to, taskId, artifactId, kind, chunk }: Delivered) {
    if (kind !== "text") return;

    const key = keyOf(to, taskId);
    const texts = this.tasks.get(key) ?? { total: 0, artifacts: new Map() };
    const bytes = Buffer.byteLength(chunk);
    const total = texts.total + bytes;
    const artifact = (texts.artifacts.get(artifactId) ?? 0) + bytes;

    if (artifact > maxTextArtifactBytes || total > maxTaskTextBytes) {
      throw new AgentJamError(oversizedText);
    }

    texts.total = total;
    texts.artifacts.set(artifactId, artifact);
    this.tasks.set(key, texts);
  }

  public end(requester: string, taskId: string) {
    this.tasks.delete(keyOf(requester, taskId));
  }
}

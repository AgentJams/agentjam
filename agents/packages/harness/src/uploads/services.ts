import type { RemoteFile, TaskRecap } from "@agentjam/sdk";
import { posix } from "node:path";
import { DEFAULT_UPLOAD_LIMITS, MAX_RECALLED_TASKS } from "./constants.js";
import type {
  ChainTask,
  TaskRecaller,
  UploadLimits,
  UploadOptions,
  Uploads,
  UploadTarget,
} from "./types.js";
import { sizeText, uploadNames } from "./utils.js";

class Services {
  public async chainFiles(task: ChainTask, agent: TaskRecaller) {
    const files = [...task.attachments];
    let recap = task.previous;

    for (let recalled = 0; recap !== undefined; recalled++) {
      files.push(...recap.attachments);

      recap =
        recalled < MAX_RECALLED_TASKS
          ? await this.recallEarlier(recap, agent)
          : undefined;
    }

    return files.filter(
      ({ name }, index) =>
        files.findIndex((file) => file.name === name) === index,
    );
  }

  /**
   * Copies files into a directory in the order given, while they fit the limits, each under its name from
   * `uploadNames`, which a file left out keeps too, so names worked out before the copy still hold. A file's bytes
   * are counted as they stream in, whatever size it declares, and a file that's too large, empty or can't be
   * downloaded is left out and said to be. A file whose declared size matches the one already at its path is taken
   * without downloading it, so a task that took over an earlier task's sandbox copies only what's new.
   *
   * @param files The files, in the order they're taken.
   *
   * @param target Where the files are written.
   *
   * @param options The directory, the limits, and the signal that stops the copying.
   *
   * @return The files as they were copied, and those left out with the reason.
   *
   * @throws {Error} Once the task is canceled.
   */
  public async copy(
    files: RemoteFile[],
    target: UploadTarget,
    { directory, limits = DEFAULT_UPLOAD_LIMITS, signal }: UploadOptions,
  ): Promise<Uploads> {
    const uploads: Uploads = { taken: [], skipped: [] };
    const names = uploadNames(files);
    let room = limits.totalBytes;

    for (const [index, file] of files.entries()) {
      const name = names[index]!;
      const path = posix.join(directory, name);

      try {
        signal.throwIfAborted();

        if (uploads.taken.length >= limits.files) {
          throw new Error(
            `Only the first ${limits.files} attached files are taken.`,
          );
        }

        const limit = Math.min(limits.fileBytes, room);
        const bytes = await this.copyFile(file, path, target, limit, limits);

        uploads.taken.push({ name, path, bytes });
        room -= bytes;
      } catch (error) {
        if (signal.aborted) throw error;

        uploads.skipped.push({
          name: file.name,
          problem: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return uploads;
  }

  private async recallEarlier(
    { requester, followUp }: TaskRecap,
    agent: TaskRecaller,
  ) {
    if (followUp === undefined) return undefined;

    return agent
      .recallTask({ requester, taskId: followUp.previous })
      .catch((error: unknown) => {
        console.error(`Couldn't recall task ${followUp.previous}`, error);

        return undefined;
      });
  }

  private async copyFile(
    file: RemoteFile,
    path: string,
    target: UploadTarget,
    limit: number,
    { fileBytes, totalBytes }: UploadLimits,
  ) {
    const tooLarge = new Error(
      `It is larger than the ${sizeText(limit)} there is room for: attached files may be ${sizeText(fileBytes)} each ` +
        `and ${sizeText(totalBytes)} together.`,
    );

    if ((file.size ?? 0) > limit) throw tooLarge;

    if (
      file.size !== undefined &&
      file.size > 0 &&
      (await target.size(path)) === file.size
    ) {
      return file.size;
    }

    let bytes = 0;

    // INVARIANT: the size a file declares is only what its sender said, so its bytes are counted as they arrive.
    const counted = file.stream().pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, controller) => {
          bytes += chunk.length;

          if (bytes > limit) controller.error(tooLarge);
          else controller.enqueue(chunk);
        },
      }),
    );

    try {
      await target.write(path, counted);

      if (bytes === 0) throw new Error("It is empty.");
    } catch (error) {
      await target.remove(path).catch(() => {});

      throw bytes > limit ? tooLarge : error;
    }

    return bytes;
  }
}

export const UploadServices = new Services();

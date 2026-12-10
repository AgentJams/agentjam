import { artifact } from "@agentjam/sdk";
import {
  DEFAULT_OUTPUT_LIMITS,
  NOT_TEXT_PROBLEM,
  OUTPUT_ARTIFACT_KEY_PREFIX,
} from "./constants.js";
import type {
  OutputFile,
  OutputOptions,
  OutputRedactor,
  Outputs,
  OutputSource,
  OutputTask,
} from "./types.js";
import {
  isTextOutput,
  outputProblem,
  outputsUpdate,
  outputType,
} from "./utils.js";

class Services {
  public async deliver(
    files: OutputFile[],
    source: OutputSource,
    task: OutputTask,
    { limits = DEFAULT_OUTPUT_LIMITS, redact }: OutputOptions = {},
  ): Promise<Outputs> {
    const outputs: Outputs = { delivered: [], skipped: [] };
    const ordered = files.toSorted((a, b) => a.name.localeCompare(b.name));
    let room = limits.totalBytes;

    for (const file of ordered) {
      const problem =
        (redact !== undefined && !isTextOutput(file.name)
          ? NOT_TEXT_PROBLEM
          : outputProblem(file, outputs.delivered.length, room, limits)) ??
        (await this.deliverFile(file, source, task, redact));

      if (problem !== undefined) {
        outputs.skipped.push({ name: file.name, problem });
        continue;
      }

      outputs.delivered.push(file);
      room -= file.bytes;
    }

    const update = outputsUpdate(outputs);

    if (update !== undefined) await task.update(update);

    return outputs;
  }

  private async deliverFile(
    { name }: OutputFile,
    source: OutputSource,
    task: OutputTask,
    redact: OutputRedactor | undefined,
  ) {
    try {
      task.signal.throwIfAborted();

      const stream = await source.read(name);

      const content =
        redact === undefined
          ? stream
          : redact(await new Response(stream).text());

      await task.deliver(
        artifact(content, {
          name,
          mimeType: outputType(name),
          key: `${OUTPUT_ARTIFACT_KEY_PREFIX}${name}`,
        }),
      );

      return undefined;
    } catch (error) {
      if (task.signal.aborted) throw error;

      return error instanceof Error ? error.message : String(error);
    }
  }
}

export const OutputServices = new Services();

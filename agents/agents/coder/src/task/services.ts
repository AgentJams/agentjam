import type { LedgerRow, SkippedUpload } from "@agentjam/lib-harness";
import {
  ledgerFromJson,
  ledgerJson,
  seededRows,
  uploadName,
  uploadNames,
} from "@agentjam/lib-harness";
import type { Attachment, IncomingTask, TaskRecap } from "@agentjam/sdk";
import type { CiFailure } from "../github/types.js";
import type { ReviewFeedback } from "../reviews/types.js";
import type { CodingSandbox } from "../sandbox/services.js";
import {
  ATTACHMENTS_DIRECTORY,
  CHECKS_FILE_PATH,
  CI_DIRECTORY,
  CI_FAILURES_FILE_PATH,
  EVIDENCE_ATTACHMENT_NAME,
  EVIDENCE_DIRECTORY,
  FALLBACK_ARTIFACT_NAME,
  LEDGER_ATTACHMENT_NAME,
  LEDGER_FILE_PATH,
  MAX_LEDGER_BYTES,
  MAX_SCREENSHOT_BYTES,
  PREVIOUS_ATTACHMENTS_NAME,
  PREVIOUS_DIRECTORY,
  PREVIOUS_REQUEST_NAME,
  PROVE_FILE_PATH,
  RECORDING_NAME_PATTERN,
  RECORDINGS_DIRECTORY,
  REQUEST_FILE_PATH,
  REVIEW_DIRECTORY,
  REVIEW_THREADS_FILE_PATH,
  SCAN_FILE_PATH,
  SCREENSHOT_NAME_PATTERN,
  SHOTS_DIRECTORY,
} from "./constants.js";
import {
  checksFileSchema,
  proveFileSchema,
  scanFileSchema,
  type AttachmentChoice,
  type BriefOptions,
  type CiLogEntry,
  type EarlierTask,
  type Recordings,
  type Screenshots,
  type TaskBrief,
  type Verification,
} from "./types.js";
import { fileSlug, isPng, recordingFlaw, screenshotFlaw } from "./utils.js";

/**
 * Fills the task directory pi reads its work from, so a prompt only has to point at files: the
 * request and what came with it, the earlier task a follow-up follows up on, the logs of failed CI
 * jobs, and reviewers' feedback.
 */
class Services {
  public async brief(
    task: IncomingTask,
    { attachments: choice }: BriefOptions,
  ): Promise<TaskBrief> {
    const attachments = this.named(this.chosen(task.attachments, choice));

    const ledger = attachments.find(
      ({ name }) => name === LEDGER_ATTACHMENT_NAME,
    );

    return {
      request: task.text,
      attachments,
      hasEvidence: attachments.some(
        ({ name }) => name === EVIDENCE_ATTACHMENT_NAME,
      ),
      ledger: ledger && (await this.seededLedger(ledger.attachment)),
      previous: task.previous && this.earlier(task.previous, choice),
    };
  }

  /**
   * Writes the task's brief into the sandbox's task directory: its request and acceptance rows, the
   * files sent with it, which are copied within `LARGE_UPLOAD_LIMITS`, and the earlier task it
   * follows up on.
   *
   * Precondition: the sandbox is checked out, since checkout empties its task directory.
   *
   * @param sandbox The task's sandbox.
   * @param brief What the requester sent.
   * @param signal Stops copying files once the task is canceled.
   * @return The files sent with the task, or with the earlier task, that were left out, and why.
   */
  public async write(
    sandbox: CodingSandbox,
    { request, attachments, hasEvidence, ledger, previous }: TaskBrief,
    signal: AbortSignal,
  ): Promise<SkippedUpload[]> {
    await sandbox.writeFiles([
      { path: REQUEST_FILE_PATH, data: `${request.trim()}\n` },
      ...(ledger ? [{ path: LEDGER_FILE_PATH, data: ledgerJson(ledger) }] : []),
    ]);

    const { skipped } = await sandbox.upload(
      attachments.map(({ attachment }) => attachment),
      ATTACHMENTS_DIRECTORY,
      signal,
    );

    const archive = `${ATTACHMENTS_DIRECTORY}/${EVIDENCE_ATTACHMENT_NAME}`;

    if (hasEvidence && !(await sandbox.unpack(archive, EVIDENCE_DIRECTORY))) {
      await sandbox.writeFiles([
        {
          path: `${EVIDENCE_DIRECTORY}/UNPACKED.md`,
          data: `${EVIDENCE_ATTACHMENT_NAME} couldn't be unpacked as a zip archive. It is still at ${archive}.\n`,
        },
      ]);
    }

    if (previous === undefined) return skipped;

    const earlier = await this.writeEarlier(sandbox, previous, signal);

    return [
      ...skipped,
      ...earlier.map((upload) => ({
        ...upload,
        name: `${upload.name}, sent with the earlier task`,
      })),
    ];
  }

  public async writeCiLogs(sandbox: CodingSandbox, failures: CiFailure[]) {
    const names = uploadNames(
      failures.map(({ job }) => ({ name: `${fileSlug(job)}.log` })),
    );

    const logs = failures.map(({ log, ...failure }, index) => ({
      entry: { ...failure, log: names[index]! } satisfies CiLogEntry,
      text: log,
    }));

    await sandbox.replaceDirectory(CI_DIRECTORY, [
      {
        path: CI_FAILURES_FILE_PATH,
        data: JSON.stringify(
          logs.map(({ entry }) => entry),
          null,
          2,
        ),
      },
      ...logs.map(({ entry, text }) => ({
        path: `${CI_DIRECTORY}/${entry.log}`,
        data: text,
      })),
    ]);
  }

  public async writeReviewFeedback(
    sandbox: CodingSandbox,
    feedback: ReviewFeedback,
  ) {
    await sandbox.replaceDirectory(REVIEW_DIRECTORY, [
      {
        path: REVIEW_THREADS_FILE_PATH,
        data: JSON.stringify(feedback, null, 2),
      },
    ]);
  }

  public async ledger(
    sandbox: CodingSandbox,
    { ledger: seeded = [] }: TaskBrief,
  ): Promise<LedgerRow[]> {
    const written =
      ledgerFromJson((await sandbox.readTextFile(LEDGER_FILE_PATH)) ?? "") ??
      [];

    const added = written.filter(
      ({ id, text }, index) =>
        text.trim() !== "" &&
        !seeded.some((row) => row.id === id) &&
        written.findIndex((row) => row.id === id) === index,
    );

    return seededRows({ rows: [...seeded, ...added] });
  }

  public async verification(sandbox: CodingSandbox): Promise<Verification> {
    return {
      checks: await sandbox.readJsonFile(CHECKS_FILE_PATH, checksFileSchema),
      prove: await sandbox.readJsonFile(PROVE_FILE_PATH, proveFileSchema),
      scan: await sandbox.readJsonFile(SCAN_FILE_PATH, scanFileSchema),
    };
  }

  /**
   * Reads the screenshots `dev shot` left in the task directory's `shots/` out of the sandbox, in
   * name order, so a page's before and after shots stay together.
   *
   * Precondition: pi has exited.
   *
   * Postcondition: every screenshot returned is a PNG image of at most `MAX_SCREENSHOT_BYTES`
   * whose name `dev shot` could have given it, and there are at most `MAX_SCREENSHOTS` of them.
   *
   * @param sandbox The task's sandbox.
   * @return The screenshots read out, the ones left in the sandbox with the reason, and how many
   * other files `shots/` held.
   */
  public async screenshots(sandbox: CodingSandbox): Promise<Screenshots> {
    const files = await sandbox.listFiles(SHOTS_DIRECTORY);

    const listed = files
      .filter(({ name }) => SCREENSHOT_NAME_PATTERN.test(name))
      .toSorted((one, other) => (one.name < other.name ? -1 : 1));

    const shots: Screenshots = {
      taken: [],
      skipped: [],
      otherFiles: files.length - listed.length,
    };

    for (const file of listed) {
      const flaw = screenshotFlaw(file, shots.taken.length);

      const bytes =
        flaw === undefined
          ? await sandbox.readBytes(
              `${SHOTS_DIRECTORY}/${file.name}`,
              MAX_SCREENSHOT_BYTES,
            )
          : undefined;

      if (bytes !== undefined && isPng(bytes)) {
        shots.taken.push({ name: file.name, bytes });
      } else {
        shots.skipped.push({
          name: file.name,
          reason: flaw ?? "it couldn't be read as a PNG image",
        });
      }
    }

    return shots;
  }

  public async recordings(sandbox: CodingSandbox): Promise<Recordings> {
    const files = await sandbox.listFiles(RECORDINGS_DIRECTORY);

    const listed = files
      .filter(({ name }) => RECORDING_NAME_PATTERN.test(name))
      .toSorted((one, other) => (one.name < other.name ? -1 : 1));

    const recordings: Recordings = {
      taken: [],
      skipped: [],
      otherFiles: files.length - listed.length,
    };

    for (const file of listed) {
      const flaw = recordingFlaw(file, recordings.taken.length);
      const path = `${RECORDINGS_DIRECTORY}/${file.name}`;

      if (flaw === undefined) {
        recordings.taken.push({
          name: file.name,
          stream: sandbox.readStream(path, file.bytes),
        });
      } else {
        recordings.skipped.push({ name: file.name, reason: flaw });
      }
    }

    return recordings;
  }

  public async writeLedger(sandbox: CodingSandbox, rows: LedgerRow[]) {
    await sandbox.writeFiles([
      { path: LEDGER_FILE_PATH, data: ledgerJson(rows) },
    ]);
  }

  private earlier(recap: TaskRecap, choice: AttachmentChoice): EarlierTask {
    const taken = [PREVIOUS_REQUEST_NAME, PREVIOUS_ATTACHMENTS_NAME];

    const artifacts = recap.artifacts.map((artifact) => {
      const name = uploadName(artifact.name ?? FALLBACK_ARTIFACT_NAME, taken);

      taken.push(name);

      return { name, artifact };
    });

    return {
      recap,
      artifacts,
      attachments: this.named(this.chosen(recap.attachments, choice)),
    };
  }

  private named(attachments: Attachment[]) {
    const names = uploadNames(attachments);

    return attachments.map((attachment, index) => ({
      name: names[index]!,
      attachment,
    }));
  }

  private async writeEarlier(
    sandbox: CodingSandbox,
    { recap, artifacts, attachments }: EarlierTask,
    signal: AbortSignal,
  ) {
    await sandbox.writeFiles([
      {
        path: `${PREVIOUS_DIRECTORY}/${PREVIOUS_REQUEST_NAME}`,
        data: `${recap.text.trim()}\n`,
      },
    ]);

    for (const { name, artifact } of artifacts) {
      await sandbox.writeFiles([
        {
          path: `${PREVIOUS_DIRECTORY}/${name}`,
          data:
            artifact.type === "text"
              ? await artifact.read()
              : artifact.stream(),
        },
      ]);
    }

    const { skipped } = await sandbox.upload(
      attachments.map(({ attachment }) => attachment),
      `${PREVIOUS_DIRECTORY}/${PREVIOUS_ATTACHMENTS_NAME}`,
      signal,
    );

    return skipped;
  }

  private chosen(attachments: Attachment[], choice: AttachmentChoice) {
    switch (choice) {
      case "all":
        return attachments;

      case "none":
        return [];

      default: {
        const unhandled: never = choice;

        return unhandled;
      }
    }
  }

  private async seededLedger(attachment: Attachment) {
    const rows =
      (attachment.size ?? 0) > MAX_LEDGER_BYTES
        ? undefined
        : ledgerFromJson(await attachment.text());

    const ids = new Set(rows?.map(({ id }) => id));

    if (rows === undefined || rows.length === 0 || ids.size < rows.length) {
      throw new Error(
        `The ${LEDGER_ATTACHMENT_NAME} attachment isn't a ledger: it must be JSON like ` +
          '{"rows": [{"id": "r1", "text": "..."}]}, with at least one row and no id used twice.',
      );
    }

    return seededRows({ rows });
  }
}

export const TaskServices = new Services();

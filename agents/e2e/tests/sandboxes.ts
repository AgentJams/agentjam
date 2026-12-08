import {
  requirementsSchema,
  uploadNames,
  type Acceptance,
} from "@agentjam/lib-harness";
import type { FakeSandbox as WorkbenchSandbox } from "@agentjam/lib-testing";
import type { RemoteFile } from "@agentjam/sdk";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { vi } from "vitest";
import type { CodingSandbox } from "../../agents/coder/src/sandbox/services.js";
import { templateTag } from "../../agents/coder/src/sandbox/template.js";
import type {
  BootOptions,
  CodingRunOptions,
  CodingRunResult,
  SandboxFile,
} from "../../agents/coder/src/sandbox/types.js";
import {
  ACCEPTANCE_FILE_PATH,
  LEDGER_FILE_PATH,
  REQUEST_FILE_PATH,
} from "../../agents/coder/src/task/constants.js";
import { fakeSandbox } from "../../agents/coder/tests/fakes.js";
import { EVIDENCE_ARCHIVE_NAME } from "../../agents/factory/src/investigation/constants.js";
import { WORKSPACE_LAYOUT } from "../../agents/factory/src/sandbox/constants.js";
import type { Proposal } from "./fakes.js";
import type {
  BootedSandbox,
  CoderSandboxScript,
  JsonFileSchema,
} from "./types.js";

const run = promisify(execFile);

const decoder = new TextDecoder();

const FACTORY_EVIDENCE_DIR = `${WORKSPACE_LAYOUT.project}/evidence`;

const inTemporaryDirectory = async <T>(
  work: (directory: string) => Promise<T>,
) => {
  const directory = await mkdtemp(join(tmpdir(), "agentjam-e2e-"));

  try {
    return await work(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const writeTree = async (
  root: string,
  files: Record<string, string | Uint8Array>,
) => {
  for (const [path, data] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), data);
  }
};

const readTree = async (root: string) => {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });

  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const path = join(entry.parentPath, entry.name);

        return [
          relative(root, path),
          new Uint8Array(await readFile(path)),
        ] as const;
      }),
  );

  return Object.fromEntries(files);
};

export const zipEvidence = (files: Record<string, string | Uint8Array>) =>
  inTemporaryDirectory(async (directory) => {
    await writeTree(join(directory, "evidence"), files);

    await run(
      "sh",
      ["-c", "cd evidence && python3 -m zipfile -c ../evidence.zip ./*"],
      {
        cwd: directory,
      },
    );

    return new Uint8Array(await readFile(join(directory, "evidence.zip")));
  });

export const unzip = (archive: Uint8Array) =>
  inTemporaryDirectory(async (directory) => {
    await writeFile(join(directory, "evidence.zip"), archive);

    await run("python3", ["-m", "zipfile", "-e", "evidence.zip", "unpacked"], {
      cwd: directory,
    });

    return readTree(join(directory, "unpacked"));
  });

export const packsRealEvidence = (sandbox: WorkbenchSandbox) => {
  sandbox.on(/python -m zipfile -c/, async () => {
    const evidence = [...sandbox.files].filter(([path]) =>
      path.startsWith(`${FACTORY_EVIDENCE_DIR}/`),
    );

    const archive = await zipEvidence(
      Object.fromEntries(
        evidence.map(([path, data]) => [
          relative(FACTORY_EVIDENCE_DIR, path),
          data,
        ]),
      ),
    );

    sandbox.files.set(
      `${WORKSPACE_LAYOUT.project}/${EVIDENCE_ARCHIVE_NAME}`,
      archive,
    );
  });
};

export const textOf = (data: unknown) =>
  typeof data === "string"
    ? data
    : data instanceof Uint8Array
      ? decoder.decode(data)
      : undefined;

const jsonOf = (data: unknown) => {
  const text = textOf(data);

  try {
    return text === undefined ? data : JSON.parse(text);
  } catch {
    return undefined;
  }
};

const bytesOf = async ({ data }: SandboxFile) =>
  new Uint8Array(await new Response(data as BodyInit).arrayBuffer());

const judged = (
  files: Map<string, unknown>,
  unmet: string[],
): Acceptance | undefined => {
  const ledger = jsonOf(files.get(LEDGER_FILE_PATH));

  return ledger === undefined
    ? undefined
    : {
        rows: requirementsSchema.parse(ledger).rows.map(({ id }) => ({
          id,
          met: !unmet.includes(id),
          reason: unmet.includes(id)
            ? "Nothing in the change does it yet."
            : "A test covers it.",
        })),
      };
};

/**
 * Stands in for the E2B sandboxes the coder agent boots, keeping each one's files in memory: what pi
 * writes, and what the agent writes for pi, with `evidence.zip` unpacked for real. A snapshot keeps
 * the pi sessions of the sandbox it was taken of, so a task booted from it can fork an earlier task's
 * session, as `continueFrom` asks.
 */
export class CoderSandboxes {
  public readonly booted: BootedSandbox[] = [];
  private readonly snapshotSessions = new Map<string, Set<string>>();

  public constructor(private readonly script: CoderSandboxScript) {}

  /**
   * Boots a sandbox, as `CodingSandbox.boot` does, holding pi's work for the job it's booted for.
   *
   * @param options What the coder agent boots the sandbox with.
   * @return The sandbox.
   */
  public readonly boot = async (options: BootOptions) => {
    const { files: outputs, runs = [], unmet = [] } = this.script.work(options);
    const files = new Map<string, unknown>(Object.entries(outputs));

    const held = new Set(
      options.snapshotId && this.snapshotSessions.get(options.snapshotId),
    );

    const template = await templateTag();
    const base = fakeSandbox();
    const snapshots: string[] = [];
    let commits = 0;

    const continued =
      options.session !== undefined &&
      [options.session.id, options.session.forkFrom].some(
        (id) => id !== undefined && held.has(id),
      );

    const write = async (written: SandboxFile[]) => {
      for (const file of written) {
        files.set(file.path, await bytesOf(file));
      }
    };

    const sandbox = {
      ...base,
      fromSnapshot: options.snapshotId !== undefined,
      template,
      checkpoint: { ...base.checkpoint, template },
      continuesEarlierSession: vi.fn(async () => continued),
      forksSession: vi.fn(
        async () => continued && options.session?.forkFrom !== undefined,
      ),
      code: vi.fn(
        async (_options: CodingRunOptions): Promise<CodingRunResult> => {
          const result = {
            summary: "Done.",
            failure: undefined,
            commitCount: 1,
            question: undefined,
            gate: undefined,
            ...runs.shift(),
          };

          if (options.job === "review") {
            files.set(ACCEPTANCE_FILE_PATH, judged(files, unmet));
          }

          commits += result.commitCount;

          return result;
        },
      ),
      review: vi.fn(async (_options: CodingRunOptions) => ({
        summary: "Reviewed.",
        failure: undefined,
        acceptance: judged(files, unmet),
        review: undefined,
      })),
      readJsonFile: vi.fn(async (path: string, schema: JsonFileSchema) => {
        const parsed = schema.safeParse(jsonOf(files.get(path)));

        return parsed.success ? parsed.data : undefined;
      }),
      readTextFile: vi.fn(async (path: string) => textOf(files.get(path))),
      writeFiles: vi.fn(write),
      upload: vi.fn(async (uploads: RemoteFile[], directory: string) => {
        const paths = uploadNames(uploads).map(
          (name) => `${directory}/${name}`,
        );

        await write(
          uploads.map((upload, index) => ({
            path: paths[index]!,
            data: upload.stream(),
          })),
        );

        return {
          taken: uploads.map(({ name }, index) => ({
            name,
            path: paths[index]!,
            bytes: 0,
          })),
          skipped: [],
        };
      }),
      replaceDirectory: vi.fn(
        async (directory: string, written: SandboxFile[]) => {
          [...files.keys()]
            .filter((path) => path.startsWith(`${directory}/`))
            .forEach((path) => files.delete(path));

          await write(written);
        },
      ),
      unpack: vi.fn(async (archive: string, directory: string) => {
        const bytes = files.get(archive);

        if (!(bytes instanceof Uint8Array)) {
          return false;
        }

        const unpacked = await unzip(bytes).catch(() => undefined);

        Object.entries(unpacked ?? {}).forEach(([path, data]) =>
          files.set(`${directory}/${path}`, data),
        );

        return unpacked !== undefined;
      }),
      commitCountSinceCheckout: vi.fn(async () => commits),
      snapshot: vi.fn(async () => {
        const snapshotId = `snapshot-${this.snapshotSessions.size + 1}`;

        this.snapshotSessions.set(
          snapshotId,
          new Set([...held, ...(options.session ? [options.session.id] : [])]),
        );

        snapshots.push(snapshotId);

        return snapshotId;
      }),
    };

    this.booted.push({
      options,
      files,
      code: sandbox.code,
      snapshots,
      text: (path) => textOf(files.get(path)),
    });

    return sandbox as unknown as CodingSandbox;
  };

  public holding({ text }: Proposal) {
    return this.booted.filter(
      (candidate) => candidate.text(REQUEST_FILE_PATH) === `${text.trim()}\n`,
    );
  }

  public of(proposal: Proposal) {
    const holding = this.holding(proposal);

    if (holding.length !== 1) {
      throw new Error(
        `${holding.length} coder sandboxes hold the request "${proposal.text.slice(0, 60)}..."`,
      );
    }

    return holding[0]!;
  }
}

import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  FixtureSite,
  ResProject,
  ResRun,
  SeenRequest,
  SitePage,
} from "./types.js";

const RES_SCRIPT = fileURLToPath(
  new URL("../template/res/res.py", import.meta.url),
);

const FIXTURES_DIR = fileURLToPath(new URL("./fixtures/", import.meta.url));

/** The interpreter the tests run `res` with, which a developer points at one that has the template's packages. */
export const PYTHON = process.env.RES_TEST_PYTHON || "python3";

const succeeds = (command: string, args: string[]) =>
  spawnSync(command, args, { stdio: "ignore" }).status === 0;

export const HAS_PYTHON = succeeds(PYTHON, [
  "-c",
  "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)",
]);

export const hasModule = (name: string) =>
  HAS_PYTHON && succeeds(PYTHON, ["-c", `import ${name}`]);

export const hasCommand = (name: string) => succeeds(name, ["--version"]);

export const HAS_BROWSER =
  hasModule("playwright") &&
  succeeds(PYTHON, [
    "-c",
    "from playwright.sync_api import sync_playwright\nwith sync_playwright() as session:\n    session.chromium.launch().close()",
  ]);

export const fixture = (name: string) =>
  readFileSync(join(FIXTURES_DIR, name), "utf8");

/**
 * Makes an empty project in a temporary directory and a way to run `res` in it, as a sandbox's shell would.
 *
 * @return The project's directories, with helpers to run `res` and other Python scripts and to read and write its files.
 */
export const resProject = (): ResProject => {
  const home = mkdtempSync(join(tmpdir(), "res-"));
  const project = join(home, "project");

  mkdirSync(project);

  const python = (args: string[], env: Record<string, string> = {}) =>
    new Promise<ResRun>((resolve) => {
      execFile(
        PYTHON,
        args,
        {
          cwd: project,
          env: {
            ...process.env,
            PYTHONWARNINGS: "ignore",
            PYTHONDONTWRITEBYTECODE: "1",
            RES_HOME: home,
            ...env,
          },
          encoding: "utf8",
        },
        (error, stdout, stderr) =>
          resolve({
            code: error ? Number(error.code ?? 1) : 0,
            stdout,
            stderr,
          }),
      );
    });

  return {
    home,
    project,
    python,
    res: (args, env) => python([RES_SCRIPT, ...args], env),
    read: (path) => readFileSync(join(project, path), "utf8"),
    write: (path, text) => {
      mkdirSync(dirname(join(project, path)), { recursive: true });
      writeFileSync(join(project, path), text);
    },
  };
};

/**
 * Serves fixtures on localhost, so `res` reads pages and searches without reaching a real host.
 *
 * Postcondition: the caller must `close()` the site.
 *
 * @param pages What each path answers, which a test may change while the site runs.
 * @return The site, with every request it has received.
 */
export const fixtureSite = async (
  pages: Record<string, SitePage>,
): Promise<FixtureSite> => {
  const served = new Map(Object.entries(pages));
  const seen: SeenRequest[] = [];

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];

    request.on("data", (chunk: Buffer) => chunks.push(chunk));

    request.on("end", () => {
      const path = (request.url ?? "/").split("?")[0] ?? "/";
      const page = served.get(path);

      seen.push({
        method: request.method ?? "GET",
        path,
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });

      response.writeHead(page?.status ?? (page ? 200 : 404), {
        "Content-Type": page?.type ?? "text/plain",
      });

      response.end(page?.body ?? "Not found");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  const { port } = server.address() as AddressInfo;

  return {
    url: (path) => `http://127.0.0.1:${port}${path}`,
    pages: served,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

/**
 * Writes a PDF by hand, a page per entry, so tests need no package to have one to read.
 *
 * @param pages The line of text on each page.
 * @return The PDF's bytes.
 */
export const pdfOf = (pages: string[]) => {
  const kids = pages.map((_, index) => `${4 + index * 2} 0 R`).join(" ");

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...pages.flatMap((text, index) => {
      const stream = `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/g, "\\$&")}) Tj ET`;

      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`,
        `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      ];
    }),
  ];

  const offsets: number[] = [];

  const body = objects.reduce((text, object, index) => {
    offsets.push(text.length);

    return `${text}${index + 1} 0 obj\n${object}\nendobj\n`;
  }, "%PDF-1.4\n");

  const table = offsets
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("");

  return Buffer.from(
    `${body}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${table}` +
      `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`,
    "latin1",
  );
};

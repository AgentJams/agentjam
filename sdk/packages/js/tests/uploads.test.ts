import { createHash } from "node:crypto";
import { truncate, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fileAt } from "../src/index.js";
import { maxFormBytes, uploadFile } from "../src/relay/uploads.js";

type Received = { method: string; path: string; body: Buffer };

type Handler = (request: Received, response: ServerResponse) => boolean;

type Route = (request: Received, response: ServerResponse) => unknown;

const mebibyte = 1024 * 1024;

const partSize = 4 * mebibyte;

const readBody = async (request: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);

  return Buffer.concat(chunks);
};

const answer = (response: ServerResponse, data: unknown, status = 200) =>
  response
    .writeHead(status, { "content-type": "application/json" })
    .end(JSON.stringify({ data }));

const hash = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

const openSparse = async (size: number) => {
  const path = join(tmpdir(), `agentjam-${crypto.randomUUID()}.bin`);
  await writeFile(path, "");
  await truncate(path, size);

  return fileAt(path, { name: "big.bin" });
};

const patterned = (size: number) => {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index++) bytes[index] = index % 251;

  return bytes;
};

async function* streamOf(bytes: Uint8Array, pieceSize = mebibyte) {
  for (let start = 0; start < bytes.length; start += pieceSize) {
    yield bytes.subarray(start, start + pieceSize);
  }
}

describe("uploadFile", () => {
  let server: Server;
  let origin: string;
  let prefix: string;
  let base: string;
  let account: { apiUrl: string; apiKey: string };
  let received: Received[];
  let override: Handler;
  let active = 0;
  let mostActive = 0;

  const route: Route = (request, response) => {
    const { method, path, body } = request;
    const session = { uploadId: "s1", partSize, maxParts: 100 };

    if (method === "POST" && path === "/uploads") {
      return answer(response, {
        uploadId: "u1",
        url: `${base}/form`,
        fields: { key: "uploads/agents/alice/u1" },
      });
    }

    if (method === "POST" && path === "/uploads/sessions") {
      const { size } = JSON.parse(body.toString()) as { size?: number };
      const maxParts = size === undefined ? 100 : Math.ceil(size / partSize);

      return answer(response, { ...session, maxParts });
    }

    if (method === "POST" && path === "/uploads/sessions/s1/parts") {
      const { parts } = JSON.parse(body.toString()) as {
        parts: { number: number }[];
      };

      return answer(response, {
        parts: parts.map(({ number }) => ({
          number,
          url: `${base}/parts/${number}`,
        })),
      });
    }

    if (path === "/uploads/sessions/s1/complete") {
      return answer(response, { uploadId: "s1" });
    }

    if (method === "DELETE") return answer(response, null);

    return response.writeHead(method === "POST" ? 204 : 200).end();
  };

  const findParts = () =>
    received
      .filter(({ method }) => method === "PUT")
      .toSorted((left, right) =>
        left.path.localeCompare(right.path, "en", { numeric: true }),
      );

  beforeAll(async () => {
    server = createServer((request, response) => {
      const url = request.url ?? "";
      if (!url.startsWith(`${prefix}/`)) {
        request.resume();
        response.writeHead(410).end();
        return;
      }

      const [log, handle, path] = [
        received,
        override,
        url.slice(prefix.length),
      ];
      active += 1;
      mostActive = Math.max(mostActive, active);

      void readBody(request)
        .then((body) => {
          const entry = { method: request.method ?? "", path, body };

          log.push(entry);
          if (!handle(entry, response)) route(entry, response);
        })
        .catch(() => {})
        .finally(() => {
          active -= 1;
        });
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    prefix = `/${crypto.randomUUID()}`;
    base = `${origin}${prefix}`;
    account = { apiUrl: base, apiKey: "key" };
    received = [];
    override = () => false;
    mostActive = 0;
  });

  it("uploads a file of up to 32 MiB in one form", async () => {
    const uploadId = await uploadFile(
      account,
      "alice",
      new File(["a,b"], "q.csv"),
    );

    expect(uploadId).toBe("u1");
    expect(received.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "POST /uploads",
      "POST /form",
    ]);
  });

  it("uploads a larger file on disk in parts of the session's size, a few at a time", async () => {
    const file = await openSparse(maxFormBytes + 2 * mebibyte);

    const uploadId = await uploadFile(account, "alice", file);

    const [opened] = received.filter(
      ({ path }) => path === "/uploads/sessions",
    );
    const parts = findParts();

    expect(uploadId).toBe("s1");
    expect(JSON.parse(opened!.body.toString())).toEqual({
      name: "big.bin",
      mimeType: "application/octet-stream",
      size: maxFormBytes + 2 * mebibyte,
    });
    expect(parts.map(({ body }) => body.length)).toEqual([
      ...Array.from({ length: 8 }, () => partSize),
      2 * mebibyte,
    ]);
    expect(mostActive).toBeGreaterThan(1);
    expect(mostActive).toBeLessThanOrEqual(4);
    expect(received.at(-1)?.path).toBe("/uploads/sessions/s1/complete");
  });

  it("uploads a short stream in one form", async () => {
    const bytes = patterned(3 * mebibyte);

    await uploadFile(account, "alice", {
      name: "short.bin",
      type: "",
      stream: streamOf(bytes),
    });

    const [form] = received.filter(({ path }) => path === "/form");

    expect(form?.body.includes(Buffer.from(bytes.subarray(0, 64)))).toBe(true);
    expect(received.some(({ path }) => path.includes("sessions"))).toBe(false);
  });

  it("uploads a long stream in exact parts without knowing its size", async () => {
    const bytes = patterned(maxFormBytes + 5 * mebibyte + 7);

    await uploadFile(account, "alice", {
      name: "long.bin",
      type: "application/x-ndjson",
      stream: streamOf(bytes, 3 * mebibyte + 1),
    });

    const [opened] = received.filter(
      ({ path }) => path === "/uploads/sessions",
    );
    const parts = findParts();

    expect(JSON.parse(opened!.body.toString())).toEqual({
      name: "long.bin",
      mimeType: "application/x-ndjson",
    });
    expect(
      parts.slice(0, -1).every(({ body }) => body.length === partSize),
    ).toBe(true);
    expect(hash(Buffer.concat(parts.map(({ body }) => body)))).toBe(
      hash(bytes),
    );
  });

  it("retries a part storage fails or refuses as expired, signing it afresh", async () => {
    const failures = new Map([
      ["/parts/2", 503],
      ["/parts/3", 403],
    ]);
    override = ({ path }, response) => {
      const status = failures.get(path);
      if (status === undefined) return false;

      failures.delete(path);
      response.writeHead(status).end();
      return true;
    };

    const file = await openSparse(maxFormBytes + 1);
    await uploadFile(account, "alice", file);

    const signed = received
      .filter(({ path }) => path.endsWith("/parts"))
      .map(
        ({ body }) =>
          (JSON.parse(body.toString()) as { parts: { number: number }[] })
            .parts[0]!.number,
      );

    expect(signed.filter((number) => number === 2)).toHaveLength(2);
    expect(signed.filter((number) => number === 3)).toHaveLength(2);
    expect(received.at(-1)?.path).toBe("/uploads/sessions/s1/complete");
  });

  it("aborts the session when storage refuses a part outright", async () => {
    override = ({ method }, response) => {
      if (method !== "PUT") return false;

      response.writeHead(400).end();
      return true;
    };

    const file = await openSparse(maxFormBytes + 1);

    await expect(uploadFile(account, "alice", file)).rejects.toThrow(
      'Couldn\'t upload "big.bin": storage answered with 400',
    );
    expect(received).toContainEqual(
      expect.objectContaining({
        method: "DELETE",
        path: "/uploads/sessions/s1",
      }),
    );
  });

  it("aborts the session along with the signal", async () => {
    const controller = new AbortController();
    override = ({ method }) => {
      if (method === "PUT") controller.abort(new Error("Stopped"));

      return false;
    };

    const file = await openSparse(maxFormBytes + 1);

    await expect(
      uploadFile(account, "alice", file, controller.signal),
    ).rejects.toThrow("Stopped");
    await expect
      .poll(() => received.map(({ method }) => method))
      .toContain("DELETE");
  });

  it("throws the API's reason when it refuses the session", async () => {
    override = ({ path }, response) => {
      if (path !== "/uploads/sessions") return false;

      answer(response, { message: "Uploads are capped at 5 GiB" }, 413);
      return true;
    };

    const file = await openSparse(maxFormBytes + 1);

    await expect(uploadFile(account, "alice", file)).rejects.toThrow(
      'Couldn\'t upload "big.bin": Uploads are capped at 5 GiB',
    );
  });
});

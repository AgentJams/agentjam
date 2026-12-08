import { readFile, stat } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  constructLinkedFile,
  constructMemoryFile,
  constructUnavailableFile,
  type FileAccess,
  FileReceiver,
  findFileSource,
} from "../src/files.js";
import { AgentJamError } from "../src/index.js";
import type { FileRef, TextRef } from "../src/protocol.js";

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

const content = Buffer.from("0123456789abcdefghij");

const details = { id: "f1", name: "notes.txt", mimeType: "text/plain" };

const access: FileAccess = {
  maxBufferedBytes: 1024,
  retry: { initialDelay: 0, maxDelay: 0 },
};

const serveRange = (request: IncomingMessage, response: ServerResponse) => {
  const start = Number(/bytes=(\d+)-/.exec(request.headers.range ?? "")?.[1]);

  response
    .writeHead(206, { etag: '"v1"', "content-length": content.length - start })
    .end(content.subarray(start));
};

const drop = (response: ServerResponse, sent: number) => {
  response.writeHead(200, { etag: '"v1"', "content-length": content.length });
  response.write(content.subarray(0, sent), () => response.destroy());
};

describe("linked files", () => {
  let server: Server;
  let base: string;
  let handle: Handler;
  let received: IncomingMessage["headers"][];

  beforeAll(async () => {
    server = createServer((request, response) => {
      received.push(request.headers);
      handle(request, response);
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    received = [];
    handle = (_request, response) =>
      response.writeHead(200, { etag: '"v1"' }).end(content);
  });

  it("downloads nothing until read", async () => {
    const file = constructLinkedFile(details, `${base}/f`, access);

    expect(file).toMatchObject({ ...details, type: "file" });
    expect(received).toEqual([]);

    await expect(file.text()).resolves.toBe(content.toString());
    expect(received).toHaveLength(1);
  });

  it("resumes a dropped download from the last byte it received, if the file is unchanged", async () => {
    handle = (request, response) =>
      request.headers.range ? serveRange(request, response) : drop(response, 8);

    const file = constructLinkedFile(details, `${base}/f`, access);

    await expect(file.text()).resolves.toBe(content.toString());
    expect(received[1]).toMatchObject({
      range: "bytes=8-",
      "if-match": '"v1"',
    });
  });

  it("refuses to resume once storage ignores the range", async () => {
    let requests = 0;
    handle = (_request, response) =>
      ++requests === 1
        ? drop(response, 8)
        : response.writeHead(200).end(content);

    const file = constructLinkedFile(details, `${base}/f`, access);

    await expect(file.text()).rejects.toThrow(
      "Couldn't resume file notes.txt: storage ignored the requested range",
    );
  });

  it("says the file changed when storage refuses the resumed range's etag", async () => {
    handle = (request, response) =>
      request.headers.range ? response.writeHead(412).end() : drop(response, 8);

    const file = constructLinkedFile(details, `${base}/f`, access);

    await expect(file.text()).rejects.toThrow(
      "Couldn't download file notes.txt: the file changed while it downloaded",
    );
  });

  it("renews an expired link once and reads through the fresh one", async () => {
    handle = (request, response) =>
      request.url === "/fresh"
        ? response.writeHead(200).end(content)
        : response.writeHead(403).end();

    const relink = vi.fn<() => Promise<string>>(async () => `${base}/fresh`);
    const file = constructLinkedFile(details, `${base}/stale`, {
      ...access,
      relink,
    });

    await expect(file.text()).resolves.toBe(content.toString());
    expect(relink).toHaveBeenCalledOnce();
  });

  it("gives up when the renewed link is refused too", async () => {
    handle = (_request, response) => response.writeHead(403).end();
    const relink = vi.fn<() => Promise<string>>(async () => `${base}/fresh`);
    const file = constructLinkedFile(details, `${base}/stale`, {
      ...access,
      relink,
    });

    await expect(file.text()).rejects.toThrow(
      "Couldn't download file notes.txt: storage answered with 403",
    );
    expect(relink).toHaveBeenCalledOnce();
  });

  it("retries storage's failures until five in a row", async () => {
    handle = (_request, response) => response.writeHead(503).end();
    const file = constructLinkedFile(details, `${base}/f`, access);

    await expect(file.text()).rejects.toThrow(
      "Couldn't download file notes.txt: storage answered with 503",
    );
    expect(received).toHaveLength(6);
  });

  it("doesn't retry a file storage can't find", async () => {
    handle = (_request, response) => response.writeHead(404).end();
    const file = constructLinkedFile(details, `${base}/f`, access);

    await expect(file.text()).rejects.toBeInstanceOf(AgentJamError);
    expect(received).toHaveLength(1);
  });

  it("refuses to buffer a file over maxBufferedBytes before downloading it", async () => {
    const file = constructLinkedFile({ ...details, size: 2048 }, `${base}/f`, {
      ...access,
      maxBufferedBytes: 1024,
    });

    await expect(file.bytes()).rejects.toThrow(
      "Can't read file notes.txt into memory, since it's over the 1024-byte maxBufferedBytes. Read it with stream() or save() instead",
    );
    expect(received).toEqual([]);
  });

  it("stops buffering a file of unknown size once it passes maxBufferedBytes", async () => {
    const file = constructLinkedFile(details, `${base}/f`, {
      ...access,
      maxBufferedBytes: 10,
    });

    await expect(file.file()).rejects.toThrow("over the 10-byte");
  });

  it("streams a file past maxBufferedBytes", async () => {
    const file = constructLinkedFile(details, `${base}/f`, {
      ...access,
      maxBufferedBytes: 1,
    });

    const pieces: Uint8Array[] = [];
    for await (const piece of file.stream()) pieces.push(piece);

    expect(Buffer.concat(pieces).equals(content)).toBe(true);
  });

  it("saves a file to disk", async () => {
    const path = join(tmpdir(), `agentjam-${crypto.randomUUID()}.txt`);
    const file = constructLinkedFile(details, `${base}/f`, access);

    await file.save(path);

    expect((await readFile(path)).equals(content)).toBe(true);
  });

  it("removes a partly saved file when its download fails", async () => {
    handle = (request, response) =>
      request.headers.range ? response.writeHead(404).end() : drop(response, 8);

    const path = join(tmpdir(), `agentjam-${crypto.randomUUID()}.txt`);
    const file = constructLinkedFile(details, `${base}/f`, access);

    await expect(file.save(path)).rejects.toThrow("storage answered with 404");
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("files in memory", () => {
  it("read as linked files do, reporting their size", async () => {
    const file = constructMemoryFile(details, new Blob([content]), access);

    expect(file.size).toBe(content.length);
    await expect(file.text()).resolves.toBe(content.toString());
    await expect(file.file()).resolves.toMatchObject({
      name: "notes.txt",
      type: "text/plain",
    });
  });
});

describe("unavailable files", () => {
  it("fail every read with their reason", async () => {
    const file = constructUnavailableFile(details, "No copy was kept", access);

    await expect(file.bytes()).rejects.toThrow("No copy was kept");
  });
});

describe("FileReceiver", () => {
  const readNothing = vi.fn<(text: TextRef) => Promise<string>>();

  it("renews links through the task a file belongs to", async () => {
    const linkFile = vi.fn<(file: FileRef) => Promise<string>>(
      async () => "https://fresh.example",
    );
    const receiver = new FileReceiver(64, linkFile, readNothing);

    const { maxBufferedBytes, source, relink } = receiver.accessFile(
      { requester: "alice", taskId: "t1" },
      "artifact",
      "a1",
    );

    expect(maxBufferedBytes).toBe(64);
    await expect(relink?.()).resolves.toBe("https://fresh.example");
    expect(linkFile).toHaveBeenCalledWith(source);
    expect(source).toEqual({
      requester: "alice",
      taskId: "t1",
      kind: "artifact",
      id: "a1",
    });
  });

  it("reads a text of a task whole through the task it belongs to", async () => {
    const readText = vi.fn<(text: TextRef) => Promise<string>>(
      async () => "The whole plan",
    );

    const receiver = new FileReceiver(
      64,
      vi.fn<(file: FileRef) => Promise<string>>(),
      readText,
    );

    await expect(
      receiver.readText({ requester: "alice", taskId: "t1" }, "a1"),
    ).resolves.toBe("The whole plan");

    expect(readText).toHaveBeenCalledWith({
      requester: "alice",
      taskId: "t1",
      artifactId: "a1",
    });
  });

  it("can't renew the link to a file of no task", () => {
    const receiver = new FileReceiver(
      64,
      vi.fn<(file: FileRef) => Promise<string>>(),
      readNothing,
    );

    const { source, relink } = receiver.accessFile(
      undefined,
      "attachment",
      "a1",
    );

    expect(source).toBe(undefined);
    expect(relink).toBe(undefined);
  });
});

describe("findFileSource", () => {
  const source: FileRef = {
    requester: "alice",
    taskId: "t1",
    kind: "attachment",
    id: "f1",
  };

  it("finds the task file a linked file's handle reads", () => {
    const file = constructLinkedFile(details, "https://files.example", {
      ...access,
      source,
    });

    expect(findFileSource(file)).toEqual(source);
    expect(findFileSource({ ...file })).toBe(undefined);
  });

  it("knows no task file for files linked without one, held in memory, or unavailable", () => {
    const sourced = { ...access, source };
    const files = [
      constructLinkedFile(details, "https://files.example", access),
      constructMemoryFile(details, new Blob(["x"]), sourced),
      constructUnavailableFile(details, "No copy was kept", sourced),
    ];

    expect(files.map(findFileSource)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});

import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { AgentJamError } from "../errors.js";
import type { TextRef } from "../protocol.js";
import type { AgentCard, ProfileUpdate } from "../types.js";
import type { FailedFrame, RequestFrame, ServerFrame } from "./frames.js";
import { failureOf, pastTaskToWire } from "./frames.js";
import { MemoryRelay } from "./memory.js";
import type { Connection, Relay } from "./relay.js";
import { answerGrantApi, answerGrantProxy } from "./servedGrants.js";
import { formatEvent, pingComment } from "./streams.js";

/** Options for `serveRelay()`. */
export type ServeOptions = {
  /** The interface to listen on. Defaults to `127.0.0.1`, so only this machine reaches the relay. */
  host?: string | undefined;
  /** The port to listen on, or 0 for any free one. Defaults to 7777. */
  port?: number | undefined;
  /** @internal Milliseconds between the pings that keep each session's stream alive. */
  pingInterval?: number | undefined;
};

/** A relay that `serveRelay()` serves to agents in other processes. */
export type RelayServer = {
  /** The URL `HttpRelay` reaches the relay at. */
  readonly url: string;
  /** Ends every session, which their agents hear as a lost connection, and stops serving. */
  close(): Promise<void>;
};

/** What a session's stream sends first: the session's id and its agent's card. */
export type ConnectedEvent = { session: string; card: AgentCard };

/** The request frames a served relay answers, which are the network's frames for the same requests. */
export type SessionRequest = Extract<
  RequestFrame,
  { type: "send" | "find" | "recall" | "history" }
>;

export const defaultPort = 7777;

const defaultPingInterval = 15_000;

type Session = { connection: Connection; stream: ServerResponse };

type GrantSurface = "api" | "proxy";

class MissingError extends AgentJamError {
  public override readonly name = "MissingError";
}

const unsupported = (feature: string) =>
  new AgentJamError(`The served relay doesn't ${feature}`);

const statusOf = (error: unknown, { code }: Pick<FailedFrame, "code">) => {
  if (error instanceof MissingError) return 404;
  if (code === "conflict") return 409;

  return code === "internal" ? 500 : 400;
};

const reply = (
  response: ServerResponse,
  status: number,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  body === undefined
    ? response.writeHead(status, headers).end()
    : response
        .writeHead(status, { ...headers, "content-type": "application/json" })
        .end(JSON.stringify(body));

const readJson = async <T>(request: IncomingMessage) => {
  let body = "";
  for await (const chunk of request) body += String(chunk);

  return JSON.parse(body) as T;
};

const formatUrl = (host: string, port: number) =>
  `http://${host.includes(":") ? `[${host}]` : host}:${port}`;

/** Answers the HTTP requests of agents in other processes on behalf of a relay, one session per open stream. */
class RelayHost {
  private readonly sessions = new Map<string, Session>();

  constructor(
    private readonly relay: Relay,
    private readonly pingInterval: number,
  ) {}

  public async handle(request: IncomingMessage, response: ServerResponse) {
    try {
      await this.route(request, response);
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }

      const failure = failureOf(error);
      reply(response, statusOf(error, failure), { type: "failed", ...failure });
    }
  }

  public async closeAll() {
    await Promise.all(
      [...this.sessions.keys()].map((id) => this.endSession(id)),
    );
  }

  private route(request: IncomingMessage, response: ServerResponse) {
    const { pathname, searchParams } = new URL(
      request.url ?? "/",
      "http://relay",
    );

    const [resource, id = "", action, ...rest] = pathname
      .split("/")
      .slice(1)
      .map(decodeURIComponent);

    const path = [resource, id && ":id", action].filter(Boolean).join("/");

    switch (`${request.method} /${path}`) {
      case "POST /agents":
        return this.createAgent(request, response);

      case "PATCH /agents/:id":
        return this.updateAgent(id, request, response);

      case "GET /agents/:id/stream":
        return this.openStream(id, searchParams, response);

      case "POST /sessions/:id/requests":
        return this.answer(this.findSession(id), request, response);

      case "POST /sessions/:id/texts":
        return this.readText(this.findSession(id), request, response);

      case "POST /sessions/:id/uploads":
        return this.storeUpload(
          this.findSession(id),
          searchParams,
          request,
          response,
        );

      case "DELETE /sessions/:id":
        return this.closeSession(id, response);

      case "GET /sessions/:id/credentials":
      case "POST /sessions/:id/credentials":
        return this.answerGrants(this.findSession(id), "api", rest, {
          request,
          response,
          query: searchParams,
        });

      case "POST /sessions/:id/proxy":
        return this.answerGrants(this.findSession(id), "proxy", rest, {
          request,
          response,
          query: searchParams,
        });

      default:
        throw new MissingError(`No route for ${request.method} ${pathname}`);
    }
  }

  private async createAgent(
    request: IncomingMessage,
    response: ServerResponse,
  ) {
    const { name, profile } = await readJson<{
      name: string;
      profile: ProfileUpdate;
    }>(request);

    reply(response, 200, await this.relay.create(name, profile));
  }

  private async updateAgent(
    name: string,
    request: IncomingMessage,
    response: ServerResponse,
  ) {
    const { profile } = await readJson<{ profile: ProfileUpdate }>(request);

    reply(response, 200, await this.relay.update(name, profile));
  }

  private async openStream(
    name: string,
    params: URLSearchParams,
    response: ServerResponse,
  ) {
    const session = crypto.randomUUID();
    const opened = Promise.withResolvers<void>();
    const left = new Promise((resolve) => response.once("close", resolve));
    const write = (text: string) => {
      if (response.writable) response.write(text);
    };

    // WARNING: the relay may deliver before connect() resolves, so deliveries wait for the connected event.
    const connection = await this.relay.connect(
      name,
      async (envelope) => {
        await opened.promise;
        write(formatEvent("deliver", envelope));
      },
      {},
      {
        instanceId: params.get("instanceId") ?? undefined,
        messages: params.get("messages") !== "false",
      },
    );

    this.sessions.set(session, { connection, stream: response });
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });

    write(formatEvent("connected", { session, card: connection.card }));
    opened.resolve();

    const ping = setInterval(() => write(pingComment), this.pingInterval);
    void left.then(() => {
      clearInterval(ping);
      return this.endSession(session);
    });
  }

  private async answer(
    { connection }: Session,
    request: IncomingMessage,
    response: ServerResponse,
  ) {
    const frame = await readJson<SessionRequest>(request);

    reply(response, 200, await this.answerFrame(connection, frame));
  }

  private async answerFrame(
    connection: Connection,
    frame: SessionRequest,
  ): Promise<ServerFrame> {
    const { ref } = frame;

    switch (frame.type) {
      case "send":
        await connection.send(frame.envelope);
        return { type: "sent", ref };

      case "find":
        return {
          type: "found",
          ref,
          cards: await connection.find(frame.query),
        };

      case "recall":
        if (!connection.recall) throw unsupported("keep tasks");

        return {
          type: "recalled",
          ref,
          task: await connection.recall(frame.task),
        };

      case "history": {
        if (!connection.history) throw unsupported("keep tasks");

        const { tasks, next } = await connection.history(
          frame.anchor,
          frame.query,
        );

        return {
          type: "chronicled",
          ref,
          tasks: tasks.map(pastTaskToWire),
          ...(next === undefined ? {} : { next }),
        };
      }

      default: {
        const unknown: never = frame;
        throw new AgentJamError(
          `The served relay doesn't answer ${JSON.stringify(unknown)}`,
        );
      }
    }
  }

  private async readText(
    { connection }: Session,
    request: IncomingMessage,
    response: ServerResponse,
  ) {
    if (!connection.readText) throw unsupported("keep texts");

    const text = await connection.readText(await readJson<TextRef>(request));

    reply(response, 200, { text });
  }

  private async storeUpload(
    { connection }: Session,
    params: URLSearchParams,
    request: IncomingMessage,
    response: ServerResponse,
  ) {
    if (!connection.upload) throw unsupported("store files");

    const uploadId = await connection.upload({
      name: params.get("name") ?? "upload",
      type: params.get("type") ?? "",
      stream: request,
    });

    reply(response, 200, { uploadId });
  }

  /** Answers a session's request to the grant API or credential proxy its connection reaches OAuth grants through. */
  private async answerGrants(
    { connection }: Session,
    surface: GrantSurface,
    [scope, ...path]: string[],
    {
      request,
      response,
      query,
    }: {
      request: IncomingMessage;
      response: ServerResponse;
      query: URLSearchParams;
    },
  ) {
    const channel = connection.credentials?.oauth;
    if (scope !== "oauth") {
      throw new MissingError(`No route for ${request.method} ${request.url}`);
    }
    if (!channel) throw unsupported("keep OAuth grants");

    const route = `${request.method} ${path.join("/")}`;
    const body =
      request.method === "POST" ? await readJson(request) : undefined;
    const {
      status,
      body: answer,
      headers,
    } = surface === "api"
      ? await answerGrantApi(channel, route, body, query)
      : await answerGrantProxy(channel, route, body);

    reply(response, status, answer, headers);
  }

  private async closeSession(id: string, response: ServerResponse) {
    await this.endSession(id);

    reply(response, 204);
  }

  private findSession(id: string) {
    const session = this.sessions.get(id);
    if (!session) throw new MissingError(`No session ${id} is open`);

    return session;
  }

  private async endSession(id: string) {
    const session = this.sessions.get(id);
    if (!session) return;

    this.sessions.delete(id);
    await session.connection.close();
    if (session.stream.writable) session.stream.end();
  }
}

/**
 * Serves a relay over HTTP, so agents in other processes or languages connect to it through `HttpRelay`. The relay
 * defaults to a fresh `MemoryRelay`, and the server only listens on this machine unless `host` says otherwise. Each
 * session reaches the OAuth grants its connection keeps through routes only its own session id opens.
 *
 * @param relay The relay to serve.
 * @param options Where to listen.
 * @returns The running server, with the URL agents reach it at.
 */
export const serveRelay = async (
  relay: Relay = new MemoryRelay(),
  options: ServeOptions = {},
): Promise<RelayServer> => {
  // WARNING: Destructuring in the signature leaks the internal `pingInterval` option into the published types.
  const {
    host = "127.0.0.1",
    port = defaultPort,
    pingInterval = defaultPingInterval,
  } = options;

  const relayHost = new RelayHost(relay, pingInterval);
  const server = createServer(
    (request, response) => void relayHost.handle(request, response),
  );

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });

  const { port: bound } = server.address() as AddressInfo;

  return {
    url: formatUrl(host, bound),
    close: async () => {
      await relayHost.closeAll();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
};

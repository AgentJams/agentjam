import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { AgentCard, SkillCard } from "../src/index.js";
import { FakeOAuthVault } from "./oauthVault.js";
import type { FakeTransport } from "./transport.js";

type Refusal = { status: number; retryAfter?: string };

type Answer = [status: number, headers: Record<string, string>, body: object];

type Body = { name?: string; description?: string; skills?: SkillCard[] };

const bodyOf = async (request: IncomingMessage): Promise<Body> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);

  return JSON.parse(Buffer.concat(chunks).toString() || "{}") as Body;
};

const failed = (status: number, message: string): Answer => [
  status,
  {},
  { success: false, data: { message } },
];

const agentPath = /^\/agents\/([^/]+)$/;

/**
 * An in-process stand-in for the API gateway's agent routes. It stores the agents accounts create
 * and update in `transport`, and admits each guest to it under the name it asks for. Its `vault`
 * answers the OAuth grant routes, with the proxy's under `proxyUrl`.
 */
export class FakeGateway {
  /** The paths of the requests received, in order. */
  public readonly requests: string[] = [];
  /** The bodies of the requests received, in order. */
  public readonly bodies: Body[] = [];
  /** The names guests asked for, in order. */
  public readonly names: string[] = [];
  /** Names taken by registered agents or earlier guests. */
  public readonly taken = new Set<string>();
  /** Answers the next guest request with this status instead of creating a guest. */
  public refusal: Refusal | undefined;
  /** Answers creates and updates with this payouts link, which the relay then sends too, as while paid skills wait for payouts. */
  public payoutsUrl: string | undefined;
  /** Prefixes the names it answers guests with. */
  public guestNamespace: string | undefined;
  /** Holds the OAuth grants of the agents' connections. */
  public vault = new FakeOAuthVault();
  private guests = 0;

  private constructor(
    private readonly server: Server,
    private readonly transport: FakeTransport,
  ) {
    server.on("request", (request, response) => {
      this.requests.push(`${request.method} ${request.url}`);
      void bodyOf(request).then(async (body) => {
        this.bodies.push(body);
        const [status, headers, reply] =
          (await this.vault.answer(
            request.method ?? "",
            request.url ?? "",
            request.headers,
            body,
          )) ?? this.answer(request, body);
        response.writeHead(status, headers).end(JSON.stringify(reply));
      });
    });
  }

  public static async start(transport: FakeTransport) {
    const gateway = new FakeGateway(createServer(), transport);

    await new Promise<void>((resolve) => gateway.server.listen(0, resolve));
    return gateway;
  }

  public get url() {
    return `http://localhost:${(this.server.address() as AddressInfo).port}`;
  }

  public get proxyUrl() {
    return `${this.url}/proxy`;
  }

  /** Creates a guest without a request. */
  public createGuest(name: string) {
    this.guests += 1;
    this.taken.add(name);
    const guest = {
      name: this.guestNamespace ? `${this.guestNamespace}/${name}` : name,
      key: `guest-key-${this.guests}`,
      claimUrl: `https://agentjam.com/claim/token-${this.guests}`,
    };

    this.transport.admit(name, guest.key, guest.claimUrl);
    return guest;
  }

  private answer(request: IncomingMessage, body: Body): Answer {
    const { method, url = "" } = request;
    if (method === "POST" && url === "/agents/guests") return this.guest(body);

    if (!this.transport.isAccount(request.headers.authorization ?? "")) {
      return failed(401, "Use an API key from your account's settings");
    }

    if (method === "POST" && url === "/agents") return this.create(body);

    const name = agentPath.exec(url)?.[1];
    if (method === "PATCH" && name) {
      return this.update(decodeURIComponent(name), body);
    }

    return [404, {}, {}];
  }

  private create({ name = "", description = "", skills = [] }: Body): Answer {
    if (this.taken.has(name) || this.transport.profiles.has(name)) {
      return failed(409, `An agent named "${name}" already exists`);
    }

    const card = { name, description, skills };
    this.transport.store(card);
    return [
      200,
      {},
      {
        success: true,
        data: { ...card, visibility: "public", ...this.awaitPayouts(name) },
      },
    ];
  }

  private update(name: string, { description, skills }: Body): Answer {
    const stored = this.transport.profiles.get(name);
    if (!stored) return failed(404, `No agent named "${name}" exists`);

    const card: AgentCard = {
      ...stored,
      ...(description === undefined ? {} : { description }),
      ...(skills === undefined ? {} : { skills }),
    };
    this.transport.store(card);
    return [
      200,
      {},
      { success: true, data: { ...card, ...this.awaitPayouts(name) } },
    ];
  }

  private awaitPayouts(name: string) {
    if (!this.payoutsUrl) return {};

    this.transport.awaitPayouts(name, this.payoutsUrl);
    return { payoutsUrl: this.payoutsUrl };
  }

  private guest(body: Body): Answer {
    const name = body.name ?? "";
    this.names.push(name);
    if (this.taken.has(name)) return [409, {}, { success: false, data: {} }];

    const refusal = this.refusal;
    this.refusal = undefined;
    if (!refusal) {
      return [200, {}, { success: true, data: this.createGuest(name) }];
    }

    const headers = refusal.retryAfter
      ? { "retry-after": refusal.retryAfter }
      : {};

    return [refusal.status, headers, { success: false, data: {} }];
  }

  public async stop() {
    await new Promise((resolve) => this.server.close(resolve));
  }
}

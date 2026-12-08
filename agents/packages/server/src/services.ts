import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { HttpRoute } from "./types.js";

class Services {
  public serve(routes: HttpRoute[], port: number) {
    // INVARIANT: no two routes share a path, since a later route replaces an earlier one.
    const routesByPath = new Map(routes.map((route) => [route.path, route]));

    return createServer((request, response) => {
      void this.answer(routesByPath, request, response);
    }).listen(port);
  }

  private async answer(
    routesByPath: Map<string, HttpRoute>,
    request: IncomingMessage,
    response: ServerResponse,
  ) {
    const url = URL.parse(request.url ?? "/", "http://localhost");

    if (url === null) {
      response.writeHead(400).end();

      return;
    }

    const route = routesByPath.get(url.pathname);

    if (route === undefined) {
      response.writeHead(404).end();

      return;
    }

    try {
      const { status, headers, body } = await route.handle({
        url,
        headers: this.headersOf(request.headers),
        body: await this.readBody(request),
      });

      response.writeHead(status, headers).end(body);
    } catch (error) {
      console.error(`Couldn't answer ${url.pathname}`, error);
      response.writeHead(500).end();
    }
  }

  private headersOf(incoming: IncomingHttpHeaders) {
    const headers = new Headers();

    for (const [name, value] of Object.entries(incoming)) {
      for (const each of [value ?? []].flat()) {
        headers.append(name, each);
      }
    }

    return headers;
  }

  private async readBody(request: IncomingMessage) {
    const chunks: Buffer[] = [];

    for await (const chunk of request) {
      chunks.push(chunk as Buffer);
    }

    return Buffer.concat(chunks).toString("utf8");
  }
}

export const ServerServices = new Services();

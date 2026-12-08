import type { IncomingTask } from "@agentjam/sdk";
import { Secret } from "e2b";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { githubOAuth } from "../connections/constants.js";
import { GitHubServices } from "../github/services.js";
import { parseRepository } from "../github/utils.js";
import { SecretCommands } from "./commands.js";
import {
  MAX_SECRET_FORM_BYTES,
  MAX_SECRETS_PER_REPOSITORY,
  SECRET_CALLBACK_PATH,
  SECRET_LINK_POLL_MS,
  SECRET_LINK_TTL_MS,
  SECRET_MANAGE_PATH,
  SECRET_PAGE_HEADERS,
  SECRET_PAGES_PATH,
  SECRET_STATE_COOKIE,
  SECRET_TOKEN_PATTERN,
} from "./constants.js";
import type { SecretLink } from "./models.js";
import {
  secretLocationSchema,
  type IssuedSecretLink,
  type ManagementSession,
  type PageNotice,
  type SecretLinkRequest,
  type SecretPage,
  type SecretScope,
  type SecretTarget,
} from "./types.js";
import {
  cookieValue,
  isManageAction,
  isValidSecretValue,
  managePage,
  messagePage,
  randomToken,
  readLimitedBody,
  secretDescription,
  secretName,
  sha256,
} from "./utils.js";

class Services {
  public formBaseUrl() {
    return process.env.SECRET_FORM_BASE_URL || undefined;
  }

  public async secretScope(task: IncomingTask, fullName: string) {
    if (this.formBaseUrl() === undefined) {
      throw new Error(
        "Secrets can't be managed, since the agent's operator hasn't set up the secret form.",
      );
    }

    const token = await task.credentials(githubOAuth);

    const repository = await GitHubServices.waitForAccess(
      task,
      token,
      parseRepository(fullName),
      "read",
    );

    const scope = {
      principal: task.principal,
      repositoryId: repository.id,
      repository: repository.fullName,
    };

    return { token, scope };
  }

  public async issueLink(
    request: SecretLinkRequest,
  ): Promise<IssuedSecretLink> {
    const token = randomToken();
    const expiresAt = new Date(Date.now() + SECRET_LINK_TTL_MS);

    const id = await SecretCommands.createLink(
      request,
      sha256(token),
      expiresAt,
    );

    return {
      id,
      url: new URL(`${SECRET_PAGES_PATH}/${token}`, this.formBaseUrl()).href,
      expiresAt,
    };
  }

  public sendSecretLink(task: IncomingTask, text: string) {
    const relayed = new AbortController();

    task
      .send(text, {
        timeoutMs: SECRET_LINK_TTL_MS,
        signal: AbortSignal.any([task.signal, relayed.signal]),
      })
      .catch(() => undefined);

    return relayed;
  }

  public async waitForManagement(
    linkId: string,
    expiresAt: Date,
    signal: AbortSignal,
  ): Promise<ManagementSession> {
    for (;;) {
      const link = await SecretCommands.findLink(linkId);

      if (link?.usedAt) {
        return { finished: true, added: link.added, deleted: link.deleted };
      }

      if (!link || Date.now() >= expiresAt.getTime()) {
        return {
          finished: false,
          added: link?.added ?? [],
          deleted: link?.deleted ?? [],
        };
      }

      await this.pause(SECRET_LINK_POLL_MS, signal);
    }
  }

  public pause(ms: number, signal: AbortSignal) {
    return sleep(ms, undefined, { signal });
  }

  public async remove(target: SecretTarget) {
    const removed = await SecretCommands.removeSecret(target);

    if (removed) {
      await Secret.destroy(removed.secretName);
    }

    return removed !== null;
  }

  public async removeForRepository({ principal, repositoryId }: SecretScope) {
    const removed = await SecretCommands.removeForRepository(
      principal,
      repositoryId,
    );

    await Promise.all(
      removed.map((secret) => Secret.destroy(secret.secretName)),
    );

    return removed.map(secretDescription);
  }

  public async removeForPrincipal(principal: string) {
    const names = await SecretCommands.secretNamesForPrincipal(principal);

    await Promise.all(names.map((name) => Secret.destroy(name)));
    await SecretCommands.removeForPrincipal(principal);
  }

  public async servePage(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ) {
    const page = await this.page(request, url).catch(
      (error: unknown): SecretPage => {
        console.error("Couldn't serve a secret form page:", error);

        return {
          status: 500,
          html: messagePage(
            "Something went wrong",
            "Open your link again, or ask your agent for a new one.",
          ),
        };
      },
    );

    response
      .writeHead(page.status, { ...SECRET_PAGE_HEADERS, ...page.headers })
      .end(page.html);
  }

  private page(request: IncomingMessage, url: URL): Promise<SecretPage> {
    const baseUrl = this.formBaseUrl();
    const token = url.pathname.slice(SECRET_PAGES_PATH.length + 1);

    if (baseUrl === undefined) {
      return Promise.resolve({
        status: 404,
        html: messagePage("Not found", "Secrets aren't set up on this agent."),
      });
    }

    if (request.method === "GET" && url.pathname === SECRET_CALLBACK_PATH) {
      return this.finishSignIn(request, url, baseUrl);
    }

    if (request.method === "POST" && url.pathname === SECRET_MANAGE_PATH) {
      return this.manage(request, baseUrl);
    }

    if (request.method === "GET" && SECRET_TOKEN_PATTERN.test(token)) {
      return this.startSignIn(token, baseUrl);
    }

    return Promise.resolve({
      status: 404,
      html: messagePage("Not found", "There's nothing here."),
    });
  }

  private async startSignIn(
    token: string,
    baseUrl: string,
  ): Promise<SecretPage> {
    const state = randomToken();
    const link = await SecretCommands.startSignIn(sha256(token), sha256(state));

    if (!link) {
      return this.expiredPage();
    }

    return {
      status: 302,
      html: "",
      headers: {
        location: GitHubServices.signInUrl(
          new URL(SECRET_CALLBACK_PATH, baseUrl).href,
          state,
        ),
        "set-cookie": `${SECRET_STATE_COOKIE}=${state}; Path=${SECRET_PAGES_PATH}; HttpOnly; Secure; SameSite=Lax; Max-Age=${SECRET_LINK_TTL_MS / 1000}`,
      },
    };
  }

  private async finishSignIn(
    request: IncomingMessage,
    url: URL,
    baseUrl: string,
  ): Promise<SecretPage> {
    const state = url.searchParams.get("state");
    const code = url.searchParams.get("code");

    if (
      !state ||
      !code ||
      cookieValue(request.headers.cookie, SECRET_STATE_COOKIE) !== state
    ) {
      return {
        status: 400,
        html: messagePage(
          "Open the link again",
          "This sign-in didn't start from your link in this browser. Open the link your agent sent again.",
        ),
      };
    }

    const link = await SecretCommands.findSigningIn(sha256(state));

    if (!link) {
      return this.expiredPage();
    }

    const accessToken = await GitHubServices.exchangeCode(
      code,
      new URL(SECRET_CALLBACK_PATH, baseUrl).href,
    );

    const user = await this.signedInUser(accessToken);

    if (user.id !== link.githubUserId) {
      return {
        status: 403,
        html: messagePage(
          "Wrong GitHub account",
          `You're signed in to GitHub as @${user.login}, but this link is for the GitHub account connected to your agent. Sign in to GitHub as that account, then open the link again.`,
        ),
      };
    }

    const nonce = randomToken();

    const signedIn = await SecretCommands.finishSignIn(
      sha256(state),
      sha256(nonce),
      user.login,
    );

    if (!signedIn) {
      return this.expiredPage();
    }

    return {
      status: 200,
      html: await this.managementPage(signedIn, nonce),
      headers: {
        "set-cookie": `${SECRET_STATE_COOKIE}=; Path=${SECRET_PAGES_PATH}; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
      },
    };
  }

  private async signedInUser(accessToken: string) {
    try {
      return await GitHubServices.getUser(accessToken);
    } finally {
      await GitHubServices.revokeToken(accessToken).catch(console.error);
    }
  }

  private async managementPage(
    link: SecretLink,
    nonce: string,
    notice?: PageNotice,
  ) {
    return managePage(
      link.repository,
      link.signedInAs ?? "",
      nonce,
      await SecretCommands.listForRepository(link.principal, link.repositoryId),
      notice,
    );
  }

  private async manage(
    request: IncomingMessage,
    baseUrl: string,
  ): Promise<SecretPage> {
    const form = await this.readForm(request, baseUrl);

    if (!(form instanceof URLSearchParams)) {
      return form;
    }

    const nonce = form.get("nonce") ?? "";
    const action = form.get("action") ?? "";

    if (!isManageAction(action)) {
      return {
        status: 400,
        html: messagePage("Not allowed", "Use the buttons on the page."),
      };
    }

    switch (action) {
      case "add":
        return this.addSecret(nonce, form);

      case "done":
        return this.finishManaging(nonce);

      case "delete":
      case "delete-all":
        return this.deleteSecrets(nonce, action, form);

      default: {
        const unhandled: never = action;

        return unhandled;
      }
    }
  }

  private async addSecret(
    nonce: string,
    form: URLSearchParams,
  ): Promise<SecretPage> {
    const nextNonce = randomToken();

    const link = await SecretCommands.rotateNonce(
      sha256(nonce),
      sha256(nextNonce),
    );

    if (!link) {
      return this.stalePage();
    }

    const notice = await this.addFromForm(
      link._id.toString(),
      link,
      form,
    ).catch((error: unknown): PageNotice => {
      console.error("Couldn't store a secret:", error);

      return {
        tone: "error",
        text: "The secret couldn't be stored. Try again.",
      };
    });

    return {
      status: 200,
      html: await this.managementPage(link, nextNonce, notice),
    };
  }

  private async addFromForm(
    linkId: string,
    link: SecretLink,
    form: URLSearchParams,
  ): Promise<PageNotice> {
    const location = secretLocationSchema.safeParse({
      host: form.get("host") ?? "",
      header: form.get("header") || undefined,
      prefix: form.get("prefix") ?? "",
    });

    const value = form.get("value") ?? "";

    if (!location.success) {
      return {
        tone: "error",
        text:
          location.error.issues[0]?.message ?? "Check the secret's details.",
      };
    }

    if (!isValidSecretValue(value)) {
      return {
        tone: "error",
        text: "The secret must be printable text on one line, up to 8 KB.",
      };
    }

    const { host, header, prefix } = location.data;
    const { principal, repositoryId, repository } = link;
    const target = { principal, repositoryId, repository, host, header };

    if (
      !(await SecretCommands.exists(target)) &&
      (await SecretCommands.countForRepository(principal, repositoryId)) >=
        MAX_SECRETS_PER_REPOSITORY
    ) {
      return {
        tone: "error",
        text: `${repository} already has ${MAX_SECRETS_PER_REPOSITORY} secrets. Delete one first.`,
      };
    }

    await this.store(target, prefix, value, link.signedInAs ?? "");

    const added = secretDescription(target);

    await SecretCommands.recordAdded(linkId, added);

    return { tone: "success", text: `Stored a secret for ${added}.` };
  }

  private async deleteSecrets(
    nonce: string,
    action: "delete" | "delete-all",
    form: URLSearchParams,
  ): Promise<SecretPage> {
    const nextNonce = randomToken();

    const link = await SecretCommands.rotateNonce(
      sha256(nonce),
      sha256(nextNonce),
    );

    if (!link) {
      return this.stalePage();
    }

    const host = form.get("host") ?? "";
    const header = form.get("header") ?? "";

    const deleted =
      action === "delete-all"
        ? await this.removeForRepository(link)
        : (await this.remove({
              principal: link.principal,
              repositoryId: link.repositoryId,
              repository: link.repository,
              host,
              header,
            }))
          ? [secretDescription({ host, header })]
          : [];

    await SecretCommands.recordDeleted(link._id.toString(), deleted);

    return {
      status: 200,
      html: await this.managementPage(link, nextNonce, {
        tone: "success",
        text:
          deleted.length > 0
            ? `Deleted ${deleted.join(", ")}.`
            : "That secret was already deleted.",
      }),
    };
  }

  private async finishManaging(nonce: string): Promise<SecretPage> {
    const link = await SecretCommands.finishManaging(sha256(nonce));

    if (!link) {
      return this.stalePage();
    }

    return {
      status: 200,
      html: messagePage(
        "Done",
        link.added.length + link.deleted.length > 0
          ? `Your agent will get a report of what changed in ${link.repository}'s secrets. You can close this page.`
          : `Nothing changed in ${link.repository}'s secrets. You can close this page.`,
      ),
    };
  }

  private async readForm(
    request: IncomingMessage,
    baseUrl: string,
  ): Promise<URLSearchParams | SecretPage> {
    const { origin } = request.headers;

    if (origin !== undefined && origin !== new URL(baseUrl).origin) {
      return {
        status: 403,
        html: messagePage(
          "Not allowed",
          "The form was sent from another site.",
        ),
      };
    }

    if (
      !request.headers["content-type"]?.startsWith(
        "application/x-www-form-urlencoded",
      )
    ) {
      return {
        status: 415,
        html: messagePage("Not allowed", "Send it from the form on the page."),
      };
    }

    const body = await readLimitedBody(request, MAX_SECRET_FORM_BYTES);

    if (body === undefined) {
      return {
        status: 413,
        html: messagePage("Too large", "The form is too large."),
      };
    }

    return new URLSearchParams(body);
  }

  private async store(
    target: SecretTarget,
    prefix: string,
    value: string,
    enteredBy: string,
  ) {
    const { repository, host, header } = target;
    const name = secretName(target);
    const metadata = { repository, host, header };

    if (await Secret.exists(name)) {
      await Secret.update(name, value, { metadata });
    } else {
      await Secret.create(name, value, { metadata });
    }

    await SecretCommands.saveSecret(target, prefix, name, enteredBy);
  }

  private expiredPage(): SecretPage {
    return {
      status: 410,
      html: messagePage(
        "Link expired",
        "This link has expired or was already used. Ask your agent for a new one.",
      ),
    };
  }

  private stalePage(): SecretPage {
    return {
      status: 410,
      html: messagePage(
        "Page out of date",
        "This page expired, or a newer one replaced it. Open your link again, or ask your agent for a new one.",
      ),
    };
  }
}

export const SecretServices = new Services();

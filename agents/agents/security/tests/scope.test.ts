import { ALL_TRAFFIC, type SandboxNetworkOpts } from "e2b";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { ScopeCommands } from "../src/scope/commands.js";
import { ScopeServices } from "../src/scope/services.js";
import type { PinnedScope } from "../src/scope/types.js";
import {
  isWithinScope,
  proxyPolicy,
  readScope,
  sandboxNetwork,
  scopeOf,
} from "../src/scope/utils.js";

interface ScopeVector {
  url: string;
  inScope: boolean;
  why: string;
}

const { origin, vectors } = JSON.parse(
  readFileSync(
    new URL("./fixtures/scope-vectors.json", import.meta.url),
    "utf8",
  ),
) as { origin: string; vectors: ScopeVector[] };

const selected = (selector: SandboxNetworkOpts["allowOut"]) =>
  typeof selector === "function"
    ? selector({ allTraffic: ALL_TRAFFIC, rules: new Map() })
    : (selector ?? []);

const reaches = (network: SandboxNetworkOpts, host: string) => {
  // WARNING: this models how E2B's egress filter reads the options, as its open-source firewall does
  // at the time of writing: an allowed entry is tried first and matches a host or an address exactly,
  // as "*", or as a "*.suffix" wildcard, and one no entry allows is dropped once all traffic is
  // denied. It is a model for these tests, not E2B itself, which no test here can reach.
  const isAllowed = selected(network.allowOut).some(
    (entry) =>
      entry === "*" ||
      entry.toLowerCase() === host.toLowerCase() ||
      (entry.startsWith("*.") && host.toLowerCase().endsWith(entry.slice(1))),
  );

  return isAllowed || !selected(network.denyOut).includes(ALL_TRAFFIC);
};

const PINNED_ADDRESS = "203.0.113.20";

const pinned = (url: string, address = PINNED_ADDRESS): PinnedScope => ({
  ...scopeOf(url),
  address,
});

const networkFor = (url: string) => sandboxNetwork(pinned(url));

describe("the scope read from a website", () => {
  it("is the website's origin, whatever page of it was given", () => {
    expect(
      readScope("https://Shop.Example.com./account/orders?id=1#top"),
    ).toEqual({
      scope: {
        origin: "https://shop.example.com",
        scheme: "https",
        host: "shop.example.com",
        hostKind: "name",
        port: 443,
      },
      refusal: undefined,
    });
  });

  it("keeps the scheme, so a plain HTTP website is a scope of its own", () => {
    expect(scopeOf("http://shop.example.com/")).toMatchObject({
      origin: "http://shop.example.com",
      scheme: "http",
      port: 80,
    });
  });

  it("keeps an address's port", () => {
    expect(scopeOf("http://203.0.113.7:8080/app")).toEqual({
      origin: "http://203.0.113.7:8080",
      scheme: "http",
      host: "203.0.113.7",
      hostKind: "address",
      port: 8080,
    });
  });

  it.each([
    ["ftp://shop.example.com/", /isn't an http or https website/],
    ["file:///etc/passwd", /isn't an http or https website/],
    ["shop.example.com", /isn't an http or https website/],
    ["https://tester:secret@shop.example.com/", /username or password/],
    ["https://[2001:db8::1]/", /IPv6 address/],
    ["https://shop.example.com:8443/", /port 8443/],
    ["http://shop.example.com:443/", /port 443/],
  ])("refuses %s", (url, refusal) => {
    expect(readScope(url).refusal).toMatch(refusal);
    expect(() => scopeOf(url)).toThrow(refusal);
  });

  it.each([
    "http://localhost:3000/",
    "http://intranet/",
    "http://printer.local/",
    "http://api.internal/",
    "http://app.localhost/",
    "http://127.0.0.1/",
    "http://127.1/",
    "http://2130706433/",
    "http://0x7f.0.0.1/",
    "http://0.0.0.0/",
    "http://10.0.0.5/",
    "http://100.64.0.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://172.16.0.1/",
    "http://192.168.1.1/",
    "http://224.0.0.1/",
    "http://255.255.255.255/",
  ])("refuses %s, which isn't on the public internet", (url) => {
    expect(readScope(url).refusal).toMatch(/isn't on the public internet/);
  });

  it("never repeats a URL's password in its refusal", () => {
    expect(
      readScope("https://tester:hunter2@shop.example.com/").refusal,
    ).not.toContain("hunter2");
  });
});

describe("the sandbox's egress allowlist", () => {
  it("allows the address the target was pinned to and denies everything else", () => {
    const network = networkFor("https://shop.example.com/account");

    expect(selected(network.allowOut)).toEqual([PINNED_ADDRESS]);
    expect(selected(network.denyOut)).toEqual([ALL_TRAFFIC]);
    expect(reaches(network, PINNED_ADDRESS)).toBe(true);
    expect(reaches(network, "203.0.113.21")).toBe(false);
    expect(reaches(network, "attacker.test")).toBe(false);
  });

  it("never allows the target by name, which E2B would follow to wherever the name points later", () => {
    const network = networkFor("https://shop.example.com/");

    expect(selected(network.allowOut)).not.toContain("shop.example.com");
    expect(reaches(network, "shop.example.com")).toBe(false);
  });

  it("holds nothing but the allowlist, so no host's rules or proxy widen it", () => {
    expect(
      Object.keys(networkFor("https://shop.example.com/")).toSorted(),
    ).toEqual(["allowOut", "denyOut"]);
  });

  it("is the same for either scheme, and the scheme is held by the proxy's policy", () => {
    const secure = pinned("https://shop.example.com/");
    const plain = pinned("http://shop.example.com/");

    expect(selected(sandboxNetwork(plain).allowOut)).toEqual(
      selected(sandboxNetwork(secure).allowOut),
    );

    expect(proxyPolicy(secure, false)).toMatchObject({
      scheme: "https",
      port: 443,
      address: PINNED_ADDRESS,
    });

    expect(proxyPolicy(plain, false)).toMatchObject({
      scheme: "http",
      port: 80,
      address: PINNED_ADDRESS,
    });

    expect(isWithinScope(secure, "http://shop.example.com/")).toBe(false);
    expect(isWithinScope(plain, "https://shop.example.com/")).toBe(false);
  });

  it("is written from the pinned address, however the URL was given", () => {
    expect(
      selected(networkFor("https://SHOP.example.COM.:443/x").allowOut),
    ).toEqual([PINNED_ADDRESS]);
  });

  it("is never built for a hostname on another port, which it couldn't hold", () => {
    expect(() => networkFor("https://shop.example.com:8443/")).toThrow(
      /port 8443/,
    );
  });

  it("leaves a redirect to another host unreachable", () => {
    const scope = pinned("https://shop.example.com/");
    const network = sandboxNetwork(scope);

    expect(
      isWithinScope(
        scope,
        "/login?next=/account",
        "https://shop.example.com/account",
      ),
    ).toBe(true);

    expect(isWithinScope(scope, "https://accounts.other.test/login")).toBe(
      false,
    );

    expect(isWithinScope(scope, "//accounts.other.test/login")).toBe(false);
    expect(reaches(network, "accounts.other.test")).toBe(false);
    expect(selected(network.allowOut)).not.toContain("accounts.other.test");
  });

  it("allows an address by itself alone", async () => {
    const scope = await ScopeServices.pin(scopeOf("http://203.0.113.7:8080/"));
    const network = sandboxNetwork(scope);

    expect(selected(network.allowOut)).toEqual(["203.0.113.7"]);
    expect(selected(network.denyOut)).toEqual([ALL_TRAFFIC]);
    expect(reaches(network, "203.0.113.8")).toBe(false);

    expect(proxyPolicy(scope, false)).toMatchObject({
      host: "203.0.113.7",
      hostKind: "address",
      port: 8080,
    });

    expect(isWithinScope(scope, "http://203.0.113.7/")).toBe(false);
  });

  it("leaves the target's subdomains and its parent domain unreachable", () => {
    const scope = pinned("https://shop.example.com/");
    const network = sandboxNetwork(scope);

    expect(
      selected(network.allowOut).some((entry) => entry.includes("*")),
    ).toBe(false);

    for (const host of [
      "admin.shop.example.com",
      "www.shop.example.com",
      "example.com",
      "notshop.example.com",
    ]) {
      expect(reaches(network, host)).toBe(false);
      expect(isWithinScope(scope, `https://${host}/`)).toBe(false);
    }
  });
});

describe("the address a scope is pinned to", () => {
  const scope = scopeOf("https://shop.example.com/");

  it("is the first address the host resolves to when the test starts", async () => {
    const resolve = vi
      .spyOn(ScopeCommands, "resolve")
      .mockResolvedValue(["203.0.113.20", "203.0.113.21"]);

    await expect(ScopeServices.pin(scope)).resolves.toEqual({
      ...scope,
      address: "203.0.113.20",
    });

    expect(resolve).toHaveBeenCalledExactlyOnceWith("shop.example.com");
  });

  it("stays where it was when the host's name later points elsewhere", async () => {
    const resolve = vi
      .spyOn(ScopeCommands, "resolve")
      .mockResolvedValueOnce(["203.0.113.20"])
      .mockResolvedValue(["198.51.100.99"]);

    const pinnedScope = await ScopeServices.pin(scope);
    const network = sandboxNetwork(pinnedScope);

    expect(proxyPolicy(pinnedScope, true).address).toBe("203.0.113.20");
    expect(reaches(network, "198.51.100.99")).toBe(false);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["10.0.0.5"],
    ["127.0.0.1"],
    ["169.254.169.254"],
    ["192.168.1.10"],
    ["100.64.0.1"],
  ])("refuses a host that resolves to %s", async (address) => {
    vi.spyOn(ScopeCommands, "resolve").mockResolvedValue([address]);

    await expect(ScopeServices.pin(scope)).rejects.toThrow(
      /isn't on the public internet, so nothing was tested/,
    );
  });

  it("refuses a host with one public address and one that isn't, as a rebinding would have", async () => {
    vi.spyOn(ScopeCommands, "resolve").mockResolvedValue([
      "203.0.113.20",
      "10.0.0.5",
    ]);

    await expect(ScopeServices.pin(scope)).rejects.toThrow(
      /resolves to 10\.0\.0\.5/,
    );
  });

  it.each([
    ["resolves to nothing", async () => []],
    [
      "can't be resolved",
      async () => {
        throw new Error("ENOTFOUND");
      },
    ],
  ])("refuses a host that %s", async (_case, resolve) => {
    vi.spyOn(ScopeCommands, "resolve").mockImplementation(resolve);

    await expect(ScopeServices.pin(scope)).rejects.toThrow(
      /has no IPv4 address/,
    );
  });

  it("pins an address scope to itself without resolving anything", async () => {
    const resolve = vi.spyOn(ScopeCommands, "resolve");

    await expect(
      ScopeServices.pin(scopeOf("http://203.0.113.7:8080/")),
    ).resolves.toMatchObject({ address: "203.0.113.7" });

    expect(resolve).not.toHaveBeenCalled();
  });

  it("never asks a real resolver in a test", async () => {
    await expect(ScopeCommands.resolve("shop.example.com")).rejects.toThrow(
      /A test tried to resolve shop\.example\.com/,
    );
  });
});

describe("whether a URL is within a scope", () => {
  const scope = scopeOf(origin);

  it.each(vectors)("is $inScope for $url ($why)", ({ url, inScope }) => {
    expect(isWithinScope(scope, url)).toBe(inScope);
  });
});

describe("the proxy's policy", () => {
  const scope = pinned("https://shop.example.com/");

  it("lets a signed-out task read and submit forms, and nothing more", () => {
    expect(proxyPolicy(scope, false)).toMatchObject({
      origin: "https://shop.example.com",
      methods: ["GET", "HEAD", "OPTIONS", "POST"],
      writeMethods: ["POST"],
    });
  });

  it("lets a task with a test account change that account, and never delete", () => {
    const { methods, writeMethods } = proxyPolicy(scope, true);

    expect(methods).toEqual(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH"]);
    expect(writeMethods).toEqual(["POST", "PUT", "PATCH"]);
    expect(methods).not.toContain("DELETE");
  });

  it("caps writes below reads", () => {
    const policy = proxyPolicy(scope, true);

    expect(policy.writesPerMinute).toBeLessThan(policy.requestsPerMinute);
    expect(policy.writeBurst).toBeLessThan(policy.requestBurst);
    expect(policy.maxWaitSeconds).toBeGreaterThan(0);
  });
});

describe("the policy the sandbox's Python is tested against", () => {
  it("is the one the host builds", () => {
    const fixture = JSON.parse(
      readFileSync(new URL("./fixtures/policy.json", import.meta.url), "utf8"),
    );

    expect(proxyPolicy(pinned(origin), true)).toEqual(fixture);
  });
});

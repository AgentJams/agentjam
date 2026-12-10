import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { missingPeerDependencies } from "../src/index.js";

const writeManifest = (directory: string, manifest: object) => {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "package.json"), JSON.stringify(manifest));
};

const constructAgent = (dependencies: Record<string, string>) => {
  const directory = mkdtempSync(join(tmpdir(), "agent-"));
  const libraries = join(directory, "node_modules", "@agentjam");

  writeManifest(directory, { dependencies });

  writeManifest(join(libraries, "lib-traces"), {
    peerDependencies: { ai: "catalog:", mongoose: "catalog:" },
  });

  writeManifest(join(libraries, "lib-utils"), {});

  return directory;
};

describe("missingPeerDependencies", () => {
  it("names each peer of a workspace library the agent doesn't list", () => {
    const directory = constructAgent({
      "@agentjam/lib-traces": "workspace:*",
      "@agentjam/lib-utils": "workspace:*",
      mongoose: "catalog:",
    });

    expect(missingPeerDependencies(directory)).toEqual([
      "ai, for @agentjam/lib-traces",
    ]);
  });

  it("finds nothing once the agent lists every peer", () => {
    const directory = constructAgent({
      "@agentjam/lib-traces": "workspace:*",
      ai: "catalog:",
      mongoose: "catalog:",
    });

    expect(missingPeerDependencies(directory)).toEqual([]);
  });
});

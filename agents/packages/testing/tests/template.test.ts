import { BUILT_TAG_FILE } from "@agentjam/lib-harness";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe } from "vitest";
import { testBuiltTag } from "../src/utils.js";

const directory = mkdtempSync(join(tmpdir(), "template-"));

writeFileSync(join(directory, BUILT_TAG_FILE), "0123456789ab\n");

describe("testBuiltTag", () => {
  testBuiltTag("test", directory, async () => "0123456789ab");
});

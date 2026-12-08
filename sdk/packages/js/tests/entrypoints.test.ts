import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Entrypoint = { types: string; import: string };

const readJson = (file: string) =>
  JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));

describe("package entrypoints", () => {
  const { exports } = readJson("package.json") as {
    exports: Record<string, Entrypoint>;
  };
  const { paths } = readJson("tsconfig.json").compilerOptions as {
    paths: Record<string, string[]>;
  };

  it.each(Object.entries(exports))(
    "builds %s from the source module its import path resolves to",
    (subpath, { types, import: built }) => {
      const source = built.replace("./dist/", "./src/").replace(/\.js$/, ".ts");

      expect(types).toBe(built.replace(/\.js$/, ".d.ts"));
      expect(paths[`@agentjam/sdk${subpath.slice(1)}`]).toEqual([source]);
      expect(existsSync(new URL(`../${source}`, import.meta.url))).toBe(true);
    },
  );
});

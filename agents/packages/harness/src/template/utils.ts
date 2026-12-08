import {
  BUILT_TAG_FILE,
  UNCOPIED_DIRECTORY,
  UNCOPIED_EXTENSION,
} from "./constants.js";
import type { TemplateStep } from "./types.js";

export const copiedPaths = (definition: string) =>
  (JSON.parse(definition) as { steps: TemplateStep[] }).steps.flatMap(
    ({ type, args }) => (type === "COPY" ? [args[0]!] : []),
  );

export const isCopied = (path: string) =>
  path !== BUILT_TAG_FILE &&
  !path.split("/").includes(UNCOPIED_DIRECTORY) &&
  !path.endsWith(UNCOPIED_EXTENSION);

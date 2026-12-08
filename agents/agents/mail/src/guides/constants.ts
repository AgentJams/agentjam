import { fileURLToPath } from "node:url";
import type { MailProvider } from "../mail/types.js";

// INVARIANT: package.json lists skills/ in its files, so the deployed agent ships them beside dist/.
export const GUIDES_DIR = fileURLToPath(
  new URL("../../skills/", import.meta.url),
);

export const SEARCH_GUIDE_NAMES: Record<MailProvider, string> = {
  gmail: "gmail-search",
  outlook: "outlook-search",
};

export const REPLY_GUIDE_NAME = "reply-drafting";

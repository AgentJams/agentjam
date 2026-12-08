import "dotenv/config";
import { Secret } from "e2b";
import {
  SEARCH_KEY_SECRET,
  SEARCH_KEY_VARIABLE,
} from "../src/sandbox/constants.js";

const value = process.env[SEARCH_KEY_VARIABLE];

if (!value) throw new Error(`${SEARCH_KEY_VARIABLE} isn't set`);

if (await Secret.exists(SEARCH_KEY_SECRET)) {
  await Secret.update(SEARCH_KEY_SECRET, value);
  console.log(`Updated ${SEARCH_KEY_SECRET}`);
} else {
  await Secret.create(SEARCH_KEY_SECRET, value);
  console.log(`Created ${SEARCH_KEY_SECRET}`);
}

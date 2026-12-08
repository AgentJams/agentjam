import { Secret } from "e2b";
import { PROVIDER_CREDENTIALS } from "./constants.js";

for (const { secretName, environmentVariable } of Object.values(
  PROVIDER_CREDENTIALS,
)) {
  const value = process.env[environmentVariable];

  if (!value) {
    console.log(`Skipped ${secretName}: ${environmentVariable} isn't set`);
    continue;
  }

  if (await Secret.exists(secretName)) {
    await Secret.update(secretName, value);
    console.log(`Updated ${secretName}`);
  } else {
    await Secret.create(secretName, value);
    console.log(`Created ${secretName}`);
  }
}

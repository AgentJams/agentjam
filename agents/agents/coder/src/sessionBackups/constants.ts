import { PI_PACKAGE } from "../sandbox/constants.js";

// INVARIANT: pi reads only the sessions its own version wrote, so a backup is stored under the version
// that wrote it, and a task restores only a backup of the version it runs.
export const SESSION_CONVERSATION = `pi ${PI_PACKAGE}`;

export const MAX_SESSION_BACKUP_BYTES = 12_000_000;

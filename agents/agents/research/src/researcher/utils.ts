import { NOTES_DIR, NOTES_FILE, RENDERED_NOTES_FILE } from "./constants.js";

export const notesDir = (id: string) => `${NOTES_DIR}/${id}`;

export const notesFile = (id: string) => `${notesDir(id)}/${NOTES_FILE}`;

export const citedNotesFile = (id: string) =>
  `${notesDir(id)}/${RENDERED_NOTES_FILE}`;

export const logFile = (id: string) => `log/researcher-${id}.json`;

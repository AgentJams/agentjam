import type { ListedProspect } from "./types.js";

export const emailAddressOf = ({ email }: ListedProspect) =>
  typeof email === "string" ? email : (email?.address ?? undefined);

/**
 * Returns the human a proposal's chain serves, or its proposer as a guest when no human is known.
 *
 * @param principal The human's email or guest principal, when known.
 * @param from The agent that proposed the task.
 * @returns `principal`, or `guest:<from>` without one.
 */
export const resolveChainPrincipal = (
  principal: string | undefined,
  from: string,
) => principal ?? `guest:${from}`;

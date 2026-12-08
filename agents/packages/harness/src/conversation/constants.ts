// WARNING: dropping an image changes the conversation from that point on, which a provider's prompt
// cache must then read again, so images are dropped a batch at a time rather than one per step.
export const KEPT_IMAGES = 4;
export const IMAGE_PRUNE_BATCH = 4;

export const PRUNED_IMAGE_NOTE =
  "[An image shown here was dropped to keep the conversation short. Make it again to see it.]";

export const CACHE_BREAKPOINT = {
  anthropic: { cacheControl: { type: "ephemeral" } },
} as const;

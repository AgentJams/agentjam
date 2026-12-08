/** What a task's tools have the model write, which decides the guides it may read. */
export interface GuideNeeds {
  /** Whether the model writes searches in the provider's own syntax. */
  queries: boolean;
  /** Whether the model writes emails and saves them as drafts. */
  drafts: boolean;
}

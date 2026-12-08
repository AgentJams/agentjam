import { mapWithConcurrency } from "@agentjam/lib-utils";
import { ENRICHMENT_CONCURRENCY } from "../enrichment/constants.js";
import { EnrichmentServices } from "../enrichment/services.js";
import { SelectionServices } from "../selection/services.js";
import type { ProspectSelection } from "../selection/types.js";
import { LOOKALIKE_REQUEST } from "./constants.js";
import type {
  ProspectingContext,
  ProspectReport,
  ProspectRequest,
} from "./types.js";

class Services {
  public async prospect(
    { request, customers, ...brief }: ProspectRequest,
    context: ProspectingContext,
  ): Promise<ProspectReport> {
    const selection = await SelectionServices.select(
      { ...brief, request: request ?? LOOKALIKE_REQUEST, customers },
      context,
    );

    return this.enrich(selection, context);
  }

  private async enrich(
    { icp, prospects: selected }: ProspectSelection,
    { task }: ProspectingContext,
  ): Promise<ProspectReport> {
    const prospects = await task.step(
      `Enriching ${selected.length} prospects`,
      () =>
        mapWithConcurrency(
          selected,
          ENRICHMENT_CONCURRENCY,
          async ({ rationale, score, ...prospect }) => ({
            ...(await EnrichmentServices.enrich(prospect, task)),
            rationale,
            score,
          }),
        ),
      { done: `Enriched ${selected.length} prospects` },
    );

    return { icp, prospects };
  }
}

export const ProspectingServices = new Services();

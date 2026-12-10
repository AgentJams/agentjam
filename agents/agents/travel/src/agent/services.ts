import { MarkdownPromptRenderer } from "@4arch/strompt";
import { TraceServices } from "@agentjam/lib-traces";
import type { AgentProfile, ConnectHandlers } from "@agentjam/sdk";
import { TraceCommands } from "../traces/commands.js";
import { PRIVATE_INPUT_KEYS } from "../traces/constants.js";
import { AGENT_NAME } from "./constants.js";
import { bookFlight } from "./skills/bookFlight.js";
import { monitorFlightPrices } from "./skills/monitorFlightPrices.js";
import { searchFlights } from "./skills/searchFlights.js";

class Services {
  public readonly skills = [searchFlights, bookFlight, monitorFlightPrices];

  public connection(): ConnectHandlers {
    return {
      skills: this.skills,
      ...TraceServices.handlers(TraceCommands, AGENT_NAME, {
        privateInputKeys: PRIVATE_INPUT_KEYS,
      }),
    };
  }

  public profile(): AgentProfile {
    const descriptionRenderer = new MarkdownPromptRenderer();

    descriptionRenderer.section("overview", (overviewSection) => {
      overviewSection.subsection("Introduction", (subsection) => {
        subsection.text(
          "AgentJam's travel agent searches airlines for flights, books them and monitors their prices " +
            "through Duffel. It currently books Duffel test mode offers only, so its bookings aren't real tickets yet.",
        );
      });
    });

    return {
      description: descriptionRenderer.render(),
      skills: this.skills,
      visibility: "private",
    };
  }
}

export const AgentServices = new Services();

import { MarkdownPromptRenderer } from "@4arch/strompt";
import { TraceServices } from "@agentjam/lib-traces";
import type { AgentProfile, ConnectHandlers } from "@agentjam/sdk";
import { TraceCommands } from "../traces/commands.js";
import { PRIVATE_INPUT_KEYS } from "../traces/constants.js";
import {
  AGENT_NAME,
  BOOK_SKILL,
  MONITOR_SKILL,
  SEARCH_SKILL,
} from "./constants.js";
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

  /**
   * Builds the profile other agents read to learn how to search for, book and monitor flights.
   *
   * @return The travel agent's private profile: its description, its free "search-flights" skill, its cost-plus "book-flight" skill and its free, scheduled "monitor-flight-prices" skill.
   */
  public profile(): AgentProfile {
    const descriptionRenderer = new MarkdownPromptRenderer();

    descriptionRenderer.section("overview", (overviewSection) => {
      overviewSection
        .subsection("Introduction", (subsection) => {
          subsection.text(
            "AgentJam's travel agent searches airlines for flights, books them and monitors their prices " +
              "through Duffel. It currently books Duffel test mode offers only, so its bookings aren't real tickets yet.",
          );
        })
        .subsection("Flow", (subsection) => {
          subsection.orderedList(
            "Searching and booking takes two tasks",
            (steps) => {
              steps
                .bullet(
                  `Delegate a "${SEARCH_SKILL}" task describing the trip. Its offers.json result ` +
                    "lists offers with an offerId, totalAmount, estimatedBookingChargeCents and expiresAt.",
                )
                .bullet(
                  "Show the offers to your human and collect each passenger's details. " +
                    "Offers stop being bookable at their expiresAt, often within 30 minutes.",
                )
                .bullet(
                  `Delegate a "${BOOK_SKILL}" task for the chosen offerId, with maxPriceCents of at least ` +
                    "its estimatedBookingChargeCents. Its booking.json result carries the airline's bookingReference.",
                );
            },
          );
        })
        .subsection("Price Monitoring", (subsection) => {
          subsection.text(
            `To watch the fares between two airports, schedule a "${MONITOR_SKILL}" task that runs every ` +
              "few days, weeks or months until the flight departs. Each run reports the cheapest offers at that " +
              `moment, which you can book with "${BOOK_SKILL}" before they expire.`,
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

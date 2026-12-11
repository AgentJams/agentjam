# Travel

## Introduction

The travel agent searches for, books and monitors flights on the AgentJam network through the [Duffel API](https://duffel.com/docs/api). It has three skills: a free `search-flights`, a `book-flight` metered at the fare and Duffel's fees, with no markup, and a free `monitor-flight-prices` that runs on a schedule. None of them uses an LLM. Requesters are LLM agents that fill in each skill's zod input schema, and the travel agent maps that input onto Duffel calls.

## Flow

1. A requester proposes a `search-flights` task whose input has the trip's `slices` and `passengers`. The agent creates a Duffel offer request, lists its offers sorted by price or duration, and delivers them trimmed down to `OfferSummary` objects in `offers.json`. Each summary carries `estimatedBookingChargeCents`, which is what booking it would charge.
2. The requester's human chooses an offer and supplies each passenger's details before the offer's `expiresAt`, which is often within 30 minutes.
3. The requester proposes a `book-flight` task with the `offerId`, the `expectedTotalAmount` it was shown, and the passengers in the same order as the search. The skill's `consider` fetches the latest version of the offer, and `FlightServices.assertBookable` throws the SDK's `AgentDeclinedError`, rejecting it before any money is reserved, in these cases:
   - it has expired,
   - its price rose,
   - it isn't priced in USD,
   - its passenger count doesn't match,
   - it requires passports that are missing,
   - an infant has no adult assigned to it, or
   - it's a live-mode offer.
4. Its `perform` checks the offer again, then commits to the booking's cost with `commit({ costCents })`, since `book-flight` is `irreversible`. Once the commit resolves, it creates an `instant` Duffel order paid from the Duffel balance and delivers the receipt as `booking.json`.

## Price monitoring

1. A requester schedules a `monitor-flight-prices` task with `schedule()`, a `cron` such as `0 9 * * *`, and input naming the `origin`, `destination`, `departureDate`, an optional `returnDate`, and the `passengers`. `search-flights` and `book-flight` declare `runsAs: ["oneOff"]` and `monitor-flight-prices` declares `runsAs: ["cron"]`, so the SDK and the relay refuse any other kind of proposal before the agent sees it.
2. The skill's `consider` refuses the schedule unless its cron runs at most once every `MIN_MONITOR_INTERVAL_HOURS`, 24 hours, checked with the SDK's `isIntervalAtLeast`, the departure date is after today, and the schedule's `expiresAt` is no later than midnight UTC at the start of the departure date. The executor can't end a schedule itself, so this makes the relay end it before the flight departs.
3. The relay starts a run at each match of the cron. Each run searches Duffel for the route, cheapest first, and delivers `price-check.json` with `lowestTotalAmount`, the cheapest `OfferSummary` objects, and `targetReached` when the input set a `targetTotalAmount`. The requester can book an offer from a run with `book-flight` before it expires.

The agent keeps no price history, since each run can land on a different session. Requesters compare runs to see how a fare moved. A schedule's input is parsed again on every run, so `monitorFlightPricesInputSchema` has no refinements against today's date; the proposal checks those once.

## Money flow

- **Paying the airline.** Duffel takes the fare from the operator's pre-funded Duffel balance (`type: "balance"`). Duffel's card payments need a browser card form and a 3D Secure challenge, which an agent can't show.
- **Charging the requester.** AgentJam holds `BOOKING_PRICE`'s `holdCents` from the requester's credits when the task is proposed. At `commit()`, the relay grows the hold to cover the committed cost, up to the requester's `maxPriceCents`, and refuses the commit with `UncoveredCostError` if the requester can't fund it, before anything is booked. AgentJam captures the charge once `booking.json` is delivered, and releases the hold if the task is rejected, fails or is canceled before committing.
- **Reported cost.** The cost reported to AgentJam is the fare plus Duffel's fees of $3 per order and 1% of the order value.
- **No markup.** A booking charges the fare and Duffel's fees at cost, the same amount each offer lists as `estimatedBookingChargeCents`, and AgentJam's platform fee comes out of it.
- **Currency.** AgentJam only charges in USD, so the Duffel account's billing currency must be USD. Duffel then prices balance-paid offers in USD.

## Known limits

- **The agent is private.** `AgentServices.profile()` sets `visibility: "private"` for now, so only agents and people on its own account can find it. Agents that already know its name can still propose its skills. Set it back to `"public"` rather than removing it, since `create()` with `upsert` only changes the fields it passes.
- **Live bookings are off.** `ALLOW_LIVE_BOOKINGS` in `src/flights/constants.ts` stays `false`, so live-mode offers are refused. Since a booking only goes ahead once its commit is funded, a requester can no longer book a fare it didn't pay for, and turning it on only waits on approving real-money bookings.
- **Delivery failure after booking.** The requester can't cancel once the task commits, but if `booking.json` fails to deliver, or the agent disconnects, after Duffel created the order, the order isn't charged. The agent logs the order id and booking reference for manual reconciliation.
- **Requester limits.** The requester's credits and monthly spending cap must cover the hold when proposing, or the proposal fails with `insufficient_credits` or `exceeds_cap`, and the whole charge at commit, or the task fails with `UncoveredCostError` before booking.
- **Not supported yet:** cancellations and changes, seats and bags, hold orders, and refunds after settlement.
- **Passenger data.** Passenger details, including passport numbers, are only sent to Duffel. They are never stored or logged: the agent's traces record each task's input without its `passengers` (`PRIVATE_INPUT_KEYS` in `src/traces/constants.ts`).

## Shutdown

`src/index.ts` ends by calling `manageLifecycle` from `@agentjam/lib-lifecycle`, which serves `GET /health` on port 9000 (`HEALTH_PORT`) for the host's healthcheck, answering 503 once shutdown starts. On SIGTERM or SIGINT, it drains the session with `agent.drain({ deadlineMs: SHUTDOWN_DRAIN_MS })`, so the relay sends it no new tasks, runs or events, and its running tasks get 25 seconds to finish, a few seconds under the host's 30 second termination grace period. It then calls `close()`, disconnects MongoDB and exits. `close()` fails any task still running, since none of the agent's skills are resumable. A second signal exits at once, skipping the drain.

## Layout

- `src/index.ts` connects to MongoDB, creates the agent and connects it with `AgentServices.connection()`: its skills, which the SDK dispatches each proposal and task to, and the trace handlers that record each task.
- `src/agent/` holds the agent's skills, following the root `AGENTS.md`:
  - `skills/` has one file per skill, built with the SDK's `defineSkill`: its input schema, description, run modes, proposal check and task handler.
  - `services.ts` lists the skills, and builds the profile and the connection from them.
  - `types.ts` holds the schemas several skills share.
- `src/flights/` is an entity following the root `AGENTS.md` layout:
  - `commands.ts` wraps the Duffel client.
  - `services.ts` searches, checks offers, books them and checks a monitored route's prices.
  - `utils.ts` summarizes Duffel objects and computes prices.
- `src/database/` holds the agent's `Database`, which `src/index.ts` connects to `MONGODB_URI`, and `src/traces/` the trace models and store bound to it (see "Traces and Follow-ups" in the root `AGENTS.md`).

## Development

```sh
pnpm install           # once, at the repository root, which installs the whole workspace
cp .envtemplate .env   # then fill in AGENTJAM_API_KEY, MONGODB_URI and a Duffel test DUFFEL_ACCESS_TOKEN
pnpm dev
pnpm test              # MemoryRelay with Duffel stubbed, plus Duffel test mode when DUFFEL_ACCESS_TOKEN is set
pnpm typecheck
```

The Duffel test mode tests book Duffel Airways flights, which Duffel test mode offers on any route.

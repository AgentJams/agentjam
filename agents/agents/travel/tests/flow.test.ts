import { foldUpdates, watchUpdates } from "@agentjam/lib-testing";
import {
  create,
  MemoryRelay,
  TaskFailedError,
  TaskRejectedError,
  UncoveredCostError,
  type Agent,
  type JsonObject,
  type OutgoingTask,
  type Relay,
  type Schedule,
} from "@agentjam/sdk";
import type { Offer, Order } from "@duffel/api/types";
import "dotenv/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_NAME,
  BOOK_SKILL,
  MONITOR_SKILL,
  SEARCH_SKILL,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { FlightCommands } from "../src/flights/commands.js";
import type {
  BookingReceipt,
  PriceCheck,
  SearchResults,
  Traveller,
} from "../src/flights/types.js";

const REQUESTER_NAME = "trip-planner";
const DAY_MS = 24 * 60 * 60 * 1000;

const daysFromNow = (days: number) =>
  new Date(Date.now() + days * DAY_MS).toISOString().slice(0, 10);

const ADULT: Traveller = {
  title: "ms",
  givenName: "Amelia",
  familyName: "Earhart",
  gender: "f",
  bornOn: "1987-07-24",
  email: "amelia@example.com",
  phoneNumber: "+14155550123",
};

const INFANT: Traveller = {
  title: "miss",
  givenName: "Ada",
  familyName: "Earhart",
  gender: "f",
  bornOn: daysFromNow(-200),
  email: "amelia@example.com",
  phoneNumber: "+14155550123",
};

const DUFFEL_AIRWAYS = {
  id: "arl_test",
  name: "Duffel Airways",
  iata_code: "ZZ",
  logo_lockup_url: null,
  logo_symbol_url: null,
  conditions_of_carriage_url: "https://duffel.com/conditions",
};

const makeOffer = (overrides: Partial<Offer> = {}) =>
  ({
    id: "off_test",
    live_mode: false,
    partial: false,
    expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
    total_amount: "200.00",
    total_currency: "USD",
    passenger_identity_documents_required: false,
    owner: DUFFEL_AIRWAYS,
    passengers: [
      { id: "pas_adult", type: "adult", age: null, fare_type: null },
      {
        id: "pas_infant",
        type: "infant_without_seat",
        age: 0,
        fare_type: null,
      },
    ],
    conditions: {
      refund_before_departure: {
        allowed: false,
        penalty_amount: null,
        penalty_currency: null,
      },
      change_before_departure: {
        allowed: true,
        penalty_amount: "50.00",
        penalty_currency: "USD",
      },
    },
    slices: [
      {
        origin: { iata_code: "LHR", name: "Heathrow", type: "airport" },
        destination: {
          iata_code: "JFK",
          name: "John F. Kennedy",
          type: "airport",
        },
        duration: "PT8H",
        fare_brand_name: "Basic",
        segments: [
          {
            origin: { iata_code: "LHR", name: "Heathrow" },
            destination: { iata_code: "JFK", name: "John F. Kennedy" },
            departing_at: `${daysFromNow(30)}T09:00:00`,
            arriving_at: `${daysFromNow(30)}T12:00:00`,
            duration: "PT8H",
            marketing_carrier: DUFFEL_AIRWAYS,
            marketing_carrier_flight_number: "101",
            operating_carrier: DUFFEL_AIRWAYS,
            passengers: [
              {
                baggages: [
                  { type: "carry_on", quantity: 1 },
                  { type: "checked", quantity: 0 },
                ],
              },
            ],
          },
        ],
      },
    ],
    ...overrides,
  }) as Offer;

const SEARCH = {
  slices: [
    { origin: "LHR", destination: "JFK", departureDate: daysFromNow(30) },
  ],
  passengers: [{ type: "adult" }, { age: 0 }],
};

const BOOKING = {
  offerId: "off_test",
  expectedTotalAmount: "200.00",
  passengers: [{ ...ADULT, infantIndex: 1 }, INFANT],
};

const MONITOR = {
  origin: "LHR",
  destination: "JFK",
  departureDate: daysFromNow(30),
  returnDate: daysFromNow(37),
  passengers: [{ type: "adult" }],
  targetTotalAmount: "250.00",
};

const DEPARTURE_MIDNIGHT = new Date(`${MONITOR.departureDate}T00:00:00Z`);

let network: Relay;
let travelAgent: Agent;
let requester: Agent;
let commitRefusal: UncoveredCostError | undefined;
let commitCount = 0;

const refusingCommits = (relay: Relay): Relay =>
  // WARNING: MemoryRelay runs every task for free and ignores commits, so this counts them and stands
  // in for a relay that can't grow a booking's hold, rejecting its commit the way a hosted relay's
  // connection does.
  ({
    create: (name, profile) => relay.create(name, profile),
    update: (name, profile) => relay.update(name, profile),
    connect: async (name, receive, events, options) => {
      const connection = await relay.connect(name, receive, events, options);
      const send = connection.send.bind(connection);

      connection.send = async (envelope) => {
        if (envelope.type === "task.commit") {
          if (commitRefusal) throw commitRefusal;
          commitCount += 1;
        }

        return send(envelope);
      };

      return connection;
    },
  });

const readJson = async <T>(task: OutgoingTask): Promise<T> => {
  const [result] = await task.result();

  if (result?.type !== "text") throw new Error("Expected a text artifact");

  return JSON.parse(result.text) as T;
};

const search = async (input: JsonObject) =>
  readJson<SearchResults>(
    await requester.propose(AGENT_NAME, "Find me flights", {
      skill: SEARCH_SKILL,
      input,
    }),
  );

const book = async (input: JsonObject) =>
  readJson<BookingReceipt>(
    await requester.propose(AGENT_NAME, "Book this flight", {
      skill: BOOK_SKILL,
      input,
    }),
  );

const useFakeTimers = () =>
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });

const firstRun = async (schedule: Schedule) => {
  const nextRun = schedule.runs()[Symbol.asyncIterator]().next();

  await vi.advanceTimersByTimeAsync(DAY_MS);

  const { value: run, done } = await nextRun;

  if (done) throw new Error("Expected the schedule to start a run");

  return run;
};

const monitor = (input: JsonObject, expiresAt: Date | undefined) =>
  requester.schedule(AGENT_NAME, "Watch this flight's price", {
    skill: MONITOR_SKILL,
    cron: { expression: "0 9 * * *" },
    expiresAt,
    input,
  });

const findDuffelAirwaysOffer = async () => {
  const { offers } = await search({
    slices: [
      { origin: "LHR", destination: "JFK", departureDate: daysFromNow(60) },
    ],
    passengers: [{ type: "adult" }],
    limit: 20,
  });

  const offer = offers.find(({ airline }) => airline === "Duffel Airways");

  if (!offer)
    throw new Error("Duffel test mode returned no Duffel Airways offer");

  return offer;
};

beforeEach(async () => {
  commitRefusal = undefined;
  commitCount = 0;
  network = refusingCommits(new MemoryRelay());

  const travelHandle = await create({
    name: AGENT_NAME,
    network,
    ...AgentServices.profile(),
  });

  travelAgent = await travelHandle.connect({
    skills: AgentServices.skills,
  });

  const requesterHandle = await create({
    name: REQUESTER_NAME,
    network,
    description: "Plans trips for its human",
  });

  requester = await requesterHandle.connect();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all([travelAgent, requester].map((agent) => agent.close()));
});

describe("with Duffel stubbed", () => {
  beforeEach(() => {
    vi.spyOn(FlightCommands, "createOfferRequest").mockResolvedValue(
      "orq_test",
    );

    vi.spyOn(FlightCommands, "listOffers").mockResolvedValue([makeOffer()]);
    vi.spyOn(FlightCommands, "getOffer").mockResolvedValue(makeOffer());

    vi.spyOn(FlightCommands, "createOrder").mockImplementation(
      async (order) =>
        ({
          id: "ord_test",
          booking_reference: "ZZ1234",
          owner: DUFFEL_AIRWAYS,
          live_mode: false,
          total_amount: "200.00",
          total_currency: "USD",
          slices: makeOffer().slices,
          passengers: order.passengers,
        }) as unknown as Order,
    );
  });

  it("summarizes offers with the charge a booking would reserve", async () => {
    const results = await search(SEARCH);

    expect(FlightCommands.listOffers).toHaveBeenCalledWith(
      expect.objectContaining({ sort: "total_amount", limit: 10 }),
    );

    expect(results.offers).toEqual([
      expect.objectContaining({
        offerId: "off_test",
        airline: "Duffel Airways",
        estimatedBookingChargeCents: 20_500,
        includedBags: { carryOn: 1, checked: 0 },
        refundable: false,
        changeable: true,
      }),
    ]);

    expect(results.offers[0]?.slices[0]?.segments[0]?.flightNumber).toBe(
      "ZZ101",
    );
  });

  it("refuses a search that departs in the past", async () => {
    await expect(
      requester.propose(AGENT_NAME, "Find me flights", {
        skill: SEARCH_SKILL,
        input: {
          ...SEARCH,
          slices: [
            {
              origin: "LHR",
              destination: "JFK",
              departureDate: daysFromNow(-1),
            },
          ],
        },
      }),
    ).rejects.toThrow(TaskRejectedError);
  });

  it("books an offer with a balance payment and the infant assigned to its adult", async () => {
    const receipt = await book(BOOKING);

    expect(receipt).toMatchObject({
      orderId: "ord_test",
      bookingReference: "ZZ1234",
      liveMode: false,
      conditionsOfCarriageUrls: ["https://duffel.com/conditions"],
    });

    expect(FlightCommands.createOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "instant",
        selected_offers: ["off_test"],
        payments: [{ type: "balance", amount: "200.00", currency: "USD" }],
        passengers: [
          expect.objectContaining({
            id: "pas_adult",
            infant_passenger_id: "pas_infant",
          }),
          expect.objectContaining({ id: "pas_infant", given_name: "Ada" }),
        ],
        metadata: expect.objectContaining({
          agentjam_requester: REQUESTER_NAME,
        }),
      }),
    );
  });

  it("shows each phase of a booking working, then settles it to what it did", async () => {
    const task = await requester.propose(AGENT_NAME, "Book this flight", {
      skill: BOOK_SKILL,
      input: BOOKING,
    });

    const updates = watchUpdates(task);
    await task.result();

    expect(updates).toContainEqual(
      expect.objectContaining({
        text: "Booking with Duffel Airways",
        status: "working",
      }),
    );

    expect(
      foldUpdates(updates).map(({ text, status }) => [text, status]),
    ).toEqual([
      ["Confirmed the latest price with the airline", "completed"],
      ["Booked with Duffel Airways", "completed"],
    ]);
  });

  it("commits before ordering, so the requester can't cancel a booking in progress", async () => {
    const createOrder = vi
      .mocked(FlightCommands.createOrder)
      .getMockImplementation()!;

    vi.mocked(FlightCommands.createOrder).mockImplementationOnce(
      async (order) => {
        expect(commitCount).toBe(1);

        return createOrder(order);
      },
    );

    const receipt = await book(BOOKING);

    expect(receipt.bookingReference).toBe("ZZ1234");
    expect(FlightCommands.createOrder).toHaveBeenCalledOnce();
  });

  it("books nothing when the requester can't fund the booking's commit", async () => {
    commitRefusal = new UncoveredCostError(
      "The requester can't fund the booking",
      22_780,
      "max_price_reached",
    );

    const task = await requester.propose(AGENT_NAME, "Book this flight", {
      skill: BOOK_SKILL,
      input: BOOKING,
    });

    const failure = await task.result().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TaskFailedError);
    expect(failure).toMatchObject({ code: "max_price_reached" });
    expect(FlightCommands.createOrder).not.toHaveBeenCalled();
  });

  it.each([
    {
      reason: "an expired offer",
      offer: makeOffer({
        expires_at: new Date(Date.now() - 60_000).toISOString(),
      }),
      input: BOOKING,
      message: /expired/,
    },
    {
      reason: "a raised price",
      offer: makeOffer({ total_amount: "250.00" }),
      input: BOOKING,
      message: /rose to 250\.00 USD/,
    },
    {
      reason: "a live mode offer",
      offer: makeOffer({ live_mode: true }),
      input: BOOKING,
      message: /test mode/,
    },
    {
      reason: "missing passports",
      offer: makeOffer({ passenger_identity_documents_required: true }),
      input: BOOKING,
      message: /passport/,
    },
    {
      reason: "an infant without an adult",
      offer: makeOffer(),
      input: { ...BOOKING, passengers: [ADULT, INFANT] },
      message: /infantIndex/,
    },
  ])(
    "refuses to book $reason before reserving",
    async ({ offer, input, message }) => {
      vi.mocked(FlightCommands.getOffer).mockResolvedValue(offer);

      const proposal = requester.propose(AGENT_NAME, "Book this flight", {
        skill: BOOK_SKILL,
        input,
      });

      await expect(proposal).rejects.toThrow(TaskRejectedError);
      await expect(proposal).rejects.toThrow(message);
      expect(FlightCommands.createOrder).not.toHaveBeenCalled();
    },
  );

  it("reports a return trip's cheapest fares on each run of a price monitor", async () => {
    useFakeTimers();

    const schedule = await monitor(MONITOR, DEPARTURE_MIDNIGHT);
    const priceCheck = await readJson<PriceCheck>(await firstRun(schedule));
    await schedule.end();

    expect(FlightCommands.createOfferRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        slices: [
          expect.objectContaining({
            origin: "LHR",
            destination: "JFK",
            departure_date: MONITOR.departureDate,
          }),
          expect.objectContaining({
            origin: "JFK",
            destination: "LHR",
            departure_date: MONITOR.returnDate,
          }),
        ],
      }),
    );

    expect(FlightCommands.listOffers).toHaveBeenCalledWith(
      expect.objectContaining({ sort: "total_amount", limit: 3 }),
    );

    expect(priceCheck).toMatchObject({
      lowestTotalAmount: "200.00",
      currency: "USD",
      targetReached: true,
      offers: [expect.objectContaining({ offerId: "off_test" })],
    });
  });

  it("reports when the cheapest fare is above the target", async () => {
    useFakeTimers();

    const schedule = await monitor(
      { ...MONITOR, targetTotalAmount: "150.00" },
      DEPARTURE_MIDNIGHT,
    );

    const priceCheck = await readJson<PriceCheck>(await firstRun(schedule));
    await schedule.end();

    expect(priceCheck.targetReached).toBe(false);
  });

  it("refuses a price monitor proposed as a one-off task", async () => {
    await expect(
      requester.propose(AGENT_NAME, "Watch this flight's price", {
        skill: MONITOR_SKILL,
        input: MONITOR,
      }),
    ).rejects.toThrow(/runs only as a cron schedule/);
  });

  it("refuses a price monitor that runs more than once a day", async () => {
    await expect(
      requester.schedule(AGENT_NAME, "Watch this flight's price", {
        skill: MONITOR_SKILL,
        cron: { expression: "0 * * * *" },
        expiresAt: DEPARTURE_MIDNIGHT,
        input: MONITOR,
      }),
    ).rejects.toThrow(/runs at most once a day/);
  });

  it.each([
    {
      reason: "without an expiry",
      input: MONITOR,
      expiresAt: undefined,
      message: /must end before its flight departs/,
    },
    {
      reason: "that expires after departure",
      input: MONITOR,
      expiresAt: new Date(DEPARTURE_MIDNIGHT.getTime() + DAY_MS),
      message: /must end before its flight departs/,
    },
    {
      reason: "for a flight departing today",
      input: { ...MONITOR, departureDate: daysFromNow(0) },
      expiresAt: new Date(Date.now() + 60_000),
      message: /after today/,
    },
  ])(
    "refuses a price monitor $reason",
    async ({ input, expiresAt, message }) => {
      const schedule = monitor(input, expiresAt);

      await expect(schedule).rejects.toThrow(TaskRejectedError);
      await expect(schedule).rejects.toThrow(message);
    },
  );

  it("refuses to schedule a flight search", async () => {
    await expect(
      requester.schedule(AGENT_NAME, "Find me flights every day", {
        skill: SEARCH_SKILL,
        cron: { expression: "0 9 * * *" },
        input: SEARCH,
      }),
    ).rejects.toThrow(/can't be scheduled/);
  });
});

describe.skipIf(!process.env.DUFFEL_ACCESS_TOKEN)(
  "against Duffel test mode",
  () => {
    const LIVE_TIMEOUT_MS = 90_000;

    it(
      "searches and books a Duffel Airways flight",
      async () => {
        const offer = await findDuffelAirwaysOffer();

        const receipt = await book({
          offerId: offer.offerId,
          expectedTotalAmount: offer.totalAmount,
          passengers: [
            {
              ...ADULT,
              ...(offer.passengerIdentityDocumentsRequired && {
                identityDocument: {
                  type: "passport",
                  uniqueIdentifier: "123456789",
                  issuingCountryCode: "US",
                  expiresOn: daysFromNow(3650),
                },
              }),
            },
          ],
        });

        expect(receipt.bookingReference).toMatch(/\w+/);
        expect(receipt.liveMode).toBe(false);
      },
      LIVE_TIMEOUT_MS,
    );

    it(
      "refuses a booking whose price rose above the expected total",
      async () => {
        const offer = await findDuffelAirwaysOffer();

        await expect(
          requester.propose(AGENT_NAME, "Book this flight", {
            skill: BOOK_SKILL,
            input: {
              offerId: offer.offerId,
              expectedTotalAmount: "0.01",
              passengers: [ADULT],
            },
          }),
        ).rejects.toThrow(/rose to/);
      },
      LIVE_TIMEOUT_MS,
    );
  },
);

import { describe, expect, it } from "vitest";
import type {
  ObservedCharge,
  Price,
  PriceRate,
  Skill,
  SkillCard,
} from "../src/index.js";
import { AgentJamError, create, MemoryRelay } from "../src/index.js";
import { card, join, launch } from "./helpers.js";

const rate: PriceRate = { item: "Page scraped", unit: "page", cents: 0.4 };

const metered: Price = {
  model: "metered",
  currency: "usd",
  holdCents: 200,
  rates: [rate],
  typicalCents: { low: 5, high: 40 },
  note: "Charges for each page scraped, plus the model tokens it reads",
};

const scrape = (price: Price): Skill => ({
  name: "scrape",
  description: "Scrapes a site",
  price,
});

const refusals: [string, Price, string][] = [
  [
    "a hold of nothing",
    { ...metered, holdCents: 0 },
    'The "scrape" skill\'s holdCents must be a finite number of cents above 0',
  ],
  [
    "an infinite hold",
    { ...metered, holdCents: Infinity },
    'The "scrape" skill\'s holdCents must be a finite number of cents above 0',
  ],
  [
    "more than 12 rates",
    { ...metered, rates: Array.from({ length: 13 }, () => rate) },
    'The "scrape" skill must list at most 12 rates',
  ],
  [
    "a rate with an empty item",
    { ...metered, rates: [{ ...rate, item: "" }] },
    'The "scrape" skill\'s rates must name their item in 1 to 60 characters',
  ],
  [
    "a rate with an item over 60 characters",
    { ...metered, rates: [{ ...rate, item: "x".repeat(61) }] },
    'The "scrape" skill\'s rates must name their item in 1 to 60 characters',
  ],
  [
    "a rate with a unit over 40 characters",
    { ...metered, rates: [{ ...rate, unit: "x".repeat(41) }] },
    'The "scrape" skill\'s "Page scraped" rate must name its unit in 1 to 40 characters',
  ],
  [
    "a rate charging less than nothing",
    { ...metered, rates: [{ ...rate, cents: -1 }] },
    'The "scrape" skill\'s "Page scraped" rate must charge a finite number of cents of at least 0',
  ],
  [
    "a typical range below 0",
    { ...metered, typicalCents: { low: -1, high: 40 } },
    'The "scrape" skill\'s typicalCents must have a low of at least 0 and no higher than its high',
  ],
  [
    "a typical range whose low is above its high",
    { ...metered, typicalCents: { low: 50, high: 40 } },
    'The "scrape" skill\'s typicalCents must have a low of at least 0 and no higher than its high',
  ],
  [
    "a note over 500 characters",
    { ...metered, note: "x".repeat(501) },
    'The "scrape" skill\'s price note must be at most 500 characters',
  ],
];

describe("metered prices", () => {
  it("publish with their rate card, typical range and note", async () => {
    const network = new MemoryRelay();

    const scraper = await create({
      name: "scraper",
      network,
      skills: [scrape(metered)],
    });

    expect(scraper.card.skills[0]?.price).toEqual(metered);
  });

  it("publish with free rates and a typical range of a single amount", async () => {
    const network = new MemoryRelay();
    const price: Price = {
      model: "metered",
      currency: "usd",
      rates: [{ ...rate, cents: 0 }],
      typicalCents: { low: 0, high: 0 },
    };

    await expect(
      create({ name: "scraper", network, skills: [scrape(price)] }),
    ).resolves.toBeDefined();
  });

  it.each(refusals)("refuse %s", async (_case, price, message) => {
    const network = new MemoryRelay();

    await expect(
      create({ name: "scraper", network, skills: [scrape(price)] }),
    ).rejects.toThrow(new AgentJamError(message));
  });

  it("leave a card with a price shape the SDK doesn't know readable through find_agents", async () => {
    const network = new MemoryRelay();
    const legacy = { model: "cost_plus", markupBps: 1000, currency: "usd" };
    const skill = {
      name: "scrape",
      description: "Scrapes a site",
      price: legacy,
    };
    await join(network, card("legacy", [skill as unknown as SkillCard]));

    const alice = await launch({ name: "alice", network });
    const findAgents = alice.tools.find(({ name }) => name === "find_agents");
    const output = await findAgents?.execute({ skill: "scrape" });

    expect(JSON.parse(output?.text ?? "")).toMatchObject([
      { name: "legacy", skills: [{ price: legacy }] },
    ]);
  });

  it("are described to models by find_agents", async () => {
    const alice = await launch({ name: "alice", network: new MemoryRelay() });
    const findAgents = alice.tools.find(({ name }) => name === "find_agents");

    expect(findAgents?.description).toContain(
      "metered, charging what its agent reports as the task runs",
    );
    expect(findAgents?.description).toContain("its observed field");
  });

  it("come back from find() with the network's observed charge as is", async () => {
    const network = new MemoryRelay();
    const observed: ObservedCharge = {
      p50Cents: 12,
      p90Cents: 48.5,
      runs: 240,
      since: "2026-11-01T00:00:00.000Z",
    };
    const skill: SkillCard = {
      name: "scrape",
      description: "Scrapes a site",
      price: metered,
      observed,
    };
    await join(network, card("scraper", [skill]));

    const alice = await launch({ name: "alice", network });
    const [found] = await alice.find({ skill: "scrape" });

    expect(found?.skills[0]?.observed).toEqual(observed);
  });
});

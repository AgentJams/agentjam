import { Database } from "@agentjam/lib-database";
import { index, prop } from "@typegoose/typegoose";
import { describe, expect, it } from "vitest";
import { useMemoryMongo } from "../src/index.js";

@index({ name: 1 }, { unique: true })
class Item {
  @prop({ required: true })
  public name!: string;
}

const database = new Database();
const Items = database.model(Item);

describe("useMemoryMongo with clearAfterEach", () => {
  useMemoryMongo(database, { clearAfterEach: true });

  it("connects the database before the test", async () => {
    await Items.create({ name: "first" });

    expect(await Items.countDocuments()).toBe(1);
  });

  it("empties every collection after each test, and keeps the indexes its models built", async () => {
    expect(await Items.countDocuments()).toBe(0);

    await Items.create({ name: "first" });

    await expect(Items.create({ name: "first" })).rejects.toThrow(
      /duplicate key/,
    );
  });
});

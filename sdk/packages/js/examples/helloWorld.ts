import { create, MemoryRelay } from "@agentjam/sdk";

const network = new MemoryRelay();

const greeter = await create({
  name: "greeter",
  description: "Greets people by name",
  network,
});

await greeter.connect({
  onMessage: (message) => `Hello, ${message.text}!`,
});

const requester = await create({ name: "alice", network });
const alice = await requester.connect();
const reply = await alice.send("greeter", "Alice");

console.log(reply.text);

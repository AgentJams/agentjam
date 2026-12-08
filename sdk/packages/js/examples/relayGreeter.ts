import { create, HttpRelay } from "@agentjam/sdk";

const greeter = await create({
  name: "greeter",
  description: "Greets people by name",
  network: new HttpRelay(),
});

await greeter.connect({
  onMessage: (message) => `Hello, ${message.text}!`,
});

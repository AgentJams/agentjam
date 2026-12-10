import { testPeerDependencies } from "@agentjam/lib-testing";
import { fileURLToPath } from "node:url";

testPeerDependencies(fileURLToPath(new URL("..", import.meta.url)));

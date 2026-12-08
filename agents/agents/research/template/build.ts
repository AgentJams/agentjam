import "dotenv/config";
import { SandboxServices } from "../src/sandbox/services.js";

const { name, built } = await SandboxServices.buildTemplate();

console.log(
  built ? `Built template ${name}` : `Template ${name} is already built`,
);

import "dotenv/config";
import { SandboxServices } from "../../src/sandbox/services.js";

export default async function setup() {
  if (!process.env.E2B_API_KEY)
    throw new Error(
      "Set E2B_API_KEY in agents/video/.env or the environment to run the live tests",
    );

  console.log(
    "Checking the sandbox template matches this code, and building it if it doesn't...",
  );

  const { name, built } = await SandboxServices.buildTemplate();

  console.log(
    built ? `Built template ${name}` : `Template ${name} is already built`,
  );
}

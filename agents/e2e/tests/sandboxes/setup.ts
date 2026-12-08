import "dotenv/config";
import { SandboxServices as FactorySandbox } from "../../../agents/factory/src/sandbox/services.js";
import { SandboxServices as ResearchSandbox } from "../../../agents/research/src/sandbox/services.js";
import { SandboxServices as SalesSandbox } from "../../../agents/sales/src/sandbox/services.js";
import { SandboxServices as SecuritySandbox } from "../../../agents/security/src/sandbox/services.js";
import { SandboxServices as VideoSandbox } from "../../../agents/video/src/sandbox/services.js";

export default async function setup() {
  if (!process.env.E2B_API_KEY) {
    throw new Error(
      "Set E2B_API_KEY in e2e/.env or the environment to run the sandbox tests",
    );
  }

  if (process.env.E2B_TEMPLATE) {
    throw new Error(
      "Unset E2B_TEMPLATE to run the sandbox tests, since every agent would read it as its own template",
    );
  }

  await Promise.all(
    [
      ResearchSandbox,
      SalesSandbox,
      SecuritySandbox,
      FactorySandbox,
      VideoSandbox,
    ].map((workbench) => workbench.buildTemplate()),
  );
}

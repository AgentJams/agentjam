import { KEPT_FOR_MS, Workbench } from "@agentjam/lib-harness";
import {
  DEFAULT_TEMPLATE_NAME,
  MAX_DELIVERY_BYTES,
  SANDBOX_MEMORY_MIB,
  SANDBOX_TIMEOUT_MS,
  SANDBOX_VCPUS,
  TEMPLATE_DIR,
  WORKSPACE_LAYOUT,
} from "./constants.js";
import { SANDBOX_TEMPLATE } from "./template.js";

// INVARIANT: every workspace is opened without network options, so the sandbox is offline. The
// evidence in it is fetched by the host, and no provider credential ever enters it.
export const SandboxServices = new Workbench({
  template: {
    name: process.env.E2B_TEMPLATE || DEFAULT_TEMPLATE_NAME,
    definition: SANDBOX_TEMPLATE,
    cpuCount: SANDBOX_VCPUS,
    memoryMB: SANDBOX_MEMORY_MIB,
    directory: TEMPLATE_DIR,
  },
  layout: WORKSPACE_LAYOUT,
  envs: { NO_COLOR: "1", PYTHONUNBUFFERED: "1" },
  timeoutMs: SANDBOX_TIMEOUT_MS,
  keptForMs: KEPT_FOR_MS,
  maxDeliveryBytes: MAX_DELIVERY_BYTES,
});

import { KEPT_FOR_MS, Workbench } from "@agentjam/lib-harness";
import {
  DEFAULT_TEMPLATE_NAME,
  MAX_DELIVERY_BYTES,
  SANDBOX_ENVS,
  SANDBOX_MEMORY_MIB,
  SANDBOX_TIMEOUT_MS,
  SANDBOX_VCPUS,
  TEMPLATE_DIR,
  WORKSPACE_LAYOUT,
} from "./constants.js";
import { SANDBOX_TEMPLATE } from "./template.js";

export const SandboxServices = new Workbench({
  template: {
    name: process.env.E2B_TEMPLATE || DEFAULT_TEMPLATE_NAME,
    definition: SANDBOX_TEMPLATE,
    cpuCount: SANDBOX_VCPUS,
    memoryMB: SANDBOX_MEMORY_MIB,
    directory: TEMPLATE_DIR,
  },
  layout: WORKSPACE_LAYOUT,
  envs: SANDBOX_ENVS,
  timeoutMs: SANDBOX_TIMEOUT_MS,
  maxDeliveryBytes: MAX_DELIVERY_BYTES,
  keptForMs: KEPT_FOR_MS,
});

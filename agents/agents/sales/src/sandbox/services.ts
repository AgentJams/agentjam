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

// INVARIANT: no credential is passed in `envs` and no task opens a sandbox with network options, so
// a sandbox holds only the lead files the host writes into it and never reaches a search provider.
export const SandboxServices = new Workbench({
  template: {
    name: process.env.E2B_TEMPLATE || DEFAULT_TEMPLATE_NAME,
    definition: SANDBOX_TEMPLATE,
    cpuCount: SANDBOX_VCPUS,
    memoryMB: SANDBOX_MEMORY_MIB,
    directory: TEMPLATE_DIR,
  },
  layout: WORKSPACE_LAYOUT,
  envs: {},
  timeoutMs: SANDBOX_TIMEOUT_MS,
  maxDeliveryBytes: MAX_DELIVERY_BYTES,
  keptForMs: KEPT_FOR_MS,
});

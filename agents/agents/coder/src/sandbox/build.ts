import { TemplateServices } from "@agentjam/lib-harness";
import { CODER_TEMPLATE } from "./template.js";

const { name, built } = await TemplateServices.build(CODER_TEMPLATE);

console.log(
  built ? `Built template ${name}` : `Template ${name} is already built`,
);

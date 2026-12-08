import { MongoTraceStore } from "@agentjam/lib-traces";
import {
  TraceConversationModel,
  TraceEventModel,
  TraceModel,
} from "./models.js";

export const TraceCommands = new MongoTraceStore({
  traces: TraceModel,
  events: TraceEventModel,
  conversations: TraceConversationModel,
});

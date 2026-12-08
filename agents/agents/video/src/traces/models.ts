import { Trace, TraceConversation, TraceEvent } from "@agentjam/lib-traces";
import { database } from "../database/models.js";

export const TraceModel = database.model(Trace);

export const TraceEventModel = database.model(TraceEvent);

export const TraceConversationModel = database.model(TraceConversation);

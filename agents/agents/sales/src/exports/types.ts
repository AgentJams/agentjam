import type {
  ListedProspect,
  ProspectingContext,
} from "../prospecting/types.js";

export interface ExportRequest {
  prospects: ListedProspect[];
  source: string;
}

export type ExportContext = Pick<ProspectingContext, "task">;

export interface ExportReport {
  prospects: number;
  withEmail: number;
  files: string[];
}

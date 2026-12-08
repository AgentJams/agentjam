import type { Deliverable, DeliverableGuide, ResearchKind } from "./types.js";

// INVARIANT: each names a directory of skills/, the guide a kind's director is told to read first.
export const FIRST_SKILLS: Record<ResearchKind, string> = {
  research: "research-workflow",
  analysis: "data-analysis",
  factCheck: "fact-checking",
  literature: "academic-literature",
  comparison: "comparison-matrix",
  digest: "recent-events",
};

export const MATRIX_FILE = "data/matrix.csv";

export const KIND_NOUN = "kind";

export const MAX_KIND_DRAFTS = 2;

// INVARIANT: a kind's report isn't accepted without these files of the project, which are delivered with it.
export const REQUIRED_FILES: Record<ResearchKind, string[]> = {
  research: [],
  analysis: [],
  factCheck: [],
  literature: [],
  comparison: [MATRIX_FILE],
  digest: [],
};

// INVARIANT: `res export --to <format>` writes a file with this ending under out/, FORMATS in template/res/export.py.
export const DELIVERABLES: Record<Deliverable, DeliverableGuide> = {
  pdf: {
    name: "a PDF of the report",
    extension: "pdf",
    make: "res export --to pdf",
  },
  docx: {
    name: "a Word file of the report",
    extension: "docx",
    make: "res export --to docx",
  },
  pptx: {
    name: "a slide deck",
    extension: "pptx",
    make: "res export --to pptx, from a slides.md you write",
  },
  xlsx: {
    name: "a workbook of the tables",
    extension: "xlsx",
    make: "res export --to xlsx, from the CSV files under data/",
  },
  csv: {
    name: "a CSV dataset",
    extension: "csv",
    make: "res export --to csv data/<name>.csv, from the table you built",
  },
  dashboard: {
    name: "an HTML dashboard",
    extension: "html",
    make: "res export --to dashboard, from a dashboard.json you write",
  },
};

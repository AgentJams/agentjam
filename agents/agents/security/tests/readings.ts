import type { ReviewDraft } from "@agentjam/lib-harness";
import type { Evidence, GateReading } from "../src/gate/types.js";

export const passingReview = (prompt: string): ReviewDraft => ({
  rows: [...new Set(prompt.match(/[FC]-\d{3}/g))].map((id) => ({
    id,
    seen: "The output shows the response without the header.",
    pass: true,
    note: "",
  })),
  remarks: [],
});

const CATEGORIES = [
  ["WSTG-INFO", "Information Gathering"],
  ["WSTG-CONF", "Configuration and Deployment Management"],
  ["WSTG-IDNT", "Identity Management"],
  ["WSTG-ATHN", "Authentication"],
  ["WSTG-ATHZ", "Authorization"],
  ["WSTG-SESS", "Session Management"],
  ["WSTG-INJT", "Injection"],
  ["WSTG-ERRH", "Error Handling"],
  ["WSTG-CRYP", "Weak Cryptography"],
  ["WSTG-BUSL", "Business Logic"],
  ["WSTG-CLNT", "Client-side"],
  ["WSTG-APIT", "API Testing"],
  ["WSTG-WASM", "WebAssembly Testing"],
] as const;

export const EVIDENCE: Evidence = {
  finding: {
    id: "F-001",
    title: "The home page can be framed by any site",
    category: "WSTG-CLNT",
    severity: "medium",
    url: "https://shop.example.com/",
    summary:
      "No frame-ancestors directive is sent, so the page can be overlaid.",
    steps: ["Request the home page", "Read the response headers"],
    evidence: "GET / answers 200 with neither header.",
  },
  script:
    'import assess, sys\nanswer = assess.fetch("GET", assess.origin() + "/")\n',
  exitCode: 0,
  output: "X-Frame-Options: []\n",
  requestCount: 1,
  requests: [
    {
      method: "GET",
      url: "https://shop.example.com/",
      decision: "forwarded",
      reason: null,
      status: 200,
    },
  ],
};

export const gateReading = (
  changes: Partial<GateReading> = {},
): GateReading => ({
  reruns: [],
  evidence: [],
  coverage: CATEGORIES.map(([id, name]) => ({
    id,
    name,
    status: "covered",
    note: "Mapped and checked every public page for this category.",
  })),
  problems: [],
  ...changes,
});

export const readingWithFinding = (evidence: Evidence = EVIDENCE) =>
  gateReading({
    reruns: [
      {
        id: evidence.finding.id,
        title: evidence.finding.title,
        reproduced: true,
        exitCode: 0,
      },
    ],
    evidence: [evidence],
  });

import type { Attachment } from "@agentjam/sdk";
import type { CustomerList, Lead, ReadRows } from "../leads/types.js";
import { linkedinKey } from "../leads/utils.js";
import {
  CUSTOMER_LIST_EXTENSIONS,
  DEFAULT_CUSTOMER_LIST_EXTENSION,
  MAX_CUSTOMER_LIST_BYTES,
  MAX_LISTED_PROBLEMS,
} from "./constants.js";
import {
  selectionRecordSchema,
  submittedRowSchema,
  type CheckedSubmission,
  type EarlierSelection,
  type SelectedProspect,
} from "./types.js";

/**
 * Checks the prospects a model handed in as a file against what the task's searches really found.
 * A row is kept when it names a person a search returned, once, with a rationale, and its name and
 * LinkedIn URL are then taken from the search, not from the file.
 *
 * @param read The file's rows, or why it couldn't be read.
 * @param found Every person the task's searches returned, by LinkedIn profile.
 * @param limit The most prospects that may be handed in.
 * @return The rows that may be handed in, at most `limit` of them, and what is wrong with the file.
 */
export const checkSubmission = (
  { rows, problem }: ReadRows,
  found: Map<string, Lead>,
  limit: number,
): CheckedSubmission => {
  const problems = problem === undefined ? [] : [problem];
  const prospects: SelectedProspect[] = [];
  const seen = new Set<string>();

  rows.forEach((row, index) => {
    const parsed = submittedRowSchema.safeParse(row);

    if (!parsed.success) {
      const issues = parsed.error.issues.map(
        ({ path, message }) => `${path.join(".") || "row"}: ${message}`,
      );

      problems.push(`Row ${index + 1} can't be read (${issues.join("; ")}).`);

      return;
    }

    const {
      name,
      linkedinUrl,
      title,
      company,
      companyDomain,
      score,
      rationale,
    } = parsed.data;

    const key = linkedinKey(linkedinUrl);
    const lead = key === undefined ? undefined : found.get(key);

    if (key === undefined || lead === undefined) {
      problems.push(
        `Row ${index + 1} (${name}): no searchPeople result returned ${linkedinUrl}, so this person can't be submitted.`,
      );

      return;
    }

    if (seen.has(key)) {
      problems.push(
        `Row ${index + 1} (${name}) is the same person as an earlier row.`,
      );

      return;
    }

    seen.add(key);

    prospects.push({
      name: lead.name,
      linkedinUrl: lead.linkedinUrl,
      title: title ?? lead.title,
      company: company ?? lead.company,
      companyDomain: companyDomain ?? undefined,
      score: score ?? undefined,
      rationale,
    });
  });

  if (prospects.length === 0 && problems.length === 0)
    problems.push("The file holds no prospects.");

  if (prospects.length > limit) {
    problems.push(
      `The file holds ${prospects.length} prospects, and at most ${limit} may be submitted. Run leads select --limit ${limit}.`,
    );
  }

  return { prospects: prospects.slice(0, limit), problems };
};

export const listedProblems = (problems: string[]) => [
  ...problems.slice(0, MAX_LISTED_PROBLEMS),
  ...(problems.length > MAX_LISTED_PROBLEMS
    ? [`and ${problems.length - MAX_LISTED_PROBLEMS} more like these.`]
    : []),
];

export const customerListFile = (name: string) => {
  const extension = name.split(".").at(-1)?.toLowerCase() ?? "";

  // INVARIANT: only a known extension is kept from the name the requester gave, so nothing a requester wrote
  // reaches a shell command.
  return `customers.${CUSTOMER_LIST_EXTENSIONS.includes(extension) ? extension : DEFAULT_CUSTOMER_LIST_EXTENSION}`;
};

const listTooLarge = (name: string) =>
  `"${name}" is larger than ${MAX_CUSTOMER_LIST_BYTES / (1024 * 1024)} MB. Attach a shorter customer list.`;

const isCustomerList = ({ name }: Attachment) =>
  CUSTOMER_LIST_EXTENSIONS.some((extension) =>
    name.toLowerCase().endsWith(`.${extension}`),
  );

export const attachedCustomerList = (attachments: Attachment[]) =>
  attachments.find(isCustomerList);

export const customerListProblem = (attachments: Attachment[]) => {
  const file = attachedCustomerList(attachments);

  return file !== undefined && (file.size ?? 0) > MAX_CUSTOMER_LIST_BYTES
    ? listTooLarge(file.name)
    : undefined;
};

export const readCustomerList = async (
  file: Attachment,
): Promise<CustomerList> => {
  const data = await file.bytes();

  if (data.byteLength > MAX_CUSTOMER_LIST_BYTES)
    throw new Error(listTooLarge(file.name));

  return { name: file.name, data };
};

export const icpSummary = (icpJson: string | undefined) => {
  try {
    const summary: unknown = (
      JSON.parse(icpJson ?? "") as { summary?: unknown } | null
    )?.summary;

    return typeof summary === "string" && summary.trim() !== ""
      ? summary.trim()
      : undefined;
  } catch {
    return undefined;
  }
};

export const earlierSelection = (records: unknown[]): EarlierSelection =>
  records
    .flatMap((record) => {
      const parsed = selectionRecordSchema.safeParse(record);

      return parsed.success ? [parsed.data.selection] : [];
    })
    .reduce(
      (earlier, selection) => ({
        leads: [...earlier.leads, ...selection.leads],
        searches: Math.max(earlier.searches, selection.searches),
        notes: Math.max(earlier.notes, selection.notes),
        sandboxSeconds: Math.max(
          earlier.sandboxSeconds,
          selection.sandboxSeconds,
        ),
      }),
      { leads: [], searches: 0, notes: 0, sandboxSeconds: 0 },
    );

export const foundLeads = (leads: Lead[]) =>
  new Map(
    leads.flatMap((lead) => {
      const key = linkedinKey(lead.linkedinUrl);

      return key === undefined ? [] : [[key, lead] as const];
    }),
  );

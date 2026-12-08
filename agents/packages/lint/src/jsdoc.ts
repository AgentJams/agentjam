import type { ESTree } from "@oxlint/plugins";

type Section =
  | "description"
  | "warning"
  | "invariant"
  | "precondition"
  | "postcondition"
  | "tags";

export interface Tag {
  kind: string;
  name: string;
  description: string;
}

export interface JSDoc {
  description: string;
  tags: Tag[];
  isMultiline: boolean;
  isOrdered: boolean;
}

const sectionOrder: readonly Section[] = [
  "description",
  "warning",
  "invariant",
  "precondition",
  "postcondition",
  "tags",
];

const sectionLabels = new Map<string, Section>([
  ["WARNING:", "warning"],
  ["INVARIANT:", "invariant"],
  ["Precondition:", "precondition"],
  ["Postcondition:", "postcondition"],
]);

const tagAliases = new Map([
  ["arg", "param"],
  ["argument", "param"],
  ["return", "returns"],
]);

export const isJSDoc = (comment: ESTree.Comment) =>
  comment.type === "Block" && comment.value.startsWith("*");

const classifyLine = (line: string): Section | null => {
  if (line.startsWith("@")) return "tags";

  const label = [...sectionLabels.keys()].find((key) => line.startsWith(key));

  return label ? sectionLabels.get(label)! : null;
};

const parseTag = (line: string): Tag => {
  const [, alias = "", rest = ""] = /^@(\w+)\s*(.*)$/.exec(line) ?? [];
  const kind = tagAliases.get(alias) ?? alias;
  const text = rest.replace(/^\{[^}]*\}\s*/, "");

  if (kind !== "param") return { kind, name: "", description: text };

  const [, name = "", description = ""] = /^(\S+)\s*(.*)$/.exec(text) ?? [];

  return {
    kind,
    name: name.replace(/^\[|\]$/g, "").split("=")[0]!,
    description: description.replace(/^-\s*/, ""),
  };
};

/**
 * Parses a JSDoc block into its description and tags, and checks its sections come in order.
 *
 * @param comment A block comment that `isJSDoc` accepts.
 * @return The description, the tags with continuation lines joined, whether the block spans its own
 * lines, and whether its sections follow the order description, WARNING, INVARIANT, Precondition,
 * Postcondition and tags, each after a blank line.
 */
export const parseJSDoc = (comment: ESTree.Comment): JSDoc => {
  const lines = comment.value
    .split("\n")
    .map((line) => line.replace(/^\s*\*?\s?/, "").trim());

  const description: string[] = [];
  const tags: Tag[] = [];
  let section: Section = "description";
  let isOrdered = true;
  let previous = "";

  for (const line of lines) {
    const kind = classifyLine(line);

    if (kind && kind !== section) {
      const isLater =
        sectionOrder.indexOf(kind) > sectionOrder.indexOf(section);

      isOrdered &&= isLater && previous === "";
      section = kind;
    }

    if (kind === "tags") tags.push(parseTag(line));
    else if (section === "tags" && line) tags.at(-1)!.description += ` ${line}`;
    else if (section === "description" && line) description.push(line);

    previous = line;
  }

  return {
    description: description.join(" "),
    tags,
    isMultiline: lines.length > 2 && lines[0] === "" && lines.at(-1) === "",
    isOrdered,
  };
};

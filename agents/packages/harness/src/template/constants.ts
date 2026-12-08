export const TEMPLATE_TAG_LENGTH = 12;

// INVARIANT: a unit test compares this file, committed in the agent's template/ directory, with the code's
// tag, so a template change can't merge before someone with an E2B key has built it.
export const BUILT_TAG_FILE = "built-tag.txt";

// WARNING: running a copied script locally leaves Python's bytecode beside it, which no build copies,
// so the tag leaves it out too and comes out the same on every machine.
export const UNCOPIED_DIRECTORY = "__pycache__";
export const UNCOPIED_EXTENSION = ".pyc";

const isGitVariable = (name: string) => name.startsWith("GIT_");

export const scratchEnvironment = (): NodeJS.ProcessEnv =>
  // INVARIANT: no `GIT_*` variable of this process reaches a scratch repository. A git hook or
  // `git rebase --exec` exports `GIT_DIR`, `GIT_WORK_TREE` and `GIT_INDEX_FILE` to what it runs,
  // and git obeys them over the directory it is run in, so tests started from one would otherwise
  // commit to, and reconfigure, the repository the hook belongs to. The scratch repositories also
  // never read the machine's own git configuration, so a developer's signing key, hooks and file
  // monitor stay out of them.
  ({
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !isGitVariable(name)),
    ),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  });

export const gitVariables = (environment: NodeJS.ProcessEnv) =>
  Object.keys(environment).filter(isGitVariable).toSorted();

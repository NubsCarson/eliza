// Transports git may use for any spawn here. Blocks `ext` (arbitrary command
// execution), `file` (local repo disclosure) and the `git://` daemon
// (unauthenticated / MITM-able) while keeping the transports real remotes use.
export const GIT_ALLOWED_PROTOCOLS = "http:https:ssh";

// Highest-precedence config that a helper-writable repository cannot override.
// Only `-c` outranks repo-local config, so these neutralise a hostile
// core.fsmonitor (status/diff), core.hooksPath (commit and push hooks),
// core.sshCommand (a push over ssh still needs ssh itself), and commit and
// push signing.
const HARDENED_GIT_CONFIG = [
  "core.fsmonitor=false",
  "core.hooksPath=/dev/null",
  "core.sshCommand=ssh",
  "commit.gpgSign=false",
  "push.gpgSign=false",
].flatMap((override) => ["-c", override]);

/**
 * The single hardened way to run git in a helper-writable work tree: the
 * unsandboxed runtime inspects, commits and pushes trees a sandboxed coding
 * agent controls, and git runs attacker-chosen commands from repository-local
 * config, attributes and hooks there. This returns the argv and environment
 * that close those vectors, for both async spawn and sync spawnSync/execFileSync
 * call sites, so the policy lives in one place.
 *
 * `-c` overrides outrank repo-local config. GIT_NO_LAZY_FETCH stops git
 * fetching a missing object from a promisor remote the repository names, which
 * would run that remote's transport, credential helper or askpass; the command
 * fails on the missing object instead. Where git is too old to honour it,
 * GIT_ALLOW_PROTOCOL still rules out the `ext` transport and
 * GIT_TERMINAL_PROMPT a wait on a terminal. `diff` also gets
 * --no-ext-diff/--no-textconv, which keep it from running an external diff
 * command or a textconv driver the repository configures.
 *
 * Two residuals remain. Attributes stay in effect because they decide the
 * bytes a commit stores, so a clean/smudge filter the repository both selects
 * (`.gitattributes` or `.git/info/attributes`) and defines (`filter.<name>`)
 * still runs on status, diff and add; no flag reaches it. On push, a repo-local
 * `credential.helper` or `core.askPass` runs whenever the remote asks for
 * credentials, which holds until push takes its credentials from outside the
 * repository.
 */
export function hardenedGitSpawn(
  args: readonly string[],
  base: NodeJS.ProcessEnv = process.env,
): {
  args: string[];
  env: NodeJS.ProcessEnv;
} {
  const [subcommand, ...rest] = args;
  return {
    args: [
      ...HARDENED_GIT_CONFIG,
      subcommand,
      ...(subcommand === "diff" ? ["--no-ext-diff", "--no-textconv"] : []),
      ...rest,
    ],
    env: hardenedGitEnv(base),
  };
}

/**
 * The environment half of {@link hardenedGitSpawn}. Commands that run before
 * any work tree exists (clone, ls-remote) have no repository config to
 * override, so they take only this and keep the deployment's own
 * core.sshCommand or GIT_SSH.
 */
export function hardenedGitEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: GIT_ALLOWED_PROTOCOLS,
    GIT_NO_LAZY_FETCH: "1",
  };
  // Callers pass literal pathspecs; inherited GIT_*_PATHSPECS modes must not
  // reinterpret them.
  delete env.GIT_LITERAL_PATHSPECS;
  delete env.GIT_GLOB_PATHSPECS;
  delete env.GIT_NOGLOB_PATHSPECS;
  delete env.GIT_ICASE_PATHSPECS;
  return env;
}

/**
 * Git operations for Coding Workspace Service
 *
 * Extracted from workspace-service.ts — provides git status, commit, push,
 * and PR creation as standalone functions operating on workspace paths.
 *
 * @module services/workspace-git-ops
 */

import type {
  PullRequestInfo,
  WorkspaceFinalization,
  WorkspaceService,
} from "git-workspace-service";
import { hardenedGitSpawn } from "./workspace-diff.js";
import type {
  CommitOptions,
  PROptions,
  PushOptions,
  WorkspaceResult,
  WorkspaceStatusResult,
} from "./workspace-types.js";

/**
 * Get workspace git status (branch, staged/modified/untracked files).
 */
export async function getStatus(
  workspacePath: string,
): Promise<WorkspaceStatusResult> {
  const { execFileSync } = await import("node:child_process");

  const status = hardenedGitSpawn(["status", "--porcelain"]);
  const statusOutput = execFileSync("git", status.args, {
    cwd: workspacePath,
    env: status.env,
    encoding: "utf-8",
  });

  const branch = hardenedGitSpawn(["branch", "--show-current"]);
  const branchOutput = execFileSync("git", branch.args, {
    cwd: workspacePath,
    env: branch.env,
    encoding: "utf-8",
  }).trim();

  const lines = statusOutput.split("\n").filter(Boolean);
  const modified: string[] = [];
  const staged: string[] = [];
  const untracked: string[] = [];

  for (const line of lines) {
    const indexStatus = line[0];
    const workTreeStatus = line[1];
    const filename = line.slice(3);

    if (indexStatus === "?" && workTreeStatus === "?") {
      untracked.push(filename);
    } else if (indexStatus !== " " && indexStatus !== "?") {
      staged.push(filename);
    } else if (workTreeStatus !== " ") {
      modified.push(filename);
    }
  }

  return {
    branch: branchOutput,
    clean: lines.length === 0,
    modified,
    staged,
    untracked,
  };
}

/**
 * Commit changes in a workspace directory.
 * Returns the commit hash.
 */
export async function commit(
  workspacePath: string,
  options: CommitOptions,
  log: (msg: string) => void,
): Promise<string> {
  const { execFileSync } = await import("node:child_process");

  if (options.all) {
    const add = hardenedGitSpawn(["add", "-A"]);
    execFileSync("git", add.args, { cwd: workspacePath, env: add.env });
  }

  // --no-verify is the belt beside core.hooksPath=/dev/null: a helper-written
  // pre-commit/commit-msg hook never runs when the runtime makes this commit.
  const commitSpawn = hardenedGitSpawn([
    "commit",
    "--no-verify",
    "-m",
    options.message,
  ]);
  execFileSync("git", commitSpawn.args, {
    cwd: workspacePath,
    env: commitSpawn.env,
  });

  const revParse = hardenedGitSpawn(["rev-parse", "HEAD"]);
  const hash = execFileSync("git", revParse.args, {
    cwd: workspacePath,
    env: revParse.env,
    encoding: "utf-8",
  }).trim();

  log(`Committed ${hash.slice(0, 8)} in workspace at ${workspacePath}`);
  return hash;
}

/**
 * Push changes to remote for a workspace.
 */
export async function push(
  workspacePath: string,
  branch: string,
  options: PushOptions | undefined,
  log: (msg: string) => void,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  const { execFileSync } = await import("node:child_process");

  const args = ["push"];
  if (options?.setUpstream) {
    args.push("-u", "origin", branch);
  }
  if (options?.force) {
    args.push("--force");
  }

  // Only the overrides apply here: push keeps the caller's credential
  // environment.
  execFileSync("git", hardenedGitSpawn(args).args, { cwd: workspacePath, env });
  log(`Pushed workspace at ${workspacePath}`);
}

/**
 * Create a pull request for a workspace via the underlying WorkspaceService.
 */
export async function createPR(
  workspaceService: WorkspaceService,
  workspace: WorkspaceResult,
  workspaceId: string,
  options: PROptions,
  log: (msg: string) => void,
): Promise<PullRequestInfo> {
  const finalization: WorkspaceFinalization = {
    push: false, // Already pushed
    createPr: true,
    pr: {
      title: options.title,
      body: options.body,
      targetBranch: options.base ?? workspace.baseBranch,
      draft: options.draft,
      labels: options.labels,
      reviewers: options.reviewers,
    },
    cleanup: false,
  };

  const result = await workspaceService.finalize(workspaceId, finalization);
  if (!result) {
    throw new Error("Failed to create PR");
  }

  log(`Created PR #${result.number} for workspace ${workspaceId}`);
  return result;
}

/**
 * The default-branch lookup runs `git ls-remote` before any workspace exists,
 * so it takes the hardened environment but not the repository-config
 * overrides: a deployment's own ssh wrapper must still carry the connection.
 */
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  _clearDefaultBranchCache,
  resolveDefaultBranch,
} from "../services/workspace-service.ts";

const originalGitSsh = process.env.GIT_SSH;
const cleanupDirs: string[] = [];

afterEach(() => {
  if (originalGitSsh === undefined) delete process.env.GIT_SSH;
  else process.env.GIT_SSH = originalGitSsh;
  _clearDefaultBranchCache();
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveDefaultBranch", () => {
  it("connects over ssh through the deployment's GIT_SSH", async () => {
    const dir = mkdtempSync(join(tmpdir(), "default-branch-ssh-"));
    cleanupDirs.push(dir);
    const marker = join(dir, "invoked");
    const wrapper = join(dir, "ssh-wrapper.sh");
    writeFileSync(wrapper, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
    chmodSync(wrapper, 0o755);
    process.env.GIT_SSH = wrapper;

    const branch = await resolveDefaultBranch(
      "ssh://git@example.invalid/owner/repo.git",
    );

    expect(branch).toBe("main");
    expect(existsSync(marker)).toBe(true);
  });
});

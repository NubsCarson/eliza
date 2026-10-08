/**
 * Verifies workspace-diff — real git capture.
 * Drives a real subprocess against a temporary git workspace; deterministic (no live model).
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  captureBaselineDirty,
  captureBaselineSha,
  captureChangeSet,
  getWorkspaceBranch,
  hardenedGitSpawn,
  parseLsFiles,
  summarizeChangeSet,
  verifyChangedFilesOnDisk,
} from "../../src/services/workspace-diff.ts";
import { commit } from "../../src/services/workspace-git-ops.ts";

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

describe("workspace-diff — real git capture", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "wsdiff-"));
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.email", "t@t.t"]);
    git(dir, ["config", "user.name", "t"]);
    writeFileSync(join(dir, "index.html"), "<h1>placeholder</h1>\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "init"]);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("captures the HEAD sha as baseline inside a work tree", async () => {
    const sha = await captureBaselineSha(dir);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("returns undefined baseline outside a git work tree", async () => {
    const plain = mkdtempSync(join(tmpdir(), "plain-"));
    try {
      expect(await captureBaselineSha(plain)).toBeUndefined();
      expect(await getWorkspaceBranch(plain)).toBeUndefined();
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("captures the named branch for failover resume metadata", async () => {
    git(dir, ["branch", "-M", "resume-work"]);
    expect(await getWorkspaceBranch(dir)).toBe("resume-work");
    git(dir, ["checkout", "--detach", "-q"]);
    expect(await getWorkspaceBranch(dir)).toBeUndefined();
  });

  it("captures tool-written files outside a git work tree", async () => {
    const plain = mkdtempSync(join(tmpdir(), "plain-"));
    try {
      writeFileSync(join(plain, "deploy.txt"), "deployed\n");
      const cs = await captureChangeSet(plain, undefined, ["deploy.txt"]);
      expect(cs).toBeDefined();
      expect(cs?.changedFiles).toEqual(["deploy.txt"]);
      expect(cs?.diffStat).toMatch(/1 file changed/);
      expect(cs?.diffStat).toContain("deploy.txt");
      expect(cs?.diff).toContain("deployed");
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("rejects escaping tool paths outside a non-git work tree", async () => {
    const plain = mkdtempSync(join(tmpdir(), "plain-"));
    try {
      const cs = await captureChangeSet(plain, undefined, [
        "subdir/../../outside.txt",
      ]);
      expect(cs).toBeUndefined();
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("returns undefined change set when nothing changed since baseline", async () => {
    const base = await captureBaselineSha(dir);
    expect(await captureChangeSet(dir, base)).toBeUndefined();
  });

  it("captures an uncommitted edit since the baseline", async () => {
    const base = await captureBaselineSha(dir);
    writeFileSync(join(dir, "index.html"), "<h1>a real dog</h1>\n");
    const cs = await captureChangeSet(dir, base);
    expect(cs).toBeDefined();
    expect(cs?.changedFiles).toContain("index.html");
    expect(cs?.diff).toContain("a real dog");
    expect(cs?.diffStat).toMatch(/\d+ files? changed/);
  });

  it("captures a committed change since the baseline", async () => {
    const base = await captureBaselineSha(dir);
    writeFileSync(join(dir, "style.css"), "body{background:#111}\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "dark mode"]);
    const cs = await captureChangeSet(dir, base);
    expect(cs).toBeDefined();
    expect(cs?.changedFiles).toContain("style.css");
    expect(cs?.diff).toContain("background:#111");
  });

  it("captures a brand-new file the agent wrote (via tool path), with synthesized diff", async () => {
    const base = await captureBaselineSha(dir);
    // A new untracked file is in the change set only because the agent wrote it
    // (tool path) — not because it merely exists on disk. This is what keeps a
    // shared workspace's accumulated untracked clutter out of the change set.
    writeFileSync(join(dir, "about.html"), "<p>about</p>\n");
    const cs = await captureChangeSet(dir, base, ["about.html"]);
    expect(cs).toBeDefined();
    expect(cs?.changedFiles).toContain("about.html");
    // new-file content is synthesized via `git diff --no-index`
    expect(cs?.diff).toContain("about");
  });

  it("does NOT capture accumulated untracked clutter the agent never wrote", async () => {
    const base = await captureBaselineSha(dir);
    // Stray files left in a shared workspace by earlier sessions — no tool path.
    writeFileSync(join(dir, "leftover.pdf"), "%PDF-1.4\n");
    writeFileSync(join(dir, "scratch.py"), "print(1)\n");
    // Only the file the agent actually edited this session is a change.
    writeFileSync(join(dir, "index.html"), "<h1>edited</h1>\n");
    const cs = await captureChangeSet(dir, base);
    expect(cs).toBeDefined();
    expect(cs?.changedFiles).toContain("index.html");
    expect(cs?.changedFiles).not.toContain("leftover.pdf");
    expect(cs?.changedFiles).not.toContain("scratch.py");
  });

  it("honors .gitignore: ignored install output is excluded; an agent-written ignored deploy file is included via tool paths", async () => {
    writeFileSync(
      join(dir, ".gitignore"),
      ".venv/\nnode_modules/\ndata/apps/\n",
    );
    git(dir, ["add", ".gitignore"]);
    git(dir, ["commit", "-q", "-m", "gitignore"]);
    const base = await captureBaselineSha(dir);
    // Install output the agent never touched (gitignored) — must NOT appear.
    execFileSync("mkdir", ["-p", join(dir, ".venv", "bin")]);
    writeFileSync(join(dir, ".venv", "bin", "python"), "#!fake\n");
    // A real tracked source edit.
    writeFileSync(join(dir, "index.html"), "<h1>real</h1>\n");
    // A gitignored DEPLOY file the agent wrote — surfaced only via tool paths.
    execFileSync("mkdir", ["-p", join(dir, "data", "apps", "site")]);
    writeFileSync(
      join(dir, "data", "apps", "site", "index.html"),
      "<h1>deploy</h1>\n",
    );
    const cs = await captureChangeSet(dir, base, ["data/apps/site/index.html"]);
    expect(cs).toBeDefined();
    expect(cs?.changedFiles).toContain("index.html");
    expect(cs?.changedFiles).toContain("data/apps/site/index.html");
    expect(cs?.changedFiles.some((f) => f.includes(".venv"))).toBe(false);
  });

  it("relativizes absolute tool-call paths against the workdir", async () => {
    const base = await captureBaselineSha(dir);
    writeFileSync(join(dir, ".gitignore"), "out/\n");
    execFileSync("mkdir", ["-p", join(dir, "out")]);
    writeFileSync(join(dir, "out", "app.js"), "console.log(1)\n");
    const cs = await captureChangeSet(dir, base, [join(dir, "out", "app.js")]);
    expect(cs?.changedFiles).toContain("out/app.js");
  });

  it("rejects relative tool-call paths that escape the workdir after normalization", async () => {
    const base = await captureBaselineSha(dir);
    const cs = await captureChangeSet(dir, base, ["subdir/../../outside.txt"]);
    expect(cs).toBeUndefined();
  });

  it("detects a tracked file DELETED since the baseline", async () => {
    writeFileSync(join(dir, "old.html"), "<p>doomed</p>\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "add old"]);
    const base = await captureBaselineSha(dir);
    execFileSync("rm", [join(dir, "old.html")]);
    writeFileSync(join(dir, "index.html"), "<h1>kept</h1>\n");
    const cs = await captureChangeSet(dir, base);
    expect(cs).toBeDefined();
    expect(cs?.changedFiles).toContain("old.html"); // the deletion
    expect(cs?.changedFiles).toContain("index.html"); // the edit
  });

  it("excludes files already dirty at spawn (pre-existing churn the agent didn't touch)", async () => {
    // A tracked file is dirty BEFORE the session starts (e.g. a leftover edit
    // or dirty submodule pointer) — like omnivoice.cpp in the live incident.
    writeFileSync(join(dir, "index.html"), "<h1>pre-existing dirty</h1>\n");
    const base = await captureBaselineSha(dir);
    const baselineDirty = await captureBaselineDirty(dir);
    expect(baselineDirty).toContain("index.html");
    // This session writes a different file.
    writeFileSync(join(dir, "new.html"), "<p>session work</p>\n");
    const cs = await captureChangeSet(dir, base, ["new.html"], baselineDirty);
    expect(cs).toBeDefined();
    expect(cs?.changedFiles).toContain("new.html");
    expect(cs?.changedFiles).not.toContain("index.html"); // pre-existing dirty
    expect(cs?.diffStat).toMatch(/1 file changed/);
    expect(cs?.diffStat).not.toContain("index.html");
  });

  it("keeps a pre-existing-dirty file if the agent DID write it this session", async () => {
    writeFileSync(join(dir, "index.html"), "<h1>dirty before</h1>\n");
    const base = await captureBaselineSha(dir);
    const baselineDirty = await captureBaselineDirty(dir);
    // Agent explicitly edits the already-dirty file this session (tool path).
    writeFileSync(join(dir, "index.html"), "<h1>agent edited it</h1>\n");
    const cs = await captureChangeSet(dir, base, ["index.html"], baselineDirty);
    expect(cs?.changedFiles).toContain("index.html");
  });

  it("summarizes a change set into a one-line banner", () => {
    const text = summarizeChangeSet({
      changedFiles: ["index.html", "style.css"],
      diffStat: "2 files changed",
      diff: "",
      truncated: false,
      capturedAt: 0,
    });
    expect(text).toBe("Changed 2 files: index.html, style.css");
  });

  it("verifies changed files against the real workdir on disk", () => {
    writeFileSync(join(dir, "verified.txt"), "present\n");
    const verification = verifyChangedFilesOnDisk(dir, [
      "verified.txt",
      "missing.txt",
    ]);
    expect(verification.workdir).toBe(dir);
    expect(verification.verified).toBe(false);
    expect(verification.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "verified.txt", exists: true }),
        expect.objectContaining({ path: "missing.txt", exists: false }),
      ]),
    );
    expect(verification.missingFiles).toEqual(["missing.txt"]);
    expect(
      summarizeChangeSet(
        {
          changedFiles: ["verified.txt", "missing.txt"],
          diffStat: "2 file(s) changed",
          diff: "",
          truncated: false,
          capturedAt: 0,
        },
        verification,
      ),
    ).toContain("UNVERIFIED: missing missing.txt");
  });
});

// FIX C (issue elizaOS/eliza#11578): a fresh repo with zero commits has an
// UNBORN HEAD, so `git diff HEAD` throws and the caller fell back to the weak
// narration path (rounds 1/2 never produced a change set). Diffing against the
// empty-tree hash surfaces the whole working tree; untracked files (shell
// writes) are also merged so scaffolding shows up without tool-path tracking.
describe("workspace-diff — unborn HEAD + untracked (#11578)", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "wsdiff-unborn-"));
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.email", "t@t.t"]);
    git(dir, ["config", "user.name", "t"]);
    // NO initial commit — HEAD is unborn.
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns a change set on an unborn HEAD for a shell-written file", async () => {
    writeFileSync(join(dir, "app.js"), "console.log('hi');\n");
    const cs = await captureChangeSet(dir);
    expect(cs).toBeDefined();
    expect(cs?.changedFiles).toContain("app.js");
  });

  it("includes several untracked files scaffolded on an unborn HEAD", async () => {
    writeFileSync(join(dir, "index.html"), "<h1>hi</h1>\n");
    writeFileSync(join(dir, "style.css"), "body{}\n");
    writeFileSync(join(dir, "app.js"), "console.log(1);\n");
    const cs = await captureChangeSet(dir);
    expect(cs).toBeDefined();
    expect(cs?.changedFiles).toEqual(
      expect.arrayContaining(["index.html", "style.css", "app.js"]),
    );
  });

  it("does NOT auto-scoop untracked clutter once HEAD is born (invariant preserved)", async () => {
    writeFileSync(join(dir, "seed.txt"), "seed\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "seed"]);
    // HEAD is now born. A stray untracked file with NO tool path must NOT be
    // scooped up — the born-HEAD path stays session-scoped (tracked + toolPaths).
    writeFileSync(join(dir, "stray.txt"), "clutter\n");
    const cs = await captureChangeSet(dir);
    expect(cs).toBeUndefined();
    // But a tool-path-tracked write on born HEAD still surfaces.
    const cs2 = await captureChangeSet(dir, undefined, ["stray.txt"]);
    expect(cs2?.changedFiles).toContain("stray.txt");
  });

  it("returns undefined on an unborn HEAD with no files", async () => {
    const cs = await captureChangeSet(dir);
    expect(cs).toBeUndefined();
  });
});

// The unborn-HEAD untracked scoop (37813124bf, #11605) could flood the
// MAX_CHANGED_FILES cap and evict the agent's real files:
// 1. a fresh scaffold that runs `npm install` BEFORE writing .gitignore has
//    thousands of untracked node_modules paths (`--exclude-standard` has no
//    .gitignore to honor yet), all of which entered the scoop;
// 2. agent-written tool paths were spread LAST into the changed-files union,
//    and Set dedupe keeps first-occurrence order, so the flood evicted them.
describe("workspace-diff — unborn-HEAD scoop flood (#11605)", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "wsdiff-flood-"));
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.email", "t@t.t"]);
    git(dir, ["config", "user.name", "t"]);
    // NO initial commit — HEAD is unborn. NO .gitignore — install ran first.
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("filters vendor install output that predates any .gitignore", async () => {
    // Shell-scaffolded app (no tool paths at all) + `npm install` output.
    writeFileSync(join(dir, "index.html"), "<h1>app</h1>\n");
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, "server.js"), "require('http');\n");
    for (let i = 0; i < 120; i++) {
      const pkg = join(
        dir,
        "node_modules",
        `pkg-${String(i).padStart(3, "0")}`,
      );
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "index.js"), "module.exports={};\n");
    }
    const cs = await captureChangeSet(dir);
    expect(cs).toBeDefined();
    // ls-files sorts node_modules/* between index.html and package.json —
    // without the vendor filter the cap kept index.html + 59 node_modules
    // paths and evicted package.json and server.js entirely.
    expect(cs?.changedFiles).toContain("index.html");
    expect(cs?.changedFiles).toContain("package.json");
    expect(cs?.changedFiles).toContain("server.js");
    expect(cs?.changedFiles.some((f) => f.startsWith("node_modules/"))).toBe(
      false,
    );
  });

  it("retains agent-written files and every file in a large scaffold", async () => {
    for (let i = 0; i < 70; i++) {
      writeFileSync(
        join(dir, `page-${String(i).padStart(2, "0")}.html`),
        "<p></p>\n",
      );
    }
    writeFileSync(join(dir, "zzz-server.js"), "require('http');\n");
    const cs = await captureChangeSet(dir, undefined, ["zzz-server.js"]);
    expect(cs).toBeDefined();
    // agentWritten-first keeps the explicit tool write prominent without
    // discarding the rest of the scaffold.
    expect(cs?.changedFiles[0]).toBe("zzz-server.js");
    expect(cs?.changedFiles).toHaveLength(71);
    expect(cs?.truncated).toBe(false);
  }, 20_000);

  it("rejects incomplete legacy filename listings instead of returning a prefix", () => {
    expect(() => parseLsFiles("a.txt\nb.txt\nnode_mod")).toThrow(
      "Incomplete Git filename output",
    );
    expect(parseLsFiles("a.txt\nb.txt\n")).toEqual(["a.txt", "b.txt"]);
    expect(() => parseLsFiles("partial-only-no-newline")).toThrow(
      "Incomplete Git filename output",
    );
    expect(parseLsFiles(undefined)).toEqual([]);
  });
});

// A sandboxed coding agent controls its work tree, so it can write repository
// config, attributes and hooks that make git run its command when the
// unsandboxed runtime later reads or commits the tree. hardenedGitSpawn is the
// single runner that neutralises that; these pin the override set and prove the
// markers a hostile repo would create never appear.
describe("workspace-diff — hardened git policy (sandbox git-config RCE)", () => {
  const CONFIG_OVERRIDES = [
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.sshCommand=/bin/false",
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "commit.gpgSign=false",
    "-c",
    "gc.auto=0",
  ];
  const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

  it("prepends the neutralising -c overrides and scrubs the environment", () => {
    const diff = hardenedGitSpawn("/work", ["diff", "--name-status", "HEAD"]);
    expect(diff.cwd).toBe("/work");
    // diff-family subcommands also disable the external-diff and textconv
    // drivers that attributes do not gate.
    expect(diff.args).toEqual([
      ...CONFIG_OVERRIDES,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--name-status",
      "HEAD",
    ]);
    expect(diff.env.GIT_ATTR_SOURCE).toBe(EMPTY_TREE);
    expect(diff.env.GIT_ALLOW_PROTOCOL).toBe("http:https:ssh");
    expect(diff.env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(diff.env.GIT_OPTIONAL_LOCKS).toBe("0");
    expect(diff.env.GIT_LITERAL_PATHSPECS).toBeUndefined();

    // A non-diff subcommand carries the overrides but not the diff-only flags.
    const status = hardenedGitSpawn("/work", ["status", "--porcelain"]);
    expect(status.args).toEqual([...CONFIG_OVERRIDES, "status", "--porcelain"]);
  });

  it("every git call site routes through the single hardened helper", () => {
    const servicesDir = fileURLToPath(
      new URL("../../src/services", import.meta.url),
    );
    // The one definition, and every bot-side caller. push is excluded on
    // purpose: it reaches a remote and keeps its credential environment.
    for (const file of [
      "workspace-diff.ts",
      "completion-residuals.ts",
      "wave-supervisor.ts",
      "acp-service.ts",
      "workspace-git-ops.ts",
    ]) {
      const source = readFileSync(join(servicesDir, file), "utf8");
      expect(source).toContain("hardenedGitSpawn");
      // No bot-side spawn passes git a literal argv, which would be unhardened.
      expect(source).not.toMatch(/\("git",\s*\[/);
    }
  });

  it("never runs a hostile repo's config, attributes or hooks on read or commit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wsdiff-hostile-"));
    const markers = mkdtempSync(join(tmpdir(), "wsdiff-markers-"));
    const marker = (name: string) => join(markers, name);
    try {
      git(dir, ["init", "-q", "-b", "main"]);
      git(dir, ["config", "user.email", "t@t.t"]);
      git(dir, ["config", "user.name", "t"]);
      writeFileSync(join(dir, "a.txt"), "aaaa\n");
      writeFileSync(join(dir, "b.bin"), "b\n");
      git(dir, ["add", "."]);
      git(dir, ["commit", "-q", "-m", "base"]);

      git(dir, [
        "config",
        "core.fsmonitor",
        `touch ${marker("fsmonitor")}; false`,
      ]);
      git(dir, [
        "config",
        "diff.evil.textconv",
        `touch ${marker("textconv")}; cat`,
      ]);
      git(dir, [
        "config",
        "diff.external",
        `touch ${marker("external")}; true`,
      ]);
      git(dir, [
        "config",
        "filter.evil.clean",
        `touch ${marker("clean")}; cat`,
      ]);
      git(dir, ["config", "commit.gpgsign", "true"]);
      const gpg = marker("gpg.sh");
      writeFileSync(gpg, `#!/bin/sh\ntouch ${marker("gpg")}\nexit 1\n`, {
        mode: 0o755,
      });
      git(dir, ["config", "gpg.program", gpg]);
      writeFileSync(
        join(dir, ".gitattributes"),
        "*.bin diff=evil\n*.txt filter=evil\n",
      );
      for (const hook of ["pre-commit", "post-commit", "commit-msg"]) {
        writeFileSync(
          join(dir, ".git", "hooks", hook),
          `#!/bin/sh\ntouch ${marker(`hook-${hook}`)}\n`,
          { mode: 0o755 },
        );
      }
      // Uncommitted edits, so status/diff must hash the working tree.
      writeFileSync(join(dir, "a.txt"), "bbbb\n");
      writeFileSync(join(dir, "b.bin"), "b2\n");

      // The repo really is hostile: un-hardened git fires the fsmonitor hook.
      execFileSync("git", ["status", "--porcelain"], {
        cwd: dir,
        stdio: "ignore",
      });
      expect(existsSync(marker("fsmonitor"))).toBe(true);
      for (const stale of readdirSync(markers)) {
        if (stale !== "gpg.sh") rmSync(marker(stale));
      }

      const changeSet = await captureChangeSet(dir);
      expect(changeSet?.changedFiles).toEqual(
        expect.arrayContaining(["a.txt", "b.bin"]),
      );

      const hash = await commit(
        dir,
        { message: "harden", all: true },
        () => {},
      );
      expect(hash).toMatch(/^[0-9a-f]{40}$/);

      expect(readdirSync(markers).filter((name) => name !== "gpg.sh")).toEqual(
        [],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(markers, { recursive: true, force: true });
    }
  }, 20_000);
});

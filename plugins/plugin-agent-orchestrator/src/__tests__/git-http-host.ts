/**
 * Smart-HTTP git host for real-git tests. The code under test runs git with
 * the hardened environment, whose protocol allowlist rejects the `file`
 * transport a local bare remote would use, so remotes are served over HTTP.
 * The host is a separate process (`__tests__/fixtures/git-http-host.mjs`)
 * because the code under test pushes with blocking execFileSync, which would
 * deadlock an in-process server sharing the test's event loop.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const GIT_HTTP_HOST = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "__tests__",
  "fixtures",
  "git-http-host.mjs",
);

const READY_TIMEOUT_MS = 15_000;

export interface GitHttpHost {
  /** Creates an empty bare repo that accepts pushes over HTTP. */
  createBareRepo(): { bare: string; remoteUrl: string };
  stop(): void;
}

export async function startGitHttpHost(): Promise<GitHttpHost> {
  const root = mkdtempSync(join(tmpdir(), "git-http-"));
  const child = spawn(process.execPath, [GIT_HTTP_HOST, root], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const baseUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("git http host never became ready")),
      READY_TIMEOUT_MS,
    );
    let buf = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const match = buf.match(/GIT_HTTP_HOST_READY (\S+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`git http host exited early (code ${code})`));
    });
  });
  let repoCounter = 0;
  return {
    createBareRepo() {
      const name = `origin-${++repoCounter}.git`;
      const bare = join(root, name);
      execFileSync("git", ["init", "--bare", "-q", "-b", "main", bare]);
      execFileSync("git", ["-C", bare, "config", "http.receivepack", "true"]);
      return { bare, remoteUrl: `${baseUrl}/${name}` };
    },
    stop() {
      child.kill("SIGTERM");
      rmSync(root, { recursive: true, force: true });
    },
  };
}

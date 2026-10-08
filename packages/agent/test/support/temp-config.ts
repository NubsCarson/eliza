/** Points the config loader at a config file in a fresh temporary state directory. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";

const directories: string[] = [];

/** Returns the config file path; the file does not exist until a test or a save writes it. */
export function tempConfigFile(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-config-"));
  directories.push(directory);
  const file = path.join(directory, "config.json");
  vi.stubEnv("ELIZA_STATE_DIR", directory);
  vi.stubEnv("ELIZA_CONFIG_PATH", file);
  return file;
}

/** Restores the environment and removes every directory `tempConfigFile` made. */
export function cleanupTempConfigs(): void {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
}

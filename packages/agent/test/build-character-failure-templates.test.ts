/**
 * Proves `agents.list[0].templates` in eliza.json reaches the runtime
 * character's failure replies. The entry overrides the style preset per key,
 * keys outside `CharacterFailureTemplates` are dropped, blank values fall
 * through to the preset, and preset replies the entry does not set survive.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveStylePresetById } from "@elizaos/host/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { loadElizaConfig } from "../src/config/config.ts";
import { ElizaSchema } from "../src/config/zod-schema.ts";
import { buildCharacterFromConfig } from "../src/runtime/build-character-config.ts";

const ENTRY_CREDITS_REPLY =
  "cant answer rn, my model account is out of credits. owner has to top it up";
const ENTRY_REPLY_UNAVAILABLE =
  "couldnt put a reply together for that one. check what already went through";

const directories: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

function writeConfigFile(config: object): void {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "failure-templates-"),
  );
  directories.push(directory);
  const file = path.join(directory, "eliza.json");
  fs.writeFileSync(file, JSON.stringify(config));
  vi.stubEnv("ELIZA_STATE_DIR", directory);
  vi.stubEnv("ELIZA_CONFIG_PATH", file);
  vi.stubEnv("ELIZA_CONFIG_PERSIST_PATH", file);
}

it("overlays agent-entry failure replies from eliza.json on the preset's", () => {
  const presetTemplates = resolveStylePresetById("eliza", "en")?.templates;
  expect(presetTemplates?.rateLimitedReply).toBeTruthy();
  expect(presetTemplates?.authFailedReply).toBeTruthy();
  writeConfigFile({
    ui: { presetId: "eliza" },
    agents: {
      list: [
        {
          id: "main",
          name: "remilio",
          templates: {
            insufficientCreditsReply: ENTRY_CREDITS_REPLY,
            replyUnavailableFailureReply: ENTRY_REPLY_UNAVAILABLE,
            rateLimitedReply: "",
            authFailedReply: "   ",
            messageHandlerTemplate: "{{name}} handles every message",
          },
        },
      ],
    },
  });

  const character = buildCharacterFromConfig(loadElizaConfig());

  expect(character.templates).toEqual({
    ...presetTemplates,
    insufficientCreditsReply: ENTRY_CREDITS_REPLY,
    replyUnavailableFailureReply: ENTRY_REPLY_UNAVAILABLE,
  });
});

it("accepts failure replies on an agent entry and rejects other template keys", () => {
  const entry = (templates: Record<string, string>) => ({
    agents: { list: [{ id: "main", templates }] },
  });

  expect(
    ElizaSchema.safeParse(
      entry({
        insufficientCreditsReply: ENTRY_CREDITS_REPLY,
        replyUnavailableFailureReply: ENTRY_REPLY_UNAVAILABLE,
      }),
    ).success,
  ).toBe(true);
  expect(
    ElizaSchema.safeParse(entry({ messageHandlerTemplate: "{{name}}" }))
      .success,
  ).toBe(false);
});

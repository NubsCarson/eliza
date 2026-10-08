/**
 * Proves `agents.list[0].templates` in eliza.json reaches the runtime
 * character's failure replies. The entry overrides the style preset per key,
 * keys outside `CharacterFailureTemplates` are dropped, blank values fall
 * through to the preset, and preset replies the entry does not set survive.
 */
import fs from "node:fs";
import { resolveStylePresetById } from "@elizaos/host/protocol";
import { afterEach, expect, it } from "vitest";
import { loadElizaConfig } from "../src/config/config.ts";
import { buildCharacterFromConfig } from "../src/runtime/build-character-config.ts";
import { cleanupTempConfigs, tempConfigFile } from "./support/temp-config.ts";

const ENTRY_CREDITS_REPLY = "Out of credits; the owner must top up.";
const ENTRY_REPLY_UNAVAILABLE = "No reply could be composed for that message.";

afterEach(cleanupTempConfigs);

it("overlays agent-entry failure replies from eliza.json on the preset's", () => {
  const presetTemplates = resolveStylePresetById("eliza", "en")?.templates;
  expect(presetTemplates?.rateLimitedReply).toBeTruthy();
  expect(presetTemplates?.authFailedReply).toBeTruthy();
  fs.writeFileSync(
    tempConfigFile(),
    JSON.stringify({
      ui: { presetId: "eliza" },
      agents: {
        list: [
          {
            id: "main",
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
    }),
  );

  const character = buildCharacterFromConfig(loadElizaConfig());

  expect(character.templates).toEqual({
    ...presetTemplates,
    insufficientCreditsReply: ENTRY_CREDITS_REPLY,
    replyUnavailableFailureReply: ENTRY_REPLY_UNAVAILABLE,
  });
});

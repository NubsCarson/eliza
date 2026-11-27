import {
  ContentType,
  type IAgentRuntime,
  ModelType,
} from "@elizaos/core";
import type { Attachment as DiscordAttachment } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { AttachmentManager } from "../attachments.ts";

describe("AttachmentManager 503 fallback vision provider", () => {
  it("retries configured fallback vision provider when primary IMAGE_DESCRIPTION fails with 503", async () => {
    const useModel = vi.fn(
      async (_type: string, _input: unknown, provider?: string) => {
        if (!provider) {
          throw Object.assign(new Error("ElizaOS Cloud API error: 503"), {
            status: 503,
          });
        }
        if (provider === "anthropic") {
          return {
            title: "Dashboard Screenshot",
            description: "Shows the bottom settings panel.",
          };
        }
        throw new Error(`unexpected provider ${provider}`);
      },
    );
    const runtime = {
      agentId: "00000000-0000-0000-0000-0000000000a9",
      getSetting: (key: string) =>
        key === "DISCORD_IMAGE_DESCRIPTION_FALLBACK_PROVIDER"
          ? "anthropic"
          : null,
      getModel: (type: string) =>
        type === ModelType.IMAGE_DESCRIPTION ? () => ({}) : undefined,
      getService: () => null,
      useModel,
      logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as IAgentRuntime;

    const attachment = {
      id: "img-503",
      name: "screen.png",
      contentType: "image/png",
      url: "https://cdn.discordapp.com/attachments/1/2/screen.png",
    } as unknown as DiscordAttachment;

    const media = await new AttachmentManager(runtime).processAttachment(
      attachment,
    );
    expect(media).toMatchObject({
      title: "Dashboard Screenshot",
      contentType: ContentType.IMAGE,
      description: "Shows the bottom settings panel.",
    });
    expect(useModel).toHaveBeenCalledTimes(2);
    expect(useModel).toHaveBeenNthCalledWith(
      2,
      ModelType.IMAGE_DESCRIPTION,
      attachment.url,
      "anthropic",
    );
  });
});

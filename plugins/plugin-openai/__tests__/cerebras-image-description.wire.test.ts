import { createServer } from "node:http";
import { AgentRuntime, type IAgentRuntime, ModelType } from "@elizaos/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerMediaModels } from "../index";
import { handleImageDescription, resolveImageUrlForRequest } from "../models/image";
import {
  getImageDescriptionModel,
  isCerebrasMultimodalModel,
  supportsCerebrasImageDescription,
} from "../utils/config";

afterEach(() => {
  vi.unstubAllEnvs();
});

function makeSettingsRuntime(settings: Record<string, string | undefined>) {
  const registered: Array<{ modelType: string; provider: string; priority: number }> = [];
  const runtime = {
    getSetting: (key: string) => settings[key],
    registerModel: (
      modelType: string,
      _handler: unknown,
      provider: string,
      priority = 0,
    ) => {
      registered.push({ modelType, provider, priority });
    },
    emitEvent: async () => {},
  };
  return { runtime: runtime as unknown as IAgentRuntime, registered };
}

describe("Cerebras multimodal IMAGE_DESCRIPTION support", () => {
  it("recognizes qwen-3.8-27b as multimodal and registers IMAGE_DESCRIPTION in Cerebras mode while skipping audio/image-gen", () => {
    expect(isCerebrasMultimodalModel("qwen-3.8-27b")).toBe(true);
    expect(isCerebrasMultimodalModel("cerebras/qwen-3.8-27b")).toBe(true);
    expect(isCerebrasMultimodalModel("cerebras:qwen-3.8-27b")).toBe(true);
    expect(isCerebrasMultimodalModel("gpt-oss-120b")).toBe(false);
    expect(isCerebrasMultimodalModel("llama-3.3-70b")).toBe(false);

    const { runtime, registered } = makeSettingsRuntime({
      ELIZA_PROVIDER: "cerebras",
      OPENAI_BASE_URL: "https://api.cerebras.ai/v1",
      CEREBRAS_MODEL: "qwen-3.8-27b",
    });
    expect(getImageDescriptionModel(runtime)).toBe("qwen-3.8-27b");
    expect(supportsCerebrasImageDescription(runtime)).toBe(true);

    registerMediaModels(runtime);
    const types = registered.map((r) => r.modelType);
    expect(types).toEqual([ModelType.IMAGE_DESCRIPTION]);
  });

  it("still skips IMAGE_DESCRIPTION in Cerebras mode when only a text-only model is configured", () => {
    const { runtime, registered } = makeSettingsRuntime({
      ELIZA_PROVIDER: "cerebras",
      OPENAI_BASE_URL: "https://api.cerebras.ai/v1",
      CEREBRAS_MODEL: "gpt-oss-120b",
      CEREBRAS_LARGE_MODEL: "gpt-oss-120b",
      CEREBRAS_SMALL_MODEL: "gpt-oss-120b",
    });
    expect(supportsCerebrasImageDescription(runtime)).toBe(false);
    registerMediaModels(runtime);
    expect(registered).toEqual([]);
  });

  it("inlines remote HTTP image URLs to base64 data URIs when targeting Cerebras and parses Title/Description", async () => {
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
      "base64",
    );
    const seenPayloads: Array<{ model?: string; imageUrl?: string }> = [];

    const server = createServer(async (req, res) => {
      if (req.url === "/attachments/red-square.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(pngBytes);
        return;
      }
      let body = "";
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body) as {
        model?: string;
        messages?: Array<{ content?: Array<{ type?: string; image_url?: { url?: string } }> }>;
      };
      const imagePart = parsed.messages?.[0]?.content?.find((p) => p.type === "image_url");
      seenPayloads.push({
        model: parsed.model,
        imageUrl: imagePart?.image_url?.url,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: { content: "Title: Red Square\nDescription: A solid bright red square." },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135 },
        }),
      );
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");

    try {
      const remoteUrl = `http://127.0.0.1:${addr.port}/attachments/red-square.png`;
      // Default SSRF policy must block loopback and cloud metadata URLs
      await expect(
        resolveImageUrlForRequest(
          "http://169.254.169.254/latest/meta-data",
          "https://api.cerebras.ai/v1",
          AbortSignal.timeout(5000),
        ),
      ).rejects.toThrow(/private|blocked|internal/i);
      await expect(
        resolveImageUrlForRequest(
          remoteUrl,
          "https://api.cerebras.ai/v1",
          AbortSignal.timeout(5000),
        ),
      ).rejects.toThrow(/private|blocked|internal/i);

      const dataUri = await resolveImageUrlForRequest(
        remoteUrl,
        "https://api.cerebras.ai/v1",
        AbortSignal.timeout(5000),
        true,
        { policy: { allowPrivateNetwork: true } },
      );
      expect(dataUri).toBe(`data:image/png;base64,${pngBytes.toString("base64")}`);

      // Verify handleImageDescription sends the resolved data URI cleanly
      const { runtime } = makeSettingsRuntime({
        ELIZA_PROVIDER: "cerebras",
        OPENAI_BASE_URL: `http://127.0.0.1:${addr.port}/v1`,
        OPENAI_IMAGE_DESCRIPTION_MODEL: "qwen-3.8-27b",
        CEREBRAS_API_KEY: "test-cerebras-key",
      });
      const result = await handleImageDescription(runtime, {
        imageUrl: dataUri,
        prompt: "What color is this image?",
      });
      expect(result).toEqual({
        title: "Red Square",
        description: "A solid bright red square.",
      });
      expect(seenPayloads).toEqual([{ model: "qwen-3.8-27b", imageUrl: dataUri }]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("fails over automatically in ModelDispatch from priority-50 elizaOSCloud 503 to priority-0 openai Cerebras vision", async () => {
    const runtime = new AgentRuntime({
      adapter: { createLogs: async () => true } as never,
      character: { name: "VisionFailoverBot" },
    });

    const cloudHandler = vi.fn(async () => {
      throw Object.assign(new Error("ElizaOS Cloud API error: 503"), { status: 503 });
    });
    const openaiHandler = vi.fn(async () => ({
      title: "Red Square",
      description: "A bright red 64x64 square.",
    }));

    runtime.registerModel(ModelType.IMAGE_DESCRIPTION, cloudHandler, "elizaOSCloud", 50);
    runtime.registerModel(ModelType.IMAGE_DESCRIPTION, openaiHandler, "openai", 0);

    const out = await runtime.useModel(
      ModelType.IMAGE_DESCRIPTION,
      "https://cdn.discordapp.com/attachments/1/2/red-square.png",
    );
    expect(out).toEqual({
      title: "Red Square",
      description: "A bright red 64x64 square.",
    });
    expect(cloudHandler).toHaveBeenCalledTimes(1);
    expect(openaiHandler).toHaveBeenCalledTimes(1);
  });
});

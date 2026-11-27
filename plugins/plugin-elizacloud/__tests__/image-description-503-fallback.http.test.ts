import { createServer } from "node:http";
import type { IAgentRuntime } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { handleImageDescription } from "../src/models/image";

describe("Eliza Cloud IMAGE_DESCRIPTION 503 fallback", () => {
  it("falls back to secondary vision model when primary returns 503 service_unavailable", async () => {
    const requestedModels: string[] = [];
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      const parsed = JSON.parse(body) as { model?: string };
      requestedModels.push(parsed.model ?? "");
      response.setHeader("Content-Type", "application/json");
      if (parsed.model === "gpt-5.4-mini") {
        response.writeHead(503);
        response.end(
          JSON.stringify({
            error: { type: "service_unavailable", retryAfter: 0.001 },
          }),
        );
        return;
      }
      response.writeHead(200);
      response.end(
        JSON.stringify({
          choices: [
            {
              message: { content: "Title: Screenshot\nDescription: Terminal showing deploy logs." },
              finish_reason: "stop",
            },
          ],
        }),
      );
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected local HTTP listener");
    }

    const settings: Record<string, string> = {
      ELIZAOS_CLOUD_API_KEY: "eliza_test_key",
      ELIZAOS_CLOUD_BASE_URL: `http://127.0.0.1:${address.port}/api/v1`,
      ELIZAOS_CLOUD_IMAGE_DESCRIPTION_MODEL: "gpt-5.4-mini",
      ELIZAOS_CLOUD_IMAGE_DESCRIPTION_FALLBACK_MODELS: "openai/gpt-5.4-mini,openai/gpt-4o-mini",
    };
    const runtime = {
      getSetting: (key: string) => settings[key],
      emitEvent: async () => {},
    } as unknown as IAgentRuntime;

    try {
      const result = await handleImageDescription(runtime, {
        imageUrl: "data:image/png;base64,AA==",
        prompt: "Describe this screenshot",
      });
      expect(result.description).toContain("Terminal showing deploy logs");
      expect(requestedModels).toEqual([
        "gpt-5.4-mini",
        "gpt-5.4-mini",
        "gpt-5.4-mini",
        "openai/gpt-5.4-mini",
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("does not fall back to other models on 402 credits exhausted", async () => {
    const requestedModels: string[] = [];
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      const parsed = JSON.parse(body) as { model?: string };
      requestedModels.push(parsed.model ?? "");
      response.writeHead(402, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "No credits" } }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected local HTTP listener");
    }

    const settings: Record<string, string> = {
      ELIZAOS_CLOUD_API_KEY: "eliza_test_key",
      ELIZAOS_CLOUD_BASE_URL: `http://127.0.0.1:${address.port}/api/v1`,
      ELIZAOS_CLOUD_IMAGE_DESCRIPTION_MODEL: "gpt-5.4-mini",
      ELIZAOS_CLOUD_IMAGE_DESCRIPTION_FALLBACK_MODELS: "openai/gpt-4o-mini",
    };
    const runtime = {
      getSetting: (key: string) => settings[key],
      emitEvent: async () => {},
    } as unknown as IAgentRuntime;

    try {
      await expect(
        handleImageDescription(runtime, {
          imageUrl: "data:image/png;base64,AA==",
          prompt: "Describe this screenshot",
        }),
      ).rejects.toThrow(/credits exhausted/i);
      expect(requestedModels).toEqual(["gpt-5.4-mini"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

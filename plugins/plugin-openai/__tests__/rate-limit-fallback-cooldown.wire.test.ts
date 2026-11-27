import { createServer, type Server } from "node:http";
import type { IAgentRuntime } from "@elizaos/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleTextSmall, RATE_LIMIT_MAX_HOLD_MS } from "../models/text";

let server: Server;
let baseUrl: string;
const requestedModels: string[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const parsed = JSON.parse(body) as { model?: string };
      const model = parsed.model ?? "";
      requestedModels.push(model);
      if (model === "qwen-3.8-27b") {
        response.writeHead(429, {
          "content-type": "application/json",
          "retry-after": "60",
        });
        response.end(
          JSON.stringify({
            error: { message: "Tokens per minute limit exceeded" },
          }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: "chatcmpl-fallback",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: `ok from ${model}` },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture failed to bind");
  baseUrl = `http://127.0.0.1:${address.port}/v1`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
});

beforeEach(() => {
  requestedModels.length = 0;
  vi.stubEnv("ELIZA_PROVIDER", "cerebras");
  vi.stubEnv("OPENAI_BASE_URL", baseUrl);
  vi.stubEnv("OPENAI_API_KEY", "loopback-only-key");
  vi.stubEnv("OPENAI_SMALL_MODEL", "qwen-3.8-27b");
  vi.stubEnv("OPENAI_FALLBACK_MODEL", "gpt-oss-120b");
  vi.stubEnv("CEREBRAS_API_KEY", undefined);
  vi.stubEnv("ELIZA_TRAJECTORY_STRICT", undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function runtime(): IAgentRuntime {
  return {
    getSetting: (key: string) => process.env[key],
    character: { name: "Remilio", system: "Reply tersely." },
    emitEvent: async () => {},
    getService: () => null,
    getServicesByType: () => [],
  } as unknown as IAgentRuntime;
}

describe("Cerebras 429 cooldown with OPENAI_FALLBACK_MODEL", () => {
  it("honors Retry-After on the rate-limited primary and stays on OPENAI_FALLBACK_MODEL instead of hammering every 4s", async () => {
    const agent = runtime();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);

    // First call hits primary -> 429 Retry-After: 60 -> immediately falls over to fallback.
    const first = await handleTextSmall(agent, {
      prompt: "first",
      stream: false,
    });
    expect(first).toBe("ok from gpt-oss-120b");
    expect(requestedModels).toEqual(["qwen-3.8-27b", "gpt-oss-120b"]);

    // 10s later (> RATE_LIMIT_MAX_HOLD_MS = 4s, < Retry-After = 60s): still routes cleanly to fallback without hammering primary.
    clock.mockReturnValue(now + RATE_LIMIT_MAX_HOLD_MS + 6_000);
    const second = await handleTextSmall(agent, {
      prompt: "second",
      stream: false,
    });
    expect(second).toBe("ok from gpt-oss-120b");
    expect(requestedModels).toEqual([
      "qwen-3.8-27b",
      "gpt-oss-120b",
      "gpt-oss-120b",
    ]);

    // After the 60s Retry-After expires, primary is tried again.
    clock.mockReturnValue(now + 60_001);
    const third = await handleTextSmall(agent, {
      prompt: "third",
      stream: false,
    });
    expect(third).toBe("ok from gpt-oss-120b");
    expect(requestedModels).toEqual([
      "qwen-3.8-27b",
      "gpt-oss-120b",
      "gpt-oss-120b",
      "qwen-3.8-27b",
      "gpt-oss-120b",
    ]);
  });
});

/**
 * Prepared-request token counting at the HTTP boundary. The admission guard
 * counts the whole serialized request synchronously, at admission and again
 * before each attempt. A model js-tiktoken does not know (Qwen on Cerebras)
 * has no exact tokenizer, so the guard must not run a fallback BPE encoding
 * over the body: on the live 1,065,026-char cat-dice prompt that estimate
 * blocked the event loop for seconds per call. Loopback fixture; no live model.
 */
import { createServer, type Server } from "node:http";
import type { IAgentRuntime } from "@elizaos/core";
import cl100k from "gpt-tokenizer/encoding/cl100k_base";
import o200k from "gpt-tokenizer/encoding/o200k_base";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleTextSmall } from "../models/text";

let server: Server;
let baseUrl: string;
let requestedModels: string[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const model = String((JSON.parse(body) as { model?: string }).model ?? "");
      requestedModels.push(model);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: "chatcmpl-token-count",
          object: "chat.completion",
          created: 1,
          model,
          choices: [
            { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        })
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
    server.close((error) => (error ? reject(error) : resolve()))
  );
});

beforeEach(() => {
  requestedModels = [];
  vi.stubEnv("ELIZA_PROVIDER", "cerebras");
  vi.stubEnv("OPENAI_BASE_URL", baseUrl);
  vi.stubEnv("OPENAI_API_KEY", "loopback-only-key");
  vi.stubEnv("CEREBRAS_API_KEY", undefined);
  vi.stubEnv("ELIZA_MOCK_OPENAI_BASE", undefined);
  vi.stubEnv("ELIZA_TRAJECTORY_STRICT", undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function runtime(): IAgentRuntime {
  return {
    getSetting: () => undefined,
    character: { name: "Ada", system: "Reply to the user." },
    emitEvent: async () => {},
    getService: () => null,
    getServicesByType: () => [],
  } as unknown as IAgentRuntime;
}

describe("prepared-request token count", () => {
  it("runs no fallback BPE encoding for a model without an exact tokenizer", async () => {
    const cl100kEncode = vi.spyOn(cl100k, "encode");
    const o200kEncode = vi.spyOn(o200k, "encode");
    const result = await handleTextSmall(runtime(), {
      prompt: `screenshot ${"iVBORw0KGgo".repeat(2_000)}`,
      model: "qwen-3.8-27b",
      stream: false,
    });
    expect(result).toBe("ok");
    expect(requestedModels).toEqual(["qwen-3.8-27b"]);
    expect(cl100kEncode).not.toHaveBeenCalled();
    expect(o200kEncode).not.toHaveBeenCalled();
  });

  it("keeps counting with the model's own encoding when it is known", async () => {
    const o200kEncode = vi.spyOn(o200k, "encode");
    const result = await handleTextSmall(runtime(), {
      prompt: "count me exactly",
      model: "gpt-4o",
      stream: false,
    });
    expect(result).toBe("ok");
    expect(requestedModels).toEqual(["gpt-4o"]);
    expect(o200kEncode).toHaveBeenCalled();
  });
});

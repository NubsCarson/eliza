import { describe, expect, it, vi } from "vitest";
import { AgentRuntime, ModelType } from "../src/index.ts";

describe("ModelDispatch identical model deduplication", () => {
  it("deduplicates TEXT_SMALL / TEXT_MEDIUM / TEXT_LARGE when all map to the same provider and concrete model", async () => {
    const runtime = new AgentRuntime({
      adapter: { createLogs: async () => true } as never,
      character: {
        name: "DedupeBot",
        settings: {
          OPENAI_SMALL_MODEL: "qwen-3.8-27b",
          OPENAI_MEDIUM_MODEL: "qwen-3.8-27b",
          OPENAI_LARGE_MODEL: "qwen-3.8-27b",
        },
      },
    });

    const small = vi.fn(async () => {
      throw Object.assign(new Error("429 TPM limit"), { statusCode: 429 });
    });
    const medium = vi.fn(async () => "medium");
    const large = vi.fn(async () => "large");

    runtime.registerModel(ModelType.TEXT_SMALL, small, "openai", 10);
    runtime.registerModel(ModelType.TEXT_MEDIUM, medium, "openai", 10);
    runtime.registerModel(ModelType.TEXT_LARGE, large, "openai", 10);

    await expect(
      runtime.useModel(ModelType.TEXT_SMALL, { prompt: "hi" }),
    ).rejects.toThrow("429 TPM limit");

    expect(small).toHaveBeenCalledTimes(1);
    expect(medium).not.toHaveBeenCalled();
    expect(large).not.toHaveBeenCalled();
  });

  it("still fails over when a fallback tier maps to a distinct model or distinct provider", async () => {
    const runtime = new AgentRuntime({
      adapter: { createLogs: async () => true } as never,
      character: {
        name: "FailoverBot",
        settings: {
          OPENAI_SMALL_MODEL: "qwen-3.8-27b",
          OPENAI_LARGE_MODEL: "gpt-oss-120b",
        },
      },
    });

    const small = vi.fn(async () => {
      throw Object.assign(new Error("429 TPM limit"), { statusCode: 429 });
    });
    const large = vi.fn(async () => "recovered from large");

    runtime.registerModel(ModelType.TEXT_SMALL, small, "openai", 10);
    runtime.registerModel(ModelType.TEXT_LARGE, large, "openai", 10);

    const out = await runtime.useModel(ModelType.TEXT_SMALL, { prompt: "hi" });
    expect(out).toBe("recovered from large");
    expect(small).toHaveBeenCalledTimes(1);
    expect(large).toHaveBeenCalledTimes(1);
  });
});

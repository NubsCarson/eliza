/**
 * OPENAI_CONTEXT_WINDOW_TOKENS declares the served model's input window on
 * every text registration, and the runtime budgets dispatched requests with it.
 */
import type { Character } from "@elizaos/core";
import { ModelType } from "@elizaos/core";
import { createSQLiteTestRuntime } from "@elizaos/testing/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openaiPlugin } from "../index";

const TEXT_SLOTS = [
  ModelType.TEXT_NANO,
  ModelType.TEXT_SMALL,
  ModelType.TEXT_MEDIUM,
  ModelType.TEXT_LARGE,
  ModelType.TEXT_MEGA,
  ModelType.RESPONSE_HANDLER,
  ModelType.ACTION_PLANNER,
] as string[];

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("OpenAI text model context window", () => {
  it("declares the configured window on every text registration", () => {
    vi.stubEnv("OPENAI_CONTEXT_WINDOW_TOKENS", "131072");
    for (const slot of TEXT_SLOTS) {
      expect(openaiPlugin.modelMetadata?.[slot]?.contextWindowTokens, slot).toBe(131072);
    }
    expect(
      openaiPlugin.modelMetadata?.[ModelType.TEXT_EMBEDDING]?.contextWindowTokens
    ).toBeUndefined();
  });

  it("declares no window when the setting is unset or not a positive integer", () => {
    for (const value of ["", "0", "-5", "128k", "1.5"]) {
      vi.stubEnv("OPENAI_CONTEXT_WINDOW_TOKENS", value);
      expect(
        openaiPlugin.modelMetadata?.[ModelType.TEXT_SMALL]?.contextWindowTokens,
        value
      ).toBeUndefined();
    }
  });

  it("budgets a dispatched request against the declared window", async () => {
    // Live: a 297K-token planner request reached the 131,072-token Cerebras
    // model while the runtime budgeted it at its 128K default.
    vi.stubEnv("OPENAI_CONTEXT_WINDOW_TOKENS", "131072");
    const runtime = createSQLiteTestRuntime({
      character: { name: "Ada", bio: "test runtime", settings: {} } as Character,
      logLevel: "fatal",
    });
    const budgets: unknown[] = [];
    runtime.registerModel(
      ModelType.TEXT_SMALL,
      async (_runtime, params) => {
        const eliza = (params.providerOptions as { eliza?: { modelInputBudget?: unknown } })?.eliza;
        budgets.push(eliza?.modelInputBudget);
        return "ok";
      },
      "openai",
      100,
      openaiPlugin.modelMetadata?.[ModelType.TEXT_SMALL]
    );

    await runtime.useModel(ModelType.TEXT_SMALL, { prompt: "hello" });

    expect(budgets).toHaveLength(1);
    expect(budgets[0]).toMatchObject({ contextWindowTokens: 131072 });
  });
});

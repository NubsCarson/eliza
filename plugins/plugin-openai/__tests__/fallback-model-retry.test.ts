/**
 * OPENAI_FALLBACK_MODEL answers the call whose 429 starts the primary's hold
 * (one same-call retry) and every later call during the hold. Each call the
 * fallback serves leaves one warn-level record, the level the dev supervisor
 * keeps in bot.log. Stubbed fetch through the real AI SDK client; no network.
 */
import {
  type GenerateTextParams,
  type IAgentRuntime,
  logger,
  runWithTrajectoryContext,
} from "@elizaos/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleTextSmall } from "../models/text";
import type { TextStreamResult } from "../types";

const PRIMARY = "qwen-3.8-27b";
const FALLBACK = "gpt-oss-120b";
const SERVED =
  "[OpenAI] configured fallback model served this call while the primary model is rate limited";
const TOOL_ARGUMENTS = JSON.stringify({ operation: "show", viewId: "chat" });

let requestedModels: string[];
let rateLimited: Set<string>;
let primaryFailure: { status: number; error: Record<string, unknown> };
let records: Record<string, unknown>[];

function frame(model: string, delta: Record<string, unknown>, finishReason: string | null) {
  return `data: ${JSON.stringify({ id: "stream", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
}

function answer(model: string, body: Record<string, unknown>): Response {
  const tool = body.tools !== undefined;
  const toolCall = {
    id: "tool-home",
    type: "function",
    function: { name: "VIEWS", arguments: TOOL_ARGUMENTS },
  };
  if (body.stream) {
    return new Response(
      `${frame(model, tool ? { tool_calls: [{ index: 0, ...toolCall }] } : { content: "served by fallback" }, null)}${frame(model, {}, tool ? "tool_calls" : "stop")}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } }
    );
  }
  return new Response(
    JSON.stringify({
      id: "completion",
      object: "chat.completion",
      created: 1,
      model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: tool ? null : "served by fallback",
            ...(tool ? { tool_calls: [toolCall] } : {}),
          },
          finish_reason: tool ? "tool_calls" : "stop",
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    }),
    { headers: { "content-type": "application/json" } }
  );
}

beforeEach(() => {
  requestedModels = [];
  records = [];
  rateLimited = new Set([PRIMARY]);
  primaryFailure = { status: 429, error: { message: "Tokens per minute limit exceeded" } };
  vi.stubEnv("ELIZA_PROVIDER", "cerebras");
  vi.stubEnv("OPENAI_BASE_URL", "https://fixture.invalid/v1");
  vi.stubEnv("OPENAI_API_KEY", "fixture-only-key");
  vi.stubEnv("CEREBRAS_API_KEY", undefined);
  vi.stubEnv("ELIZA_MOCK_OPENAI_BASE", undefined);
  vi.stubEnv("ELIZA_TRAJECTORY_STRICT", undefined);
  vi.stubEnv("ELIZA_PLANNER_FULL_ACTION_SURFACE", undefined);
  vi.stubEnv("OPENROUTER_FALLBACK_MODEL", undefined);
  vi.stubEnv("OPENROUTER_API_KEY", undefined);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const model = String(body.model);
      requestedModels.push(model);
      if (!rateLimited.has(model)) return answer(model, body);
      const failure =
        model === PRIMARY
          ? primaryFailure
          : { status: 429, error: { message: "Tokens per minute limit exceeded" } };
      return new Response(JSON.stringify({ error: failure.error }), {
        status: failure.status,
        headers: { "content-type": "application/json", "retry-after": "60" },
      });
    })
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function runtime(settings: Record<string, string> = { OPENAI_FALLBACK_MODEL: FALLBACK }) {
  const trajectories = {
    isEnabled: () => true,
    logLlmCall: (record: Record<string, unknown>) => records.push(record),
  };
  return {
    getSetting: (key: string) => settings[key],
    character: { name: "Ada", system: "Reply to the user." },
    emitEvent: async () => {},
    getService: () => trajectories,
    getServicesByType: () => [trajectories],
  } as unknown as IAgentRuntime;
}

function servedRecords(warn: { mock: { calls: unknown[][] } }) {
  return warn.mock.calls.filter((call) => call[1] === SERVED).map((call) => call[0]);
}

async function text(result: unknown): Promise<string> {
  if (typeof result === "string") return result;
  const stream = result as TextStreamResult;
  for await (const _chunk of stream.textStream) {
    /* Drain the actual SDK stream. */
  }
  return stream.text;
}

const toolParams: GenerateTextParams = {
  messages: [{ role: "user", content: "Go home. Do not modify notes or events." }],
  tools: [
    {
      name: "VIEWS",
      description: "Open a view",
      parameters: {
        type: "object",
        properties: { operation: { type: "string" }, viewId: { type: "string" } },
        required: ["operation", "viewId"],
        additionalProperties: false,
      },
    },
  ],
  toolChoice: "required",
};

describe("same-call retry on the configured fallback model", () => {
  it.each(["generate", "stream", "structured", "buffered"])(
    "answers the primary's 429 from the fallback in the %s lane and records it once",
    async (lane) => {
      if (lane === "buffered") vi.stubEnv("ELIZA_PLANNER_FULL_ACTION_SURFACE", "1");
      const warn = vi.spyOn(logger, "warn");
      const chunks: string[] = [];
      const params: GenerateTextParams = {
        ...(lane === "structured" ? toolParams : { prompt: "Go home" }),
        stream: lane !== "generate",
        ...(lane === "structured" ? { streamStructured: true } : {}),
      };
      if (lane !== "generate") {
        params.onStreamChunk = (chunk: string) => {
          chunks.push(chunk);
        };
      }
      const output = await runWithTrajectoryContext(
        { trajectoryId: `fallback-${lane}`, trajectoryStepId: `fallback-${lane}-step` },
        async () => text(await handleTextSmall(runtime(), params))
      );
      expect(output).toBe(lane === "structured" ? TOOL_ARGUMENTS : "served by fallback");
      // The 429ed primary attempt is a failed call, never a success-looking
      // empty response that training-data export would keep.
      const live = lane === "stream" || lane === "structured";
      expect(records).toEqual([
        expect.objectContaining({
          model: PRIMARY,
          modelType: "TEXT_SMALL",
          finishReason: "error",
          ...(live
            ? {
                response: "",
                providerMetadata: expect.objectContaining({
                  error: expect.stringContaining("Tokens per minute limit exceeded"),
                }),
              }
            : {}),
        }),
        expect.objectContaining({
          model: FALLBACK,
          modelType: "TEXT_SMALL",
          finishReason: lane === "structured" ? "tool-calls" : "stop",
        }),
      ]);
      if (lane !== "generate") expect(chunks.join("")).toBe(output);
      expect(requestedModels).toEqual([PRIMARY, FALLBACK]);
      expect(servedRecords(warn)).toEqual([
        expect.objectContaining({
          src: "plugin:openai",
          modelType: "TEXT_SMALL",
          primaryModel: PRIMARY,
          fallbackModel: FALLBACK,
          sameCallRetry: true,
          primaryHoldSeconds: expect.any(Number),
        }),
      ]);
    }
  );

  it("records every later call the fallback serves during the hold", async () => {
    const settings: Record<string, string> = {};
    const agent = runtime(settings);
    await expect(handleTextSmall(agent, { prompt: "first", stream: false })).rejects.toMatchObject({
      statusCode: 429,
    });
    settings.OPENAI_FALLBACK_MODEL = FALLBACK;
    const warn = vi.spyOn(logger, "warn");
    await expect(handleTextSmall(agent, { prompt: "second", stream: false })).resolves.toBe(
      "served by fallback"
    );
    expect(requestedModels).toEqual([PRIMARY, FALLBACK]);
    const [record] = servedRecords(warn) as Record<string, unknown>[];
    expect(servedRecords(warn)).toHaveLength(1);
    expect(record).toMatchObject({
      primaryModel: PRIMARY,
      fallbackModel: FALLBACK,
      sameCallRetry: false,
    });
    expect(record.primaryHoldSeconds).toBeGreaterThan(55);
  });

  it("sends the fallback once when it is rate limited too, then holds both", async () => {
    rateLimited.add(FALLBACK);
    const warn = vi.spyOn(logger, "warn");
    const agent = runtime();
    await expect(handleTextSmall(agent, { prompt: "first", stream: false })).rejects.toMatchObject({
      statusCode: 429,
    });
    expect(requestedModels).toEqual([PRIMARY, FALLBACK]);
    await expect(handleTextSmall(agent, { prompt: "second", stream: false })).rejects.toMatchObject(
      {
        name: "ProviderRateLimitCooldownError",
      }
    );
    expect(requestedModels).toEqual([PRIMARY, FALLBACK]);
    expect(servedRecords(warn)).toEqual([]);
  });

  it.each([
    { status: 429, error: { message: "Insufficient quota", code: "insufficient_quota" } },
    { status: 400, error: { message: "Invalid request" } },
  ])("keeps a $status that holds nothing on the primary", async (failure) => {
    primaryFailure = failure;
    const warn = vi.spyOn(logger, "warn");
    await expect(
      handleTextSmall(runtime(), { prompt: "first", stream: false })
    ).rejects.toMatchObject({ statusCode: failure.status });
    expect(requestedModels).toEqual([PRIMARY]);
    expect(servedRecords(warn)).toEqual([]);
  });
});

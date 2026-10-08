/**
 * Operator fallback model at the HTTP boundary: a loopback provider rejects
 * the primary model with a long Retry-After and serves the fallback model.
 * The 429ed call is answered by the fallback in the same call, and the same
 * runtime's next requests go straight to the fallback for the cooldown window,
 * without a hold error. Each request sent to the fallback leaves one
 * warn-level record. Real HTTP fixture; no live model.
 */
import { createServer, type Server } from "node:http";
import {
  type GenerateTextParams,
  type IAgentRuntime,
  logger,
  runWithTrajectoryContext,
} from "@elizaos/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __INTERNAL_resolveFallbackModelName,
  __INTERNAL_selectRequestModelName,
  handleTextSmall,
} from "../models/text";
import {
  answerCompletion,
  drainText,
  VIEWS_TOOL_ARGUMENTS,
  viewsToolParams,
} from "./helpers/openai-compatible-fixtures";

const PRIMARY = "qwen-3.8-27b";
const FALLBACK = "gpt-oss-120b";
const RATE_LIMITED = { status: 429, error: { message: "Tokens per minute limit exceeded" } };

let server: Server;
let baseUrl: string;
let requestedModels: string[];
let rateLimited: Set<string>;
let primaryFailure: { status: number; error: Record<string, unknown> };
let records: Record<string, unknown>[];

beforeAll(async () => {
  server = createServer((request, response) => {
    let input = "";
    request.on("data", (chunk) => {
      input += chunk;
    });
    request.on("end", () => {
      const body = JSON.parse(input) as Record<string, unknown>;
      const model = String(body.model);
      requestedModels.push(model);
      if (!rateLimited.has(model)) {
        answerCompletion(response, body, "served by fallback");
        return;
      }
      const failure = model === PRIMARY ? primaryFailure : RATE_LIMITED;
      response.writeHead(failure.status, {
        "content-type": "application/json",
        "retry-after": "60",
      });
      response.end(JSON.stringify({ error: failure.error }));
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
  records = [];
  rateLimited = new Set([PRIMARY]);
  primaryFailure = RATE_LIMITED;
  vi.stubEnv("ELIZA_PROVIDER", "cerebras");
  vi.stubEnv("OPENAI_BASE_URL", baseUrl);
  vi.stubEnv("OPENAI_API_KEY", "loopback-only-key");
  vi.stubEnv("CEREBRAS_API_KEY", undefined);
  vi.stubEnv("ELIZA_MOCK_OPENAI_BASE", undefined);
  vi.stubEnv("ELIZA_TRAJECTORY_STRICT", undefined);
  vi.stubEnv("ELIZA_PLANNER_FULL_ACTION_SURFACE", undefined);
  vi.stubEnv("OPENROUTER_FALLBACK_MODEL", undefined);
  vi.stubEnv("OPENROUTER_API_KEY", undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function runtime(
  settings: Record<string, string> = { OPENAI_FALLBACK_MODEL: FALLBACK }
): IAgentRuntime {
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

/** The structured record of each warn that marks a request sent to the fallback. */
function servedRecords(warn: { mock: { calls: unknown[][] } }) {
  return warn.mock.calls
    .map((call) => call[0])
    .filter((record) => typeof record === "object" && record !== null && "fallbackModel" in record);
}

describe("fallback model while the primary is rate limited", () => {
  it.each(["generate", "stream", "structured", "buffered"])(
    "answers the primary's 429 from the fallback in the %s lane and records it once",
    async (lane) => {
      if (lane === "buffered") vi.stubEnv("ELIZA_PLANNER_FULL_ACTION_SURFACE", "1");
      const warn = vi.spyOn(logger, "warn");
      const chunks: string[] = [];
      const params: GenerateTextParams = {
        ...(lane === "structured" ? viewsToolParams : { prompt: "Go home" }),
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
        async () => drainText(await handleTextSmall(runtime(), params))
      );
      expect(output).toBe(lane === "structured" ? VIEWS_TOOL_ARGUMENTS : "served by fallback");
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
        }),
      ]);
    }
  );

  it("sends the next requests straight to the fallback during the hold and records each", async () => {
    const agent = runtime();
    await handleTextSmall(agent, { prompt: "first", stream: false });
    const warn = vi.spyOn(logger, "warn");
    for (const prompt of ["second", "third"]) {
      await expect(handleTextSmall(agent, { prompt, stream: false })).resolves.toBe(
        "served by fallback"
      );
    }
    expect(requestedModels).toEqual([PRIMARY, FALLBACK, FALLBACK, FALLBACK]);
    expect(servedRecords(warn)).toEqual([
      expect.objectContaining({ primaryModel: PRIMARY, fallbackModel: FALLBACK }),
      expect.objectContaining({ primaryModel: PRIMARY, fallbackModel: FALLBACK }),
    ]);
  });

  it("keeps the hold error when no fallback is configured", async () => {
    const agent = runtime({});
    await expect(handleTextSmall(agent, { prompt: "first", stream: false })).rejects.toMatchObject({
      statusCode: 429,
    });
    await expect(handleTextSmall(agent, { prompt: "second", stream: false })).rejects.toMatchObject(
      { name: "ProviderRateLimitCooldownError" }
    );
    expect(requestedModels).toEqual([PRIMARY]);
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
      { name: "ProviderRateLimitCooldownError" }
    );
    expect(requestedModels).toEqual([PRIMARY, FALLBACK]);
    expect(servedRecords(warn)).toHaveLength(1);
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

describe("selectRequestModelName", () => {
  const cooling = (...models: string[]) =>
    new Map(models.map((model) => [model, Date.now() + 60_000] as const));

  it("uses the primary unless it is cooling down and a distinct fallback is free", () => {
    expect(__INTERNAL_selectRequestModelName(new Map(), "qwen", "gemma")).toBe("qwen");
    expect(__INTERNAL_selectRequestModelName(cooling("qwen"), "qwen", "gemma")).toBe("gemma");
    expect(__INTERNAL_selectRequestModelName(cooling("qwen", "gemma"), "qwen", "gemma")).toBe(
      "qwen"
    );
    expect(__INTERNAL_selectRequestModelName(cooling("qwen"), "qwen", undefined)).toBe("qwen");
  });

  it("ignores an unset or identical fallback setting", () => {
    expect(__INTERNAL_resolveFallbackModelName(runtime({}), "qwen")).toBeUndefined();
    expect(
      __INTERNAL_resolveFallbackModelName(runtime({ OPENAI_FALLBACK_MODEL: " qwen " }), "qwen")
    ).toBeUndefined();
    expect(
      __INTERNAL_resolveFallbackModelName(runtime({ CEREBRAS_FALLBACK_MODEL: "gemma" }), "qwen")
    ).toBe("gemma");
  });
});

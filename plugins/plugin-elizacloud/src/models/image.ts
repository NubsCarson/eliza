/**
 * Eliza Cloud image generation and description handlers. Requests preserve
 * caller output-budget intent and reject malformed operator limits before any
 * provider dispatch. Descriptions preserve the entire response and require a
 * complete finish reason before downstream extraction can use it.
 */

import type { IAgentRuntime, ImageDescriptionParams, ImageGenerationParams } from "@elizaos/core";
import { ElizaError, logger, ModelType, sleepWithAbort } from "@elizaos/core";
import { resolveCloudBillingUrl } from "../cloud/base-url";
import {
  getBaseURL,
  getImageDescriptionFallbackModels,
  getImageDescriptionModel,
  getImageGenerationModel,
  getNativeApplicationSlot,
  getSetting,
  nativeApplicationOperationHeaders,
  resolveCloudTimeoutMs,
} from "../utils/config";
import { emitModelUsageEvent } from "../utils/events";
import { parseImageDescriptionResponse } from "../utils/helpers";
import { createElizaCloudClient } from "../utils/sdk-client";
import { nativeFundingFailure } from "../utils/native-funding";

export async function handleImageGeneration(
  runtime: IAgentRuntime,
  params: ImageGenerationParams
): Promise<{ url: string }[]> {
  // An omitted count is one image. An explicit count of 0 asks for none —
  // `count || 1` treated 0 as missing and billed a generation.
  if (params.count === 0) return [];
  const numImages = params.count || 1;
  const size = params.size || "1024x1024";
  const prompt = params.prompt;
  const modelName = getImageGenerationModel(runtime);
  logger.log(`[ELIZAOS_CLOUD] Using IMAGE model: ${modelName}`);

  const aspectRatioMap: Record<string, string> = {
    "1024x1024": "1:1",
    "1792x1024": "16:9",
    "1024x1792": "9:16",
  };
  const aspectRatio = aspectRatioMap[size] || "1:1";

  try {
    const requestBody = {
      prompt: prompt,
      numImages: numImages,
      aspectRatio: aspectRatio,
      model: modelName,
    };

    const client = createElizaCloudClient(runtime);
    const typedData = await client.generateImage(requestBody);

    // Fail closed, matching the sibling handlers in this package: video/audio
    // throw "...returned no video/audio URL" and image-description throws on an
    // empty completion. A request that asked for >=1 image but got back no
    // entries, or an entry that carries neither a `url` nor a base64 `image`
    // (partial/failed/moderated generation), is a failure — never fabricate a
    // healthy-looking `{ url: "" }` for the IMAGE slot (elizaOS/eliza#21985).
    const images = typedData.images;
    if (!Array.isArray(images) || images.length === 0) {
      throw new Error("Eliza Cloud image generation returned no images");
    }
    const result = images.map((img: { url?: string; image?: string }) => {
      const url = [img.url, img.image].find(
        (candidate): candidate is string =>
          typeof candidate === "string" && candidate.trim() !== "",
      );
      if (!url) {
        throw new Error("Eliza Cloud image generation returned no image URL");
      }
      return { url };
    });
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`[ELIZAOS_CLOUD] Image generation error: ${message}`);
    throw error;
  }
}

export async function handleImageDescription(
  runtime: IAgentRuntime,
  params: ImageDescriptionParams | string
): Promise<{ title: string; description: string }> {
  const signal = typeof params === "string" ? undefined : params.signal;
  signal?.throwIfAborted();
  // Honour `DISABLE_IMAGE_DESCRIPTION` (set by the runtime when
  // `features.vision === false`). The runtime exposes it via getSetting; some
  // hosts only set it in process.env. Check both before burning a quota slot.
  // The docs (`docs/runtime/core.md`) already promise this behaviour, but
  // historically only `plugin-discord` honoured it at the call site, leaving
  // every other caller (agent-orchestrator's task validator, vision, lifeops,
  // farcaster, telegram) free to spend the rate-limit budget.
  const disableSetting = getSetting(runtime, "DISABLE_IMAGE_DESCRIPTION", "");
  const disabled = [disableSetting, process.env.DISABLE_IMAGE_DESCRIPTION].some((value) => {
    const normalized = value?.trim().toLowerCase();
    return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
  });
  if (disabled) {
    logger.debug("[ELIZAOS_CLOUD] IMAGE_DESCRIPTION skipped — DISABLE_IMAGE_DESCRIPTION is set");
    return {
      title: "Image description disabled",
      description: "Image description is disabled by configuration.",
    };
  }

  let imageUrl: string;
  let promptText: string | undefined;
  const modelName = getImageDescriptionModel(runtime);
  logger.log(`[ELIZAOS_CLOUD] Using IMAGE_DESCRIPTION model: ${modelName}`);

  if (typeof params === "string") {
    imageUrl = params;
    promptText = "Please analyze this image and provide a title and detailed description.";
  } else {
    imageUrl = params.imageUrl;
    promptText =
      params.prompt || "Please analyze this image and provide a title and detailed description.";
  }

  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: promptText },
        { type: "image_url", image_url: { url: imageUrl } },
      ],
    },
  ];

  const client = createElizaCloudClient(runtime);
  const selectedFundingSlot = getNativeApplicationSlot(runtime);
  const operationHeaders = nativeApplicationOperationHeaders(runtime);

  const requestForModel = async (
    candidateModel: string,
    maxWarmingRetries: number,
  ): Promise<Response | null> => {
    // No output cap: the model's own maximum bounds a description.
    const requestBody: Record<string, unknown> = {
      model: candidateModel,
      messages: messages,
    };

    // On 429, honour the upstream's retryAfter instead of retrying on a
    // hardcoded backoff. Only retry once if upstream signals a short wait (<=5s).
    let candidateResponse: Response | null = null;
    let attemptedRetry = false;
    let warmingRetries = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      signal?.throwIfAborted();
      const attemptResponse = await client.routes.postApiV1ChatCompletionsRaw({
        json: requestBody,
        headers: operationHeaders,
        signal,
        timeoutMs: resolveCloudTimeoutMs("ELIZAOS_CLOUD_IMAGE_TIMEOUT_MS", 120_000),
      });
      signal?.throwIfAborted();
      if (!attemptResponse) {
        continue;
      }
      candidateResponse = attemptResponse;
      if (attemptResponse.ok) break;

      // A typed transient 503 (type: service_unavailable) gets short retries
      // before trying fallback vision models.
      if (attemptResponse.status === 503 && warmingRetries < maxWarmingRetries) {
        let warming = false;
        let warmingWait = 1;
        try {
          const peek = (await attemptResponse.clone().json()) as {
            error?: { code?: unknown; type?: unknown; retryAfter?: unknown };
            code?: unknown;
            type?: unknown;
            retryAfter?: unknown;
          };
          const code = String(peek?.error?.code ?? peek?.code ?? "");
          const type = String(peek?.error?.type ?? peek?.type ?? "");
          warming = code === "service_unavailable" || type === "service_unavailable";
          const ra = peek?.error?.retryAfter ?? peek?.retryAfter;
          if (typeof ra === "number" && Number.isFinite(ra) && ra > 0) {
            warmingWait = Math.min(ra, 3);
          }
        } catch {
          // Body was not JSON; treat a bare 503 as non-warming and fail fast.
        }
        if (warming) {
          warmingRetries++;
          logger.warn(
            `[ELIZAOS_CLOUD] Image analysis transient unavailability (503), retry ${warmingRetries}/${maxWarmingRetries} after ${warmingWait}s...`
          );
          await sleepWithAbort(warmingWait * 1000, signal);
          continue;
        }
      }

      if (attemptResponse.status !== 429 || attemptedRetry) break;

      const headerValue = attemptResponse.headers.get("retry-after");
      const headerRetryAfter =
        headerValue !== null && Number.isFinite(Number(headerValue))
          ? Number(headerValue)
          : undefined;
      let bodyRetryAfter: number | undefined;
      try {
        const peek = (await attemptResponse.clone().json()) as {
          retryAfter?: unknown;
        };
        bodyRetryAfter =
          typeof peek?.retryAfter === "number" && Number.isFinite(peek.retryAfter)
            ? peek.retryAfter
            : undefined;
      } catch {
        // Body was not JSON; fall through to header value.
      }
      const retryAfter = headerRetryAfter ?? bodyRetryAfter ?? 0;

      if (retryAfter > 0 && retryAfter <= 5) {
        logger.warn(
          `[ELIZAOS_CLOUD] Image analysis rate-limited (429), retrying once after ${retryAfter}s...`
        );
        await sleepWithAbort(retryAfter * 1000, signal);
        attemptedRetry = true;
        continue;
      }
      logger.warn(
        `[ELIZAOS_CLOUD] Image analysis rate-limited (429); upstream retryAfter=${retryAfter || "unknown"}s - failing fast`
      );
      break;
    }
    return candidateResponse;
  };

  try {
    let response = await requestForModel(modelName, 2);

    // When the primary vision model returns 503 service_unavailable after its
    // retries, try configured fallback vision models before failing closed.
    if (response && response.status === 503) {
      const fallbackModels = getImageDescriptionFallbackModels(runtime, modelName);
      for (const fallbackModel of fallbackModels) {
        signal?.throwIfAborted();
        logger.warn(
          `[ELIZAOS_CLOUD] Image analysis 503 on ${modelName}; trying fallback vision model ${fallbackModel}`
        );
        const fallbackResponse = await requestForModel(fallbackModel, 0);
        if (fallbackResponse?.ok) {
          response = fallbackResponse;
          break;
        }
        if (
          fallbackResponse &&
          (fallbackResponse.status === 401 ||
            fallbackResponse.status === 402 ||
            fallbackResponse.status === 403)
        ) {
          response = fallbackResponse;
          break;
        }
        if (fallbackResponse) {
          logger.warn(
            `[ELIZAOS_CLOUD] Fallback vision model ${fallbackModel} returned status ${fallbackResponse.status}; continuing fallback chain`
          );
        }
      }
    }

    if (!response) {
      throw new Error("ElizaOS Cloud API did not return a response");
    }

    const finalResponse = response;

    if (!finalResponse.ok) {
      const status = finalResponse.status;
      // Keep the HTTP status on the error, as the text path does, so core's
      // model-failure checks can classify it (credits, provider fallback).
      if (status === 402) {
        throw Object.assign(
          new Error(
            `Eliza Cloud credits exhausted — top up at ${resolveCloudBillingUrl(getBaseURL(runtime))}`,
          ),
          { status },
        );
      }
      if (status === 429) {
        throw new Error(
          "Eliza Cloud rate limit exceeded for image description — try again in a minute"
        );
      }
      throw Object.assign(new Error(`ElizaOS Cloud API error: ${status}`), {
        status,
      });
    }

    type OpenAIResponseType = {
      choices?: Array<{
        message?: { content?: string };
        finish_reason?: string | null;
      }>;
      usage?: {
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
      };
    };

    const typedResult = (await finalResponse.json()) as OpenAIResponseType;
    signal?.throwIfAborted();
    const content = typedResult.choices?.[0]?.message?.content;

    if (typedResult.usage) {
      emitModelUsageEvent(
        runtime,
        ModelType.IMAGE_DESCRIPTION,
        typeof params === "string" ? params : params.prompt || "",
        {
          inputTokens: typedResult.usage.prompt_tokens,
          outputTokens: typedResult.usage.completion_tokens,
          totalTokens: typedResult.usage.total_tokens,
        }
      );
    }

    const finishReason = typedResult.choices?.[0]?.finish_reason;
    if (finishReason !== "stop") {
      throw new ElizaError(
        "Eliza Cloud did not complete the image description; retry with a model capable of returning the complete page",
        {
          code: "MODEL_OUTPUT_INCOMPLETE",
          context: { provider: "elizacloud", finishReason },
        }
      );
    }

    if (!content) {
      throw new Error(
        "ElizaOS Cloud image description returned an empty completion"
      );
    }

    signal?.throwIfAborted();
    return parseImageDescriptionResponse(content);
  } catch (error) {
    signal?.throwIfAborted();
    // error-policy:J2 Preserve typed provider failures for the caller's boundary.
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`Error analyzing image (failing closed): ${message}`);
    throw nativeFundingFailure(
      selectedFundingSlot,
      error instanceof Error ? error : new Error(message),
    );
  }
}

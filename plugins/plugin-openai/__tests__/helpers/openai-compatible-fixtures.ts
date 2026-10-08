/**
 * Fixtures for tests that serve an OpenAI-compatible chat completions
 * endpoint over loopback: one VIEWS tool request and the provider's answer.
 */
import type { ServerResponse } from "node:http";
import type { GenerateTextParams } from "@elizaos/core";
import type { TextStreamResult } from "../../types";

export const VIEWS_TOOL_ARGUMENTS = JSON.stringify({ operation: "show", viewId: "chat" });

export const viewsToolParams: GenerateTextParams = {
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

/**
 * Answers a chat completions request: the VIEWS tool call when the request
 * offers tools, else `text`, as SSE frames when the request asks to stream.
 */
export function answerCompletion(
  response: ServerResponse,
  body: Record<string, unknown>,
  text: string
): void {
  const tool = body.tools !== undefined;
  const toolCall = {
    id: "tool-home",
    type: "function",
    function: { name: "VIEWS", arguments: VIEWS_TOOL_ARGUMENTS },
  };
  const finishReason = tool ? "tool_calls" : "stop";
  if (body.stream) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    const delta = tool ? { tool_calls: [{ index: 0, ...toolCall }] } : { content: text };
    for (const choice of [
      { index: 0, delta, finish_reason: null },
      { index: 0, delta: {}, finish_reason: finishReason },
    ])
      response.write(
        `data: ${JSON.stringify({ id: "stream", object: "chat.completion.chunk", created: 1, model: body.model, choices: [choice] })}\n\n`
      );
    response.end("data: [DONE]\n\n");
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(
    JSON.stringify({
      id: "completion",
      object: "chat.completion",
      created: 1,
      model: body.model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: tool ? null : text,
            ...(tool ? { tool_calls: [toolCall] } : {}),
          },
          finish_reason: finishReason,
        },
      ],
      usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
    })
  );
}

/** Reads a text result to its end and returns the final text. */
export async function drainText(result: string | TextStreamResult): Promise<string> {
  if (typeof result === "string") return result;
  for await (const _chunk of result.textStream) {
    /* Drain the actual SDK stream. */
  }
  return result.text;
}

/** Planner-loop fixtures shared by the runtime and message-pipeline tests. */
import type { ContextEvent, EffectReceipt, JsonValue } from "@elizaos/core";
import { ElizaError } from "@elizaos/core";

/** The Stage-1 decision event the message service records on a turn's context. */
export function stageOneEvent(
  metadata: Record<string, JsonValue>,
): ContextEvent {
  return {
    id: "stage1",
    type: "message_handler",
    source: "message-service",
    metadata,
  };
}

/** A planner model response carrying one native tool call. */
export const plannerToolCall = (
  name: string,
  args: Record<string, JsonValue>,
) => ({
  text: "",
  toolCalls: [{ id: name.toLowerCase(), name, arguments: args }],
});

/** The error a provider adapter throws for a response that stopped before it was complete. */
export const modelOutputIncomplete = () =>
  new ElizaError(
    "[openai] Model output did not complete successfully (length).",
    {
      code: "MODEL_OUTPUT_INCOMPLETE",
      context: { provider: "openai", finishReason: "length" },
    },
  );

/** The applied receipt of a background handoff its provider accepted. */
export const ACCEPTED_SPAWN_RECEIPT: EffectReceipt = {
  receiptId: "spawn-receipt",
  operation: "agent-orchestrator.tasks.spawn_agent",
  resource: { kind: "acp.session", id: "session-1" },
  artifacts: [],
  idempotency: { key: null, replayed: false },
  observedAt: "2026-01-01T00:00:00.000Z",
  outcome: "applied",
  commit: {
    kind: "provider_accepted",
    id: "session-1",
    committedAt: "2026-01-01T00:00:00.000Z",
  },
};

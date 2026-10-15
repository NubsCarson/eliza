/** Planner-loop fixtures shared by the runtime and message-pipeline tests. */
import type {
  AppliedEffectReceipt,
  ContextEvent,
  EffectReceipt,
  EffectResourceRef,
  JsonValue,
} from "@elizaos/core";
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

const RECEIPT_TIME = "2026-01-01T00:00:00.000Z";

function receiptBase(operation: string, resource: EffectResourceRef) {
  return {
    receiptId: `${operation}:${resource.id}`,
    operation,
    resource,
    artifacts: [],
    idempotency: { key: null, replayed: false },
    observedAt: RECEIPT_TIME,
  };
}

/** An applied receipt whose commit id is the resource id. */
export function appliedReceipt(
  operation: string,
  resource: EffectResourceRef,
  commitKind: AppliedEffectReceipt["commit"]["kind"] = "durable",
): AppliedEffectReceipt {
  return {
    ...receiptBase(operation, resource),
    outcome: "applied",
    commit: { kind: commitKind, id: resource.id, committedAt: RECEIPT_TIME },
  };
}

/** A proposed change that was neither persisted nor sent. */
export function previewReceipt(
  operation: string,
  resource: EffectResourceRef,
): EffectReceipt {
  return { ...receiptBase(operation, resource), outcome: "preview" };
}

/** A failed receipt proving the operation was rejected before it ran. */
export function rejectedReceipt(
  operation: string,
  resource: EffectResourceRef,
  code: string,
): EffectReceipt {
  return {
    ...receiptBase(operation, resource),
    outcome: "failed",
    failure: { code, retryable: false, acceptance: "rejected" },
  };
}

/** The applied receipt of a background handoff its provider accepted. */
export const ACCEPTED_SPAWN_RECEIPT = appliedReceipt(
  "agent-orchestrator.tasks.spawn_agent",
  { kind: "acp.session", id: "session-1" },
  "provider_accepted",
);

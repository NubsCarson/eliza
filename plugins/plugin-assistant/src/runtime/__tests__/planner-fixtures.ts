/** Planner-loop context fixtures shared by the runtime tests. */
import type { ContextEvent, JsonValue } from "@elizaos/core";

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

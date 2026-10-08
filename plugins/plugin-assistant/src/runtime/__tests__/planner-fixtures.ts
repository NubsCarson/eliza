/** Planner-loop context fixtures shared by the runtime tests. */
import type { ContextEvent } from "@elizaos/core";

/** The Stage-1 decision event the message service records on a turn's context. */
export function stageOneEvent(metadata: Record<string, unknown>): ContextEvent {
  return {
    id: "stage1",
    type: "message_handler",
    source: "message-service",
    metadata,
  };
}

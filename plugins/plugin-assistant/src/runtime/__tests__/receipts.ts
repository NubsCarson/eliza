/** Effect receipt fixtures shared by the runtime and message-pipeline tests. */
import type { EffectReceipt } from "@elizaos/core";

/** An all-digit UUID tail joined to a UUID reads as a credential to the diagnostic redactor. */
export const CREDENTIAL_SHAPED_RECEIPT_ID =
  "OWNER_LIFE:lifeops.owner.update:00000000-0000-4000-8000-123456789012:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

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

/**
 * Identity of the SubAgentRouter's posts. A leaf module so a caller that must
 * recognise a router post (TASKS owner-only routing) does not import the router
 * module itself.
 */
import { createHash } from "node:crypto";
import type { UUID } from "@elizaos/core";

const SUB_AGENT_ENTITY_NAMESPACE = "acpx:sub-agent";

/**
 * The ONE entity every router post is attributed to (#15102). Derived from the
 * agentId only — NOT the sessionId — so entity growth is O(1) per agent. The
 * `:shared` suffix guarantees no collision with any legacy per-session id
 * (those hashed a sessionId UUID in that position). No inbound transport mints
 * it: connectors and the chat API derive their entity ids from other inputs.
 */
export function sharedSubAgentEntityId(agentId: string): UUID {
  return deriveUuidFromString(
    `${agentId}:${SUB_AGENT_ENTITY_NAMESPACE}:shared`,
  );
}

/**
 * Deterministic UUIDv5-like derivation from a string. Same input → same
 * UUID. Local replacement for `createUniqueUuid` from @elizaos/core so
 * this module stays type-only on core (no runtime dist dependency).
 */
function deriveUuidFromString(input: string): UUID {
  const digest = createHash("sha1").update(input).digest("hex");
  const bytes = digest.slice(0, 32).split("");
  // Set version (5) and variant bits per RFC 4122.
  bytes[12] = "5";
  bytes[16] = ((parseInt(bytes[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  const hex = bytes.join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}` as UUID;
}

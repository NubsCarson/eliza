/** Per-room silence cooldown recorded when Stage 1 produces a STOP decision. */

import type { IAgentRuntime, Memory } from "@elizaos/core";
import { ChannelType } from "@elizaos/core";

/** Default 30-minute per-room cooldown after a STOP decision in a group channel. */
export const DEFAULT_ROOM_STOP_COOLDOWN_MS = 30 * 60 * 1000;

const MAX_TRACKED_ROOMS_PER_RUNTIME = 256;

const roomStopCooldowns = new WeakMap<object, Map<string, number>>();

function getRuntimeCooldownMap(
  runtime: Pick<IAgentRuntime, "agentId">,
  create: boolean,
): Map<string, number> | undefined {
  let map = roomStopCooldowns.get(runtime);
  if (!map && create) {
    map = new Map<string, number>();
    roomStopCooldowns.set(runtime, map);
  }
  return map;
}

function pruneExpiredCooldowns(map: Map<string, number>, now: number): void {
  for (const [roomId, expiresAt] of map) {
    if (expiresAt <= now) {
      map.delete(roomId);
    }
  }
  while (map.size > MAX_TRACKED_ROOMS_PER_RUNTIME) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

/** Record an active silence cooldown for a room after Stage 1 chooses STOP. */
export function recordRoomStopCooldown(
  runtime: Pick<IAgentRuntime, "agentId">,
  roomId: string | undefined,
  durationMs: number = DEFAULT_ROOM_STOP_COOLDOWN_MS,
  now: number = Date.now(),
): void {
  if (!roomId || durationMs <= 0) return;
  const map = getRuntimeCooldownMap(runtime, true);
  if (!map) return;
  if (map.size >= MAX_TRACKED_ROOMS_PER_RUNTIME) {
    pruneExpiredCooldowns(map, now);
  }
  map.delete(roomId);
  map.set(roomId, now + durationMs);
}

/** Return whether a room is currently silenced by an unexpired STOP cooldown. */
export function isRoomStopCooldownActive(
  runtime: Pick<IAgentRuntime, "agentId">,
  roomId: string | undefined,
  now: number = Date.now(),
): boolean {
  if (!roomId) return false;
  const map = getRuntimeCooldownMap(runtime, false);
  if (!map) return false;
  const expiresAt = map.get(roomId);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    map.delete(roomId);
    return false;
  }
  return true;
}

/** Clear an active room STOP cooldown (for example when explicitly re-addressed). */
export function clearRoomStopCooldown(
  runtime: Pick<IAgentRuntime, "agentId">,
  roomId: string | undefined,
): void {
  if (!roomId) return;
  roomStopCooldowns.get(runtime)?.delete(roomId);
}

/**
 * Return whether an inbound message explicitly re-engages the agent and should
 * bypass an active room STOP cooldown.
 *
 * Only direct channels, explicit platform @mentions, and direct replies to the
 * agent bypass a STOP cooldown. Unmentioned group chatter stays silenced.
 */
export function shouldBypassRoomStopCooldown(message: Memory): boolean {
  const channelType = message.content?.channelType;
  if (
    channelType === ChannelType.DM ||
    channelType === ChannelType.VOICE_DM ||
    channelType === ChannelType.API ||
    channelType === ChannelType.SELF
  ) {
    return true;
  }
  const mentionContext = message.content?.mentionContext;
  return mentionContext?.isMention === true || mentionContext?.isReply === true;
}

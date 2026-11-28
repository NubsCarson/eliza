import { ChannelType, type IAgentRuntime, type Memory, type UUID } from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import { runV5MessageRuntimeStage1 } from "./pipeline.ts";
import {
  clearRoomStopCooldown,
  DEFAULT_ROOM_STOP_COOLDOWN_MS,
  isRoomStopCooldownActive,
  recordRoomStopCooldown,
  shouldBypassRoomStopCooldown,
} from "./room-stop-cooldown.ts";

const ROOM_A = "11111111-1111-4111-8111-111111111111" as UUID;
const ROOM_B = "22222222-2222-4222-8222-222222222222" as UUID;
const AGENT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as UUID;
const USER_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" as UUID;

function makeMessage(overrides: Partial<Memory["content"]> = {}, roomId: UUID = ROOM_A): Memory {
  return {
    id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" as UUID,
    entityId: USER_ID,
    roomId,
    content: {
      text: "still talking about other stuff",
      channelType: ChannelType.GROUP,
      source: "discord",
      ...overrides,
    },
  };
}

describe("room STOP cooldown", () => {
  it("tracks per-room expiry and isolates separate rooms", () => {
    const runtime = { agentId: AGENT_ID } as Pick<IAgentRuntime, "agentId">;
    const t0 = 1_700_000_000_000;

    expect(isRoomStopCooldownActive(runtime, ROOM_A, t0)).toBe(false);
    recordRoomStopCooldown(runtime, ROOM_A, DEFAULT_ROOM_STOP_COOLDOWN_MS, t0);

    expect(isRoomStopCooldownActive(runtime, ROOM_A, t0 + 1_000)).toBe(true);
    expect(isRoomStopCooldownActive(runtime, ROOM_B, t0 + 1_000)).toBe(false);
    expect(
      isRoomStopCooldownActive(
        runtime,
        ROOM_A,
        t0 + DEFAULT_ROOM_STOP_COOLDOWN_MS,
      ),
    ).toBe(false);

    recordRoomStopCooldown(runtime, ROOM_A, DEFAULT_ROOM_STOP_COOLDOWN_MS, t0);
    clearRoomStopCooldown(runtime, ROOM_A);
    expect(isRoomStopCooldownActive(runtime, ROOM_A, t0 + 1_000)).toBe(false);
  });

  it("bypasses cooldown only for DMs, explicit @mentions, or direct replies", () => {
    expect(shouldBypassRoomStopCooldown(makeMessage())).toBe(false);
    expect(
      shouldBypassRoomStopCooldown(
        makeMessage({
          text: "remilio is being loud",
          mentionContext: { isMention: false, isReply: false },
        }),
      ),
    ).toBe(false);
    expect(
      shouldBypassRoomStopCooldown(
        makeMessage({
          mentionContext: { isMention: true, isReply: false },
        }),
      ),
    ).toBe(true);
    expect(
      shouldBypassRoomStopCooldown(
        makeMessage({
          mentionContext: { isMention: false, isReply: true },
        }),
      ),
    ).toBe(true);
    expect(
      shouldBypassRoomStopCooldown(
        makeMessage({ channelType: ChannelType.DM }),
      ),
    ).toBe(true);
  });

  it("short-circuits ambient group turns in pipeline before calling Stage 1 LLM", async () => {
    const useModel = vi.fn();
    const runtime = {
      agentId: AGENT_ID,
      character: { name: "Remilio" },
      actions: [],
      providers: [],
      contexts: undefined,
      useModel,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      reportError: vi.fn(),
      getSetting: vi.fn(() => undefined),
      getService: vi.fn(() => null),
      getRoom: vi.fn(async () => null),
      getWorld: vi.fn(async () => null),
    } as unknown as IAgentRuntime;

    recordRoomStopCooldown(runtime, ROOM_A);

    const res = await runV5MessageRuntimeStage1({
      runtime,
      message: makeMessage({
        text: "anyone know what stack that uses?",
        mentionContext: { isMention: false, isReply: false },
      }),
      state: { values: {}, data: { providers: {} }, text: "" },
      responseId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" as UUID,
      resolvedOptions: {
        maxRetries: 0,
        codingMode: false,
        continueAfterActions: false,
        keepExistingResponses: false,
        shouldRespondModel: "RESPONSE_HANDLER" as never,
      },
    } as never);

    expect(res.kind).toBe("terminal");
    expect(res.action).toBe("IGNORE");
    expect(useModel).not.toHaveBeenCalled();
    expect(isRoomStopCooldownActive(runtime, ROOM_A)).toBe(true);
  });
});

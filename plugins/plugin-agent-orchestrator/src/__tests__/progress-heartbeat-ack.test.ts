/**
 * In "ack" progress mode the progress hook runs no heartbeat. A verify-retry
 * session, which the spawn-ack gate leaves un-acked, must therefore get no
 * progress post and no summary model call while it runs.
 */

import type { IAgentRuntime } from "@elizaos/core";
import { afterEach, expect, it, vi } from "vitest";
import { registerProgressHook } from "../index.ts";

type SessionListener = (
  sessionId: string,
  event: string,
  data: unknown,
) => Promise<void>;

afterEach(() => {
  vi.useRealTimers();
});

it("posts no heartbeat for a running verify-retry session in ack mode", async () => {
  vi.useFakeTimers();
  const listeners: SessionListener[] = [];
  const acp = {
    onSessionEvent: (listener: SessionListener) => {
      listeners.push(listener);
      return () => {};
    },
    getSession: async () => ({
      id: "retry-1",
      status: "running",
      createdAt: new Date(),
      metadata: {
        source: "discord",
        roomId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        label: "build game",
        initialTask: "Build the game",
        buildVerifyRetryCount: 1,
      },
    }),
    getSessionOutput: async () => "Recreating the missing index.html",
  };
  const sendMessageToTarget = vi.fn();
  const useModel = vi.fn(async () => "Recreating the missing files.");
  const runtime = {
    character: { name: "Tester" },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getSetting: (key: string) =>
      key === "ACPX_PROGRESS_MODE" ? "ack" : undefined,
    getService: () => acp,
    getRoom: async () => null,
    sendMessageToTarget,
    useModel,
  } as unknown as IAgentRuntime;
  const dispose = registerProgressHook(runtime);

  expect(listeners).toHaveLength(1);
  for (const listener of listeners) await listener("retry-1", "ready", {});
  await vi.advanceTimersByTimeAsync(60_000);
  dispose();

  expect(useModel).not.toHaveBeenCalled();
  expect(sendMessageToTarget).not.toHaveBeenCalled();
});

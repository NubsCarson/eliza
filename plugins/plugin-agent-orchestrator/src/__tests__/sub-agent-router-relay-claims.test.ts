/**
 * The router's relay bookkeeping through the real handleEvent with a fake ACP
 * service: a suppressed result claims no slot, and a result that did not end
 * cleanly never marks the session's result as relayed.
 */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  ChannelType,
  type HandlerCallback,
  type IAgentRuntime,
  type Memory,
} from "@elizaos/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SubAgentRouter } from "../services/sub-agent-router.ts";

const ROOM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MESSAGE = "11111111-1111-4111-8111-111111111111";

type SessionEvent = (
  sessionId: string,
  event: string,
  data: unknown,
) => Promise<void>;

function session(id: string, initialTask: string) {
  return {
    id,
    agentType: "codex",
    name: "Ada",
    workdir: "/tmp/orchestrator-relay-claims-test",
    status: "ready",
    createdAt: new Date(0),
    lastActivityAt: new Date(0),
    metadata: {
      roomId: ROOM,
      messageId: MESSAGE,
      source: "discord",
      label: "build game",
      initialTask,
    },
  };
}

async function startRouter(
  sessions: ReturnType<typeof session>[],
  settings: Record<string, string>,
) {
  const relayed: string[] = [];
  const metadataPatches: Record<string, unknown>[] = [];
  const acp = {
    onSessionEvent: () => () => {},
    getSession: async (sessionId: string) =>
      sessions.find((candidate) => candidate.id === sessionId),
    getSessions: async () => sessions,
    getChangedPaths: () => [],
    stopSession: async () => undefined,
    updateSessionMetadata: async (
      _sessionId: string,
      patch: Record<string, unknown>,
    ) => {
      metadataPatches.push(patch);
    },
  };
  const runtime = {
    agentId: "00000000-0000-4000-8000-000000000001",
    character: { name: "Tester" },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getSetting: (key: string) => settings[key],
    getService: (type: string) =>
      type === "ACP_SERVICE" || type === "ACP_SUBPROCESS_SERVICE"
        ? acp
        : undefined,
    createEntity: async () => true,
    getRoom: async () => ({ type: ChannelType.API }),
    addParticipant: async () => true,
    getEntitiesForRoom: async () => [],
    deleteParticipants: async () => true,
    reportError: vi.fn(),
    createMemory: async () => MESSAGE,
    sendMessageToTarget: vi.fn(),
    messageService: {
      handleMessage: async (
        _runtime: IAgentRuntime,
        memory: Memory,
        callback?: HandlerCallback,
      ) => {
        relayed.push(memory.content.text ?? "");
        await callback?.({ text: "Here is the result." });
      },
    },
  } as unknown as IAgentRuntime;
  const router = new SubAgentRouter(runtime);
  await router.start();
  const handleEvent = (
    router as unknown as { handleEvent: SessionEvent }
  ).handleEvent.bind(router);
  return { router, handleEvent, relayed, metadataPatches };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("sub-agent router relay claims", () => {
  it("leaves the failure slot free when a dead-URL completion loses the completion slot", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const appUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/apps/game/index.html`;
    // Sanction the fixture's loopback port for URL verification.
    vi.stubEnv("ELIZA_CONFIG_PATH", "/nonexistent/relay-claims-test.json");
    vi.stubEnv("ELIZA_APP_DEPLOY_TARGET", "custom");
    vi.stubEnv("ELIZA_APP_DEPLOY_CUSTOM_APPS_DIR", "/srv/apps");
    vi.stubEnv("ELIZA_APP_DEPLOY_CUSTOM_BASE_URL", new URL(appUrl).origin);
    const task = "Deploy the game and give me the live url";
    const { router, handleEvent, relayed } = await startRouter(
      [session("sess-first", task), session("sess-second", task)],
      {
        ELIZA_URL_VERIFY_SETTLE_MS: "0",
        ELIZA_BUILD_VERIFY_MAX_RETRIES: "0",
      },
    );
    try {
      await handleEvent("sess-first", "task_complete", {
        response: "The game is built.",
        stopReason: "end_turn",
      });
      await handleEvent("sess-second", "task_complete", {
        response: `The game is live at ${appUrl}`,
        stopReason: "end_turn",
      });
      expect(relayed).toHaveLength(1);

      await handleEvent("sess-second", "error", {
        message: "npm install failed with exit code 1",
      });
      expect(relayed).toHaveLength(2);
      expect(relayed[1]).toContain("npm install failed with exit code 1");
    } finally {
      await router.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("does not mark the result relayed when the relay exceeded the round-trip cap", async () => {
    const { router, handleEvent, relayed, metadataPatches } = await startRouter(
      [session("sess-loop", "Summarize the build log")],
      {
        ACPX_SUB_AGENT_ROUND_TRIP_CAP: "1",
      },
    );
    try {
      await handleEvent("sess-loop", "task_complete", {
        response: "The build log has two warnings.",
        stopReason: "end_turn",
      });
      await handleEvent("sess-loop", "task_complete", {
        response: "The build log has two warnings and one error.",
        stopReason: "end_turn",
      });
      expect(relayed).toHaveLength(2);
      expect(relayed[1]).toContain("round-trip cap exceeded");
      expect(
        metadataPatches.filter((patch) => "resultRelayedAt" in patch),
      ).toHaveLength(1);
    } finally {
      await router.stop();
    }
  });
});
